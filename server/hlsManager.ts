import { type ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Request, Response } from 'express';
import { ensureFfmpegReady, getFfmpegBin } from './ffmpegRuntime.ts';

const HLS_ROOT_DIR = '/tmp/lanoflix-hls';
const MAX_ACTIVE_HLS_JOBS = 2;
const HLS_IDLE_KILL_MS = 600_000;
const HLS_IDLE_DELETE_MS = 1_800_000;

// Cooperative read-ahead pacing (no SIGSTOP!): keep ~30 segments (~120s) buffered ahead on disk
// and keep ~24 segments (~96s) behind playback so /tmp stays lightweight while playback stays fluid.
const READAHEAD_MAX_SEGMENTS = 30;
const KEEP_BEHIND_SEGMENTS = 24;

export interface HlsJobOptions {
  jobKey: string;
  mediaKey: string;
  internalUrl: string;
  internalToken: string;
  fileName: string;
  detectedCodec: string;
  detectedPixFmt?: string;
  detectedProfile?: string;
  detectedLevel?: number;
  detectedWidth?: number;
  detectedBitrate?: number;
  detectedAudioCodec?: string;
  detectedAudioChannels?: number;
  forceTranscode?: boolean;
  audioTrack: number;
  startSec: number;
}

interface HlsJob {
  jobKey: string;
  mediaKey: string;
  dir: string;
  m3u8Path: string;
  initPath: string;
  proc: ChildProcess | null;
  exited: boolean;
  exitCode: number | null;
  authExpired: boolean;
  isTranscoding: boolean;
  autoFallbackAttempted: boolean;
  lastStderr: string;
  opts: HlsJobOptions;
  lastServedSegIndex: number;
  lastWrittenSegCount: number;
  lastCleanedSegIndex: number;
  createdAt: number;
  lastAccessedAt: number;
}

const activeHlsJobs = new Map<string, HlsJob>();

export function resetHlsTempDir(): void {
  try {
    fs.rmSync(HLS_ROOT_DIR, { recursive: true, force: true });
    fs.mkdirSync(HLS_ROOT_DIR, { recursive: true });
  } catch {
    // ignore cleanup error
  }
}

function killJobProcess(job: HlsJob): void {
  if (job.proc && !job.proc.killed && !job.exited) {
    try {
      job.proc.kill('SIGKILL');
    } catch {
      // ignore
    }
  }
}

function destroyJob(jobKey: string): void {
  const job = activeHlsJobs.get(jobKey);
  if (!job) return;
  activeHlsJobs.delete(jobKey);
  killJobProcess(job);
  try {
    fs.rmSync(job.dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

function countWrittenSegments(m3u8Path: string): number {
  try {
    if (!fs.existsSync(m3u8Path)) return 0;
    const content = fs.readFileSync(m3u8Path, 'utf-8');
    return (content.match(/seg_\d{5}\.(m4s|ts)/g) || []).length;
  } catch {
    return 0;
  }
}

function cleanupOldSegments(job: HlsJob): void {
  const pruneUpTo = job.lastServedSegIndex - KEEP_BEHIND_SEGMENTS;
  if (pruneUpTo <= job.lastCleanedSegIndex) return;
  for (let i = Math.max(0, job.lastCleanedSegIndex); i < pruneUpTo; i++) {
    const segFile = path.join(job.dir, `seg_${String(i).padStart(5, '0')}.m4s`);
    try {
      if (fs.existsSync(segFile)) fs.unlinkSync(segFile);
    } catch {
      // ignore
    }
  }
  job.lastCleanedSegIndex = pruneUpTo;
}

/**
 * Cooperative pacing hook called by internal loopback media streams (/gdrive-raw, /_internal/raw)
 * before fetching the next chunk. Avoids POSIX SIGSTOP (which can freeze FFmpeg mid-write
 * or drop sockets) while keeping /tmp RAM usage bounded.
 */
export async function waitForHlsJobPace(jobKey: string, signal?: AbortSignal): Promise<void> {
  if (!jobKey) return;
  while (!signal?.aborted) {
    const job = activeHlsJobs.get(jobKey);
    if (!job || job.exited) return;

    const baseIndex = Math.max(0, job.lastServedSegIndex);
    const written = countWrittenSegments(job.m3u8Path);
    job.lastWrittenSegCount = written;
    const ahead = written - baseIndex;
    if (ahead < READAHEAD_MAX_SEGMENTS) return;

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, 400);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}

function pruneHlsJobs(): void {
  const now = Date.now();
  for (const [key, job] of activeHlsJobs) {
    const idleMs = now - job.lastAccessedAt;
    if (idleMs > HLS_IDLE_KILL_MS && job.proc && !job.proc.killed && !job.exited) {
      killJobProcess(job);
      job.exited = true;
    }
    if (idleMs > HLS_IDLE_DELETE_MS) {
      destroyJob(key);
    }
  }
}

export function computeNeedsVideoTranscode(opts: {
  detectedCodec?: string;
  detectedPixFmt?: string;
  detectedProfile?: string;
  detectedLevel?: number;
  detectedWidth?: number;
  detectedBitrate?: number;
  startSec?: number;
  fileName: string;
  forceTranscode?: boolean;
}): boolean {
  if (opts.forceTranscode) return true;
  if ((opts.detectedWidth ?? 0) > 2560) return true;
  if ((opts.detectedBitrate ?? 0) > 18_000_000) return true;
  const codec = (opts.detectedCodec || '').toLowerCase();
  if (codec && codec !== 'h264' && codec !== 'unknown') return true;
  if (codec === 'h264' && typeof opts.detectedLevel === 'number' && opts.detectedLevel > 42) {
    return true;
  }
  if (/10le|10be|12le|12be|p10|yuv422|yuv444/i.test(opts.detectedPixFmt || '')) return true;
  if (/high 10|high 4:2:2|high 4:4:4/i.test(opts.detectedProfile || '')) return true;
  if (/x265|hevc|h\.?265|xvid|divx|10bit|10-bit|hi10p|mpeg2|av1/i.test(opts.fileName)) {
    return true;
  }
  // Legacy / non-MP4 containers whose video codec couldn't be verified via probe -> transcode safely
  if ((!codec || codec === 'unknown') && /\.(avi|wmv|flv|vob|mpg|mpeg|divx|ts|m2ts|mov|webm)$/i.test(opts.fileName)) {
    return true;
  }
  return false;
}

function buildHlsFfmpegArgs(opts: HlsJobOptions, dir: string, m3u8Path: string, needsVideoTranscode: boolean): string[] {
  // Zero-CPU audio copy ONLY for verified MP4/M4V/MOV containers with stereo AAC.
  // MKV/TS/FLV/AVI often carry ADTS-framed AAC which crashes fMP4 muxing without aac_adtstoasc,
  // and re-encoding stereo AAC uses <2% CPU while guaranteeing clean A/V sync.
  const audioCodecLower = (opts.detectedAudioCodec || '').toLowerCase();
  const isMp4Family = /\.(mp4|m4v|mov)$/i.test(opts.fileName);
  const canCopyAudio =
    !needsVideoTranscode &&
    isMp4Family &&
    audioCodecLower === 'aac' &&
    typeof opts.detectedAudioChannels === 'number' &&
    opts.detectedAudioChannels > 0 &&
    opts.detectedAudioChannels <= 2;

  const args: string[] = [
    '-v',
    'error',
    '-probesize',
    '3000000',
    '-analyzeduration',
    '3000000',
    '-fflags',
    // Never apply +genpts during -c:v copy (rewriting PTS on H.264 B-frames breaks DTS/PTS order)
    needsVideoTranscode ? '+genpts+discardcorrupt' : '+discardcorrupt',
    '-err_detect',
    'ignore_err',
    '-rw_timeout',
    '0',
    '-reconnect',
    '1',
    '-reconnect_streamed',
    '1',
    '-reconnect_on_network_error',
    '1',
    '-reconnect_on_http_error',
    '5xx',
    '-reconnect_delay_max',
    '5',
    '-headers',
    `X-Internal-Token: ${opts.internalToken}\r\nX-Hls-Job-Key: ${opts.jobKey}\r\n`,
  ];

  if (opts.startSec > 0) {
    if (!needsVideoTranscode) {
      args.push('-noaccurate_seek');
    }
    args.push('-ss', opts.startSec.toFixed(2));
  }

  args.push('-i', opts.internalUrl, '-map', '0:V:0', '-map', `0:a:${opts.audioTrack}?`, '-sn', '-dn');

  if (needsVideoTranscode) {
    // Transcode em tempo real precisa ser mais rápido que a reprodução. Em servidores com
    // poucos núcleos (planos gratuitos/compartilhados) 1080p fica abaixo de 1x e o vídeo
    // trava de tempos em tempos; 720p mantém a fluidez. Force 1080p com HLS_MAX_HEIGHT_WIDTH=1920.
    const cpuCount = Math.max(1, os.cpus()?.length || 1);
    const envWidth = Number(process.env.HLS_MAX_HEIGHT_WIDTH) || 0;
    const scaleTarget =
      envWidth > 0
        ? envWidth
        : (opts.detectedWidth ?? 0) > 2560 || cpuCount <= 2
          ? 1280
          : 1920;
    args.push(
      '-threads',
      '0',
      '-vsync',
      'cfr',
      '-vf',
      `scale='min(${scaleTarget},iw)':-2:flags=fast_bilinear`,
      '-c:v',
      'libx264',
      '-preset',
      'superfast',
      '-profile:v',
      'high',
      '-level',
      '4.1',
      '-g',
      '48',
      '-keyint_min',
      '48',
      '-sc_threshold',
      '0',
      '-force_key_frames',
      'expr:gte(t,n_forced*4)',
      '-crf',
      '22',
      '-maxrate',
      '5000k',
      '-bufsize',
      '10000k',
      '-pix_fmt',
      'yuv420p',
      '-max_muxing_queue_size',
      '2048',
      '-c:a',
      'aac',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-b:a',
      '192k',
      '-af',
      'aresample=async=1:min_hard_comp=0.100000',
      '-avoid_negative_ts',
      'make_zero',
      '-max_interleave_delta',
      '0'
    );
  } else if (canCopyAudio) {
    args.push(
      '-c:v',
      'copy',
      '-c:a',
      'copy',
      '-max_muxing_queue_size',
      '2048',
      '-avoid_negative_ts',
      'make_zero',
      '-max_interleave_delta',
      '0'
    );
  } else {
    args.push(
      '-c:v',
      'copy',
      '-max_muxing_queue_size',
      '2048',
      '-c:a',
      'aac',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-b:a',
      '192k',
      '-af',
      'aresample=async=1:min_hard_comp=0.100000',
      '-avoid_negative_ts',
      'make_zero',
      '-max_interleave_delta',
      '0'
    );
  }

  // Standard HLS v7 fMP4 (init.mp4 + seg_XXXXX.m4s):
  // Plays natively on Safari/iOS AND directly inside Chrome/Edge/Firefox/Android MSE.
  args.push(
    '-f',
    'hls',
    '-hls_time',
    '4',
    '-hls_list_size',
    '0',
    '-hls_playlist_type',
    'event',
    '-hls_segment_type',
    'fmp4',
    '-hls_fmp4_init_filename',
    'init.mp4',
    '-hls_flags',
    'independent_segments+temp_file',
    '-hls_segment_filename',
    path.join(dir, 'seg_%05d.m4s'),
    m3u8Path
  );

  return args;
}

function spawnHlsJobProcess(job: HlsJob, forceTranscodeOverride: boolean): void {
  killJobProcess(job);
  fs.rmSync(job.dir, { recursive: true, force: true });
  fs.mkdirSync(job.dir, { recursive: true });

  const needsVideoTranscode =
    forceTranscodeOverride ||
    computeNeedsVideoTranscode({
      detectedCodec: job.opts.detectedCodec,
      detectedPixFmt: job.opts.detectedPixFmt,
      detectedProfile: job.opts.detectedProfile,
      detectedLevel: job.opts.detectedLevel,
      detectedWidth: job.opts.detectedWidth,
      detectedBitrate: job.opts.detectedBitrate,
      startSec: job.opts.startSec,
      fileName: job.opts.fileName,
      forceTranscode: job.opts.forceTranscode,
    });

  job.isTranscoding = needsVideoTranscode;
  job.exited = false;
  job.exitCode = null;
  job.authExpired = false;
  job.lastStderr = '';
  job.lastServedSegIndex = 0;
  job.lastWrittenSegCount = 0;
  job.lastCleanedSegIndex = 0;
  job.lastAccessedAt = Date.now();

  const args = buildHlsFfmpegArgs(job.opts, job.dir, job.m3u8Path, needsVideoTranscode);
  const proc = spawn(getFfmpegBin(), args, { shell: false });
  job.proc = proc;

  const NON_FATAL_FFMPEG_NOISE =
    /broken pipe|immediate exit|invalid data found|error while decoding|concealing|cabac|left block unavailable|reference picture|missing reference|co located|mmco:|exceeds max|frame sync error|non-existing pps|no frame!|decode_slice_header/i;

  proc.stderr.on('data', (chunk: Buffer) => {
    const msg = chunk.toString('utf-8').trim();
    if (!msg) return;
    if (/HTTP error 401|401 Unauthorized/i.test(msg)) {
      job.authExpired = true;
    }
    if (!NON_FATAL_FFMPEG_NOISE.test(msg)) {
      job.lastStderr = msg.slice(-400);
    }
  });

  proc.on('error', (err) => {
    if (job.proc !== proc) return;
    job.lastStderr = err.message;
    job.exited = true;
    job.exitCode = -1;
  });

  proc.on('close', (code) => {
    if (job.proc !== proc) return;
    job.exited = true;
    job.exitCode = code;
    if (code !== 0 && code !== null && job.isTranscoding && job.lastStderr) {
      console.info(
        `[ffmpeg-hls] exited code=${code} transcode=${job.isTranscoding} file=${job.opts.fileName}: ${job.lastStderr}`
      );
    }
  });
}

export async function ensureHlsJob(opts: HlsJobOptions): Promise<HlsJob | null> {
  pruneHlsJobs();

  const ready = await ensureFfmpegReady();
  if (!ready) return null;

  const existing = activeHlsJobs.get(opts.jobKey);
  if (existing) {
    const completedCleanly = existing.exited && existing.exitCode === 0 && fs.existsSync(existing.m3u8Path);
    if (!existing.exited || completedCleanly) {
      existing.lastAccessedAt = Date.now();
      activeHlsJobs.delete(opts.jobKey);
      activeHlsJobs.set(opts.jobKey, existing);
      return existing;
    }
    destroyJob(opts.jobKey);
  }

  // Stop any older seek/audio job for the exact same video to avoid dual downloads
  for (const [k, job] of activeHlsJobs) {
    if (job.mediaKey === opts.mediaKey && k !== opts.jobKey) {
      destroyJob(k);
    }
  }

  // Enforce global concurrency cap
  while (activeHlsJobs.size >= MAX_ACTIVE_HLS_JOBS) {
    const oldestKey = activeHlsJobs.keys().next().value;
    if (oldestKey) destroyJob(oldestKey);
    else break;
  }

  const hash = crypto.createHash('sha1').update(opts.jobKey).digest('hex').slice(0, 16);
  const dir = path.join(HLS_ROOT_DIR, hash);
  const m3u8Path = path.join(dir, 'index.m3u8');
  const initPath = path.join(dir, 'init.mp4');

  const job: HlsJob = {
    jobKey: opts.jobKey,
    mediaKey: opts.mediaKey,
    dir,
    m3u8Path,
    initPath,
    proc: null,
    exited: false,
    exitCode: null,
    authExpired: false,
    isTranscoding: false,
    autoFallbackAttempted: false,
    lastStderr: '',
    opts,
    lastServedSegIndex: 0,
    lastWrittenSegCount: 0,
    lastCleanedSegIndex: 0,
    createdAt: Date.now(),
    lastAccessedAt: Date.now(),
  };

  spawnHlsJobProcess(job, false);
  activeHlsJobs.set(opts.jobKey, job);
  return job;
}

export async function serveHlsPlaylist(
  req: Request,
  res: Response,
  job: HlsJob
): Promise<void> {
  job.lastAccessedAt = Date.now();
  let aborted = false;
  res.on('close', () => {
    if (!res.writableEnded) aborted = true;
  });

  // MSE clients silently retry 503 warming responses; native Safari/Smart TV <video> does not,
  // so give native HLS clients a wider 24s window while keeping MSE crisp at 14s.
  const isMseClient = req.query.mse === '1';
  const waitMs = isMseClient ? 14_000 : 24_000;
  let deadline = Date.now() + waitMs;

  while (Date.now() < deadline && !aborted) {
    if (job.exited && job.authExpired) break;

    if (fs.existsSync(job.m3u8Path) && fs.existsSync(job.initPath)) {
      const content = fs.readFileSync(job.m3u8Path, 'utf-8');
      const segCount = (content.match(/seg_\d{5}\.(m4s|ts)/g) || []).length;
      if (segCount >= 1) {
        job.lastAccessedAt = Date.now();
        job.lastWrittenSegCount = segCount;
        res.status(200);
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Accel-Buffering', 'no');
        res.send(content);
        return;
      }
    }

    if (job.exited) {
      // Automatic server-side failover: if zero-CPU stream-copy failed before writing segment 0
      // (incompatible codec, bad timestamps, or unsupported container), seamlessly respawn in
      // universal H.264 High@L4.1 + AAC transcode mode on the very same request!
      if (!job.isTranscoding && !job.autoFallbackAttempted && !job.authExpired && job.exitCode !== 0) {
        job.autoFallbackAttempted = true;
        console.info(
          `[ffmpeg-hls] Auto-switching ${job.opts.fileName} to universal H.264 transcode.`
        );
        spawnHlsJobProcess(job, true);
        deadline = Math.max(deadline, Date.now() + 14_000);
        continue;
      }
      break;
    }

    await new Promise((r) => setTimeout(r, 100));
  }

  if (aborted || res.headersSent) return;
  if (!job.exited) {
    res.setHeader('Retry-After', '1');
    res.setHeader('Cache-Control', 'no-store');
    res.status(503).json({ warming: true, error: 'Preparando buffer do vídeo...' });
    return;
  }
  if (job.authExpired) {
    destroyJob(job.jobKey);
    res.status(401).json({ error: 'Sessão expirada. Renove para continuar.' });
    return;
  }
  if (job.exitCode !== 0) {
    destroyJob(job.jobKey);
  }
  res.status(502).json({ error: 'Não foi possível iniciar o stream HLS do vídeo.' });
}

export async function serveHlsSegment(
  req: Request,
  res: Response,
  job: HlsJob,
  segName: string
): Promise<void> {
  const isInit = segName === 'init.mp4';
  const segMatch = /^seg_(\d{5})\.(m4s|ts)$/.exec(segName);
  if (!isInit && !segMatch) {
    res.status(400).end();
    return;
  }

  job.lastAccessedAt = Date.now();
  if (segMatch) {
    const segIdx = parseInt(segMatch[1], 10);
    if (Number.isFinite(segIdx) && segIdx > job.lastServedSegIndex) {
      // Salto grande para frente (ex.: Safari pulando para a "ponta ao vivo" depois de uma
      // pausa): atualiza a posição mas NÃO apaga segmentos agora, para o player conseguir
      // voltar ao ponto exato da pausa.
      const bigJump = segIdx - job.lastServedSegIndex > 8 && job.lastServedSegIndex > 0;
      job.lastServedSegIndex = segIdx;
      if (!bigJump) cleanupOldSegments(job);
    }
  }

  let aborted = false;
  res.on('close', () => {
    if (!res.writableEnded) aborted = true;
  });

  const segPath = path.join(job.dir, segName);
  const deadline = Date.now() + 14_000;
  while (Date.now() < deadline && !aborted) {
    if (fs.existsSync(segPath)) {
      job.lastAccessedAt = Date.now();
      res.setHeader(
        'Content-Type',
        isInit ? 'video/mp4' : segMatch?.[2] === 'm4s' ? 'video/iso.segment' : 'video/mp2t'
      );
      res.setHeader('Cache-Control', isInit ? 'private, max-age=3600' : 'no-store');
      res.setHeader('X-Accel-Buffering', 'no');
      res.sendFile(segPath);
      return;
    }
    if (job.exited) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  if (!aborted && !res.headersSent) {
    if (!job.exited) {
      res.setHeader('Retry-After', '1');
      res.setHeader('Cache-Control', 'no-store');
      res.status(503).end();
      return;
    }
    if (job.authExpired) {
      destroyJob(job.jobKey);
      res.status(401).end();
      return;
    }
    if (job.exitCode !== 0) {
      destroyJob(job.jobKey);
      res.status(502).end();
      return;
    }
    res.status(404).end();
  }
}
