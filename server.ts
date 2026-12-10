import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import express, { type NextFunction, type Request, type Response } from 'express';
import { googleDriveEngine } from './server/googleDriveEngine.ts';
import {
  computeNeedsVideoTranscode,
  ensureHlsJob,
  resetHlsTempDir,
  serveHlsPlaylist,
  serveHlsSegment,
  waitForHlsJobPace,
} from './server/hlsManager.ts';
import {
  PcHdBridgeService,
  getPcHdServerScriptTemplate,
  getWindowsLauncherBatTemplate,
} from './server/pchd.ts';
import {
  FIXED_TELEGRAM_CHANNEL,
  TeleDriveService,
  ensureFfmpegReady,
  getFfmpegBin,
  getFfprobeBin,
  isTelegramConfigured,
  srtToVtt,
} from './server/teledrive.ts';
import { isTmdbConfigured, lookupTmdbMetadata } from './server/tmdb.ts';
import type { AudioTrackInfo, MediaProbeInfo } from './src/types/media.ts';

dotenv.config();

// Guard against transient background MTProto ping TIMEOUT rejections inside GramJS
process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  if (msg === 'TIMEOUT' || msg.includes('CONNECTION_NOT_INITED')) {
    return;
  }
  console.error('Unhandled rejection:', msg);
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const INTERNAL_TOKEN = crypto.randomBytes(32).toString('hex');

// Chave de assinatura dos links de reprodução.
// Antes era aleatória a cada boot: qualquer reinício do servidor (deploy, hibernação,
// queda) invalidava TODOS os links e o vídeo em andamento dava "sessão expirada".
// Agora ela é estável: vem de STREAM_SECRET (recomendado) ou de um arquivo local
// .lanoflix-secret criado automaticamente na primeira execução.
function loadStableStreamKey(): Buffer {
  const fromEnv = (process.env.STREAM_SECRET || '').trim();
  if (fromEnv.length >= 16) {
    return crypto.createHash('sha256').update(`lanoflix-stream:${fromEnv}`).digest();
  }
  const secretFile = path.resolve(__dirname, '.lanoflix-secret');
  try {
    const existing = fs.readFileSync(secretFile, 'utf-8').trim();
    if (existing.length >= 32) return Buffer.from(existing, 'hex');
  } catch {
    // arquivo ainda não existe
  }
  const fresh = crypto.randomBytes(32);
  try {
    fs.writeFileSync(secretFile, fresh.toString('hex'), { mode: 0o600 });
  } catch {
    console.warn(
      '[lanoflix] Não foi possível gravar .lanoflix-secret. Defina STREAM_SECRET nas variáveis de ambiente para que os links de vídeo sobrevivam a reinícios.'
    );
  }
  return fresh;
}
const STREAM_HMAC_KEY = loadStableStreamKey();
const OWNER_EMAIL = (process.env.OWNER_EMAIL || 'lanostudio@gmail.com').trim().toLowerCase();

const teleDrive = new TeleDriveService();
const pcHdBridge = new PcHdBridgeService();

// Active in-memory Bearer tokens issued on interactive Telegram sign-in
const validSessionTokens = new Set<string>();

let ownerPinnedState: {
  driveFolderId?: string;
  driveFolderName?: string;
  tgChannelId?: string;
  tgChannelTitle?: string;
  tgSession?: string;
} = {
  tgChannelId: FIXED_TELEGRAM_CHANNEL,
  tgChannelTitle: 'LANOFLIX',
};

interface OwnerSession {
  email: string;
  displayName: string;
  createdAt: number;
  driveSessionId: string;
}

const ownerSessions = new Map<string, OwnerSession>();
const OWNER_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function pruneOwnerSessions(): void {
  const now = Date.now();
  for (const [tok, sess] of ownerSessions) {
    if (now - sess.createdAt > OWNER_SESSION_TTL_MS) {
      ownerSessions.delete(tok);
    }
  }
}

function getOwnerTokenFromRequest(req: Request): string {
  const explicit = req.headers['x-owner-token'];
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) return authHeader.slice(7).trim();
  return '';
}

// Token do dono assinado (stateless): continua válido depois que o servidor reinicia.
// Antes ele existia só na memória; no AI Studio/Cloud Run o servidor hiberna e reinicia
// o tempo todo, e o filme em andamento passava a dar 401 ("sessão expirou").
const OWNER_SIGNED_TOKEN_TTL_SEC = 7 * 24 * 60 * 60;

function signOwnerToken(email: string): string {
  const exp = Math.floor(Date.now() / 1000) + OWNER_SIGNED_TOKEN_TTL_SEC;
  const emailB64 = Buffer.from(email, 'utf-8').toString('base64url');
  const payload = `o1.${exp}.${emailB64}`;
  const sig = crypto.createHmac('sha256', STREAM_HMAC_KEY).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySignedOwnerToken(token: string): boolean {
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== 'o1') return false;
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const expected = crypto
    .createHmac('sha256', STREAM_HMAC_KEY)
    .update(`${parts[0]}.${parts[1]}.${parts[2]}`)
    .digest();
  let actual: Buffer;
  try {
    actual = Buffer.from(parts[3], 'base64url');
  } catch {
    return false;
  }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return false;
  try {
    return Buffer.from(parts[2], 'base64url').toString('utf-8').toLowerCase() === OWNER_EMAIL;
  } catch {
    return false;
  }
}

function isOwnerAuthenticated(req: Request): boolean {
  pruneOwnerSessions();
  const tok = getOwnerTokenFromRequest(req);
  if (!tok) return false;
  return ownerSessions.has(tok) || verifySignedOwnerToken(tok);
}

function requireOwnerAuth(req: Request, res: Response, next: NextFunction): void {
  if (!isOwnerAuthenticated(req)) {
    res.status(401).json({ error: 'Faça login com sua conta Google autorizada para acessar o LANOFLIX.' });
    return;
  }
  next();
}

interface DriveFileMeta {
  fileName: string;
  size: number;
  mimeType: string;
}

interface DriveStreamSession {
  accessToken: string;
  ownerEmail: string;
  createdAt: number;
  lastAccessedAt: number;
  files: Map<string, DriveFileMeta>;
  probeCache: Map<string, MediaProbeInfo>;
}

const driveSessions = new Map<string, DriveStreamSession>();
const DRIVE_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function pruneDriveSessions(): void {
  const now = Date.now();
  for (const [sid, session] of driveSessions) {
    if (now - session.lastAccessedAt > DRIVE_SESSION_TTL_MS) {
      driveSessions.delete(sid);
    }
  }
}

function isValidDriveFileId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{8,120}$/.test(id);
}

function isValidSessionId(id: string): boolean {
  return /^[a-f0-9]{32,64}$/.test(id);
}

async function probeInternalMediaUrl(
  internalUrl: string,
  fileName: string
): Promise<MediaProbeInfo> {
  if (!(await ensureFfmpegReady())) {
    return {
      duration: 0,
      videoCodec: 'unknown',
      width: 0,
      height: 0,
      audioTracks: [],
      canDirectPlay: fileName.toLowerCase().endsWith('.mp4'),
    };
  }

  const rawJson = await new Promise<string>((resolve, reject) => {
    const proc = spawn(
      getFfprobeBin(),
      [
        '-v',
        'error',
        '-probesize',
        '3000000',
        '-analyzeduration',
        '3000000',
        '-headers',
        `X-Internal-Token: ${INTERNAL_TOKEN}\r\n`,
        '-show_format',
        '-show_streams',
        '-print_format',
        'json',
        internalUrl,
      ],
      { shell: false }
    );

    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error('Tempo esgotado ao analisar faixas de áudio do vídeo.'));
    }, 25000);

    proc.stdout.on('data', (d: Buffer) => {
      stdout += d.toString('utf-8');
    });
    proc.stderr.on('data', (d: Buffer) => {
      stderr += d.toString('utf-8');
    });
    proc.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timeout);
      if (code !== 0 && !stdout) {
        reject(new Error(stderr.trim() || `ffprobe encerrou com código ${code}`));
      } else {
        resolve(stdout);
      }
    });
  });

  const parsed = JSON.parse(rawJson) as {
    format?: { duration?: string; bit_rate?: string };
    streams?: Array<{
      index: number;
      codec_type?: string;
      codec_name?: string;
      pix_fmt?: string;
      profile?: string;
      level?: number;
      bit_rate?: string;
      width?: number;
      height?: number;
      channels?: number;
      tags?: Record<string, string>;
    }>;
  };

  const duration = Number(parsed.format?.duration ?? 0) || 0;
  const streams = parsed.streams ?? [];
  const videoStream =
    streams.find(
      (s) =>
        s.codec_type === 'video' &&
        !['mjpeg', 'png', 'bmp', 'gif', 'webp'].includes((s.codec_name || '').toLowerCase())
    ) ?? streams.find((s) => s.codec_type === 'video');
  const audioStreams = streams.filter((s) => s.codec_type === 'audio');

  const langNames: Record<string, string> = {
    por: 'Português',
    pt: 'Português',
    'pt-br': 'Português (BR)',
    eng: 'Inglês',
    en: 'Inglês',
    spa: 'Espanhol',
    es: 'Espanhol',
    jpn: 'Japonês',
    fre: 'Francês',
    fra: 'Francês',
    und: 'Original',
  };

  const audioTracks: AudioTrackInfo[] = audioStreams.map((s, idx) => {
    const rawLang = (s.tags?.language || 'und').toLowerCase();
    const langDisplay = langNames[rawLang] || rawLang.toUpperCase();
    const titleTag = s.tags?.title || '';
    const codec = (s.codec_name || 'audio').toUpperCase();
    const channels = s.channels || 2;
    const chLabel = channels >= 6 ? '5.1' : channels === 2 ? '2.0' : `${channels}ch`;
    const label = titleTag
      ? `${langDisplay} — ${titleTag} (${codec} ${chLabel})`
      : `Faixa ${idx + 1}: ${langDisplay} (${codec} ${chLabel})`;

    return {
      index: idx,
      streamIndex: s.index,
      codec,
      language: rawLang,
      title: titleTag,
      channels,
      label,
    };
  });

  const ext = fileName.toLowerCase();
  const firstAudioCodec = (audioStreams[0]?.codec_name || '').toLowerCase();
  const firstAudioChannels = audioStreams[0]?.channels ?? 2;
  const vCodec = (videoStream?.codec_name || '').toLowerCase();
  const vPixFmt = (videoStream?.pix_fmt || '').toLowerCase();
  const vProfile = (videoStream?.profile || '').toLowerCase();
  const vLevel = typeof videoStream?.level === 'number' ? videoStream.level : undefined;
  const vWidth = videoStream?.width || 0;
  const bitrate = Number(videoStream?.bit_rate ?? 0) || Number(parsed.format?.bit_rate ?? 0) || 0;
  const isIncompatiblePixFmt = /10le|10be|12le|12be|p10|yuv422|yuv444/i.test(vPixFmt);
  const isIncompatibleProfile = /high 10|high 4:2:2|high 4:4:4/i.test(vProfile);
  const isHighH264Level = vCodec === 'h264' && typeof vLevel === 'number' && vLevel > 42;
  const isExcessiveBitrate = bitrate > 18_000_000;
  const isAbove1440p = vWidth > 2560;
  const needsVideoTranscode =
    (Boolean(vCodec) && vCodec !== 'h264' && vCodec !== 'unknown') ||
    isIncompatiblePixFmt ||
    isIncompatibleProfile ||
    isHighH264Level ||
    isExcessiveBitrate ||
    isAbove1440p;

  const canDirectPlay =
    !needsVideoTranscode &&
    firstAudioChannels <= 2 &&
    audioStreams.length <= 1 &&
    (((ext.endsWith('.mp4') || ext.endsWith('.m4v')) && vCodec === 'h264') ||
      (ext.endsWith('.webm') && ['vp8', 'vp9'].includes(vCodec))) &&
    ['aac', 'mp3', 'opus', 'vorbis'].includes(firstAudioCodec);

  return {
    duration,
    bitrate: bitrate || undefined,
    videoCodec: videoStream?.codec_name || 'unknown',
    videoPixFmt: vPixFmt || undefined,
    videoProfile: videoStream?.profile || undefined,
    videoLevel: vLevel,
    needsVideoTranscode,
    width: vWidth,
    height: videoStream?.height || 0,
    audioTracks,
    canDirectPlay,
  };
}

function streamSyncedFfmpegRemux(
  req: Request,
  res: Response,
  opts: {
    internalUrl: string;
    fileName: string;
    detectedCodec: string;
    detectedPixFmt?: string;
    detectedProfile?: string;
    detectedLevel?: number;
    detectedWidth?: number;
    detectedBitrate?: number;
    audioTrack: number;
    startSec: number;
    forceTranscode?: boolean;
  }
): void {
  const needsVideoTranscode = computeNeedsVideoTranscode({
    detectedCodec: opts.detectedCodec,
    detectedPixFmt: opts.detectedPixFmt,
    detectedProfile: opts.detectedProfile,
    detectedLevel: opts.detectedLevel,
    detectedWidth: opts.detectedWidth,
    detectedBitrate: opts.detectedBitrate,
    startSec: opts.startSec,
    fileName: opts.fileName,
    forceTranscode: opts.forceTranscode,
  });

  const args: string[] = [
    '-v',
    'error',
    '-probesize',
    '2000000',
    '-analyzeduration',
    '2000000',
    '-fflags',
    needsVideoTranscode ? '+genpts+discardcorrupt' : '+discardcorrupt',
    '-err_detect',
    'ignore_err',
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
    `X-Internal-Token: ${INTERNAL_TOKEN}\r\n`,
  ];

  if (opts.startSec > 0) {
    if (!needsVideoTranscode) {
      args.push('-noaccurate_seek');
    }
    args.push('-ss', opts.startSec.toFixed(2));
  }

  args.push('-i', opts.internalUrl, '-map', '0:V:0', '-map', `0:a:${opts.audioTrack}?`, '-sn', '-dn');

  if (needsVideoTranscode) {
    const scaleTarget = (opts.detectedWidth ?? 0) > 2560 ? 1280 : 1920;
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
      'veryfast',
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
      '0',
      '-movflags',
      'frag_keyframe+empty_moov+default_base_moof+negative_cts_offsets',
      '-flush_packets',
      '1'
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
      '0',
      '-movflags',
      'frag_keyframe+empty_moov+default_base_moof+negative_cts_offsets',
      '-flush_packets',
      '1'
    );
  }

  args.push('-f', 'mp4', 'pipe:1');

  req.setTimeout(0);
  res.setTimeout(0);
  res.socket?.setNoDelay(true);

  res.status(200);
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let clientClosed = false;
  const ffmpeg = spawn(getFfmpegBin(), args, { shell: false });

  const onClientClosed = () => {
    if (clientClosed || res.writableEnded) return;
    clientClosed = true;
    if (!ffmpeg.killed) {
      ffmpeg.kill('SIGKILL');
    }
  };
  res.on('close', onClientClosed);

  ffmpeg.stdout.pipe(res);

  let lastFatalStderr = '';
  ffmpeg.stderr.on('data', (chunk: Buffer) => {
    if (clientClosed || res.destroyed || res.writableEnded) return;
    const msg = chunk.toString('utf-8').trim();
    if (
      msg &&
      !/broken pipe|immediate exit|invalid data found|error while decoding|concealing|cabac|left block unavailable|reference picture|missing reference|co located|mmco:|exceeds max|frame sync error|non-existing pps|no frame!|decode_slice_header/i.test(
        msg
      )
    ) {
      lastFatalStderr = msg.slice(-400);
    }
  });

  ffmpeg.on('error', () => {
    if (!res.headersSent) res.status(500).end();
    else res.end();
  });

  ffmpeg.on('close', (code) => {
    if (!clientClosed && code !== 0 && code !== null) {
      console.warn(
        `[ffmpeg] stream exited unexpectedly with code ${code} for ${opts.fileName}${lastFatalStderr ? `: ${lastFatalStderr}` : ''}`
      );
    }
    if (!res.writableEnded) res.end();
  });
}

function issueBearerToken(): string {
  const token = crypto.randomBytes(32).toString('hex');
  validSessionTokens.add(token);
  return token;
}

function createStreamToken(mediaId: string): string {
  const exp = Math.floor(Date.now() / 1000) + 60 * 60 * 12; // 12 hours
  const payload = `${mediaId}:${exp}`;
  const sig = crypto.createHmac('sha256', STREAM_HMAC_KEY).update(payload).digest('hex');
  return `${exp}.${sig}`;
}

function verifyStreamToken(mediaId: string, token: string): boolean {
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [expStr, sigHex] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;

  const expected = crypto
    .createHmac('sha256', STREAM_HMAC_KEY)
    .update(`${mediaId}:${expStr}`)
    .digest();

  let actual: Buffer;
  try {
    actual = Buffer.from(sigHex, 'hex');
  } catch {
    return false;
  }
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

async function requireTelegramAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!isOwnerAuthenticated(req)) {
    res.status(401).json({ error: 'Faça login com sua conta Google autorizada.' });
    return;
  }

  if (!teleDrive.isAuthenticated()) {
    // Servidor reiniciou: religa sozinho com a sessão salva (secret TELEGRAM_SESSION ou a
    // última sessão sincronizada), sem pedir novo login do Telegram.
    const saved = ownerPinnedState.tgSession || process.env.TELEGRAM_SESSION?.trim();
    if (saved) {
      try {
        await teleDrive.tryAutoConnect(saved, FIXED_TELEGRAM_CHANNEL);
      } catch {
        // cai na checagem abaixo
      }
    }
  }

  if (!teleDrive.isAuthenticated()) {
    res.status(401).json({ error: 'Telegram não autenticado.' });
    return;
  }

  next();
}

/**
 * Localiza um vídeo do Telegram mesmo depois de reinício/hibernação do servidor.
 * Os IDs são determinísticos (hash do arquivo ou ID da mensagem), então basta
 * reconectar a sessão salva e reescanear o canal uma vez para o filme voltar a existir.
 * Antes isso retornava 404 e o player mostrava "sessão expirada / não encontrado".
 */
async function resolveTelegramMedia(mediaId: string) {
  let media = teleDrive.getMediaById(mediaId);
  if (media) return media;
  try {
    if (!teleDrive.isAuthenticated()) {
      const session = ownerPinnedState.tgSession || process.env.TELEGRAM_SESSION?.trim();
      if (session) await teleDrive.tryAutoConnect(session, FIXED_TELEGRAM_CHANNEL);
    }
    if (teleDrive.isAuthenticated()) {
      await teleDrive.scanCatalog();
      media = teleDrive.getMediaById(mediaId);
    }
  } catch (err) {
    console.warn('[telegram] reidratação do catálogo falhou:', err instanceof Error ? err.message : err);
  }
  return media;
}

function isValidMediaId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{3,80}$/.test(id);
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  // Reset stale HLS temp files & pre-warm runtime ffmpeg/ffprobe binaries
  resetHlsTempDir();
  void ensureFfmpegReady();

  // Auto-connect if TELEGRAM_SESSION is provided in Secrets (with 1 quiet retry on transient boot blip)
  if (process.env.TELEGRAM_SESSION?.trim()) {
    const syncBootState = () => {
      ownerPinnedState.tgSession = teleDrive.exportSessionString() || ownerPinnedState.tgSession;
      const ch = teleDrive.getActiveChannel();
      if (ch) {
        ownerPinnedState.tgChannelId = ch.id;
        ownerPinnedState.tgChannelTitle = ch.title;
      }
    };
    const ok = await teleDrive.tryAutoConnect();
    if (ok) {
      syncBootState();
      // Já deixa o catálogo pronto: o primeiro play depois de um reinício não precisa esperar.
      void teleDrive.scanCatalog().catch(() => {});
    } else if (!teleDrive.isSessionInvalidated()) {
      setTimeout(() => {
        if (!teleDrive.isAuthenticated() && !teleDrive.isSessionInvalidated()) {
          void teleDrive.tryAutoConnect().then((retryOk) => {
            if (retryOk) syncBootState();
          });
        }
      }, 4_000).unref?.();
    }
  }

  // ---------------------------------------------------------------------------
  // Internal loopback-only raw byte-range endpoint for ffmpeg / ffprobe
  // ---------------------------------------------------------------------------
  app.get('/_internal/raw/:id', async (req: Request, res: Response) => {
    const token = req.headers['x-internal-token'];
    const remoteIp = req.socket.remoteAddress || '';
    const isLoopback =
      remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1';

    if (!isLoopback || typeof token !== 'string' || token !== INTERNAL_TOKEN) {
      res.status(403).end();
      return;
    }

    const mediaId = String(req.params.id || '');
    if (!isValidMediaId(mediaId)) {
      res.status(400).end();
      return;
    }

    const media = await resolveTelegramMedia(mediaId);
    if (!media) {
      res.status(404).end();
      return;
    }

    await serveRawRangeStream(req, res, media);
  });

  // ---------------------------------------------------------------------------
  // Unified Owner Authentication (Google Account Gate + Drive Session in 1 step)
  // ---------------------------------------------------------------------------
  app.post('/api/auth/session', async (req: Request, res: Response) => {
    pruneOwnerSessions();
    pruneDriveSessions();

    const authHeader = req.headers.authorization || '';
    const accessToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!accessToken || accessToken.length < 20) {
      res.status(401).json({ error: 'Token Google ausente.' });
      return;
    }

    try {
      const checkRes = await fetch(
        'https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress,photoLink)',
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (!checkRes.ok) {
        res.status(401).json({ error: 'Sessão Google inválida ou expirada.' });
        return;
      }

      const about = (await checkRes.json()) as {
        user?: { displayName?: string; emailAddress?: string; photoLink?: string };
      };
      const email = (about.user?.emailAddress || '').trim().toLowerCase();
      if (!email || email !== OWNER_EMAIL) {
        res.status(403).json({
          error: 'Acesso restrito. Apenas a conta Google do proprietário pode acessar o LANOFLIX.',
        });
        return;
      }

      const ownerToken = signOwnerToken(email);
      const driveSessionId = crypto.randomBytes(24).toString('hex');

      const nowTs = Date.now();
      driveSessions.set(driveSessionId, {
        accessToken,
        ownerEmail: email,
        createdAt: nowTs,
        lastAccessedAt: nowTs,
        files: new Map(),
        probeCache: new Map(),
      });

      ownerSessions.set(ownerToken, {
        email,
        displayName: about.user?.displayName || email,
        createdAt: Date.now(),
        driveSessionId,
      });

      res.json({
        ownerToken,
        driveSessionId,
        hasFfmpeg: await ensureFfmpegReady(),
        user: {
          email,
          displayName: about.user?.displayName || email,
          photoLink: about.user?.photoLink || null,
        },
      });
    } catch {
      res.status(502).json({ error: 'Não foi possível validar sua conta Google.' });
    }
  });

  app.post('/api/auth/logout', (req: Request, res: Response) => {
    const tok = getOwnerTokenFromRequest(req);
    if (tok) {
      const sess = ownerSessions.get(tok);
      if (sess?.driveSessionId) {
        driveSessions.delete(sess.driveSessionId);
      }
      ownerSessions.delete(tok);
    }
    res.json({ ok: true });
  });

  app.post('/api/owner/sync-config', requireOwnerAuth, async (req: Request, res: Response) => {
    const body = (req.body || {}) as Record<string, unknown>;
    if (typeof body.driveFolderId === 'string' && body.driveFolderId.trim()) {
      ownerPinnedState.driveFolderId = body.driveFolderId.trim().slice(0, 128);
    }
    if (typeof body.driveFolderName === 'string' && body.driveFolderName.trim()) {
      ownerPinnedState.driveFolderName = body.driveFolderName.trim().slice(0, 128);
    }
    // Keep the platform permanently pinned to the official public channel (@lanoflix)
    ownerPinnedState.tgChannelId = FIXED_TELEGRAM_CHANNEL;
    if (typeof body.tgSession === 'string') {
      const trimmed = body.tgSession.trim();
      if (trimmed.length === 0) {
        delete ownerPinnedState.tgSession;
      } else if (trimmed.length > 20 && !teleDrive.isSessionDead(trimmed)) {
        ownerPinnedState.tgSession = trimmed.slice(0, 1024);
      }
    }

    let sessionInvalidated = false;
    const sessionToTry = ownerPinnedState.tgSession || process.env.TELEGRAM_SESSION?.trim();
    if (!teleDrive.isAuthenticated() && sessionToTry) {
      const ok = await teleDrive.tryAutoConnect(sessionToTry, FIXED_TELEGRAM_CHANNEL);
      if (!ok && (teleDrive.isSessionInvalidated() || teleDrive.isSessionDead(sessionToTry))) {
        delete ownerPinnedState.tgSession;
        sessionInvalidated = true;
      }
    } else if (
      teleDrive.isAuthenticated() &&
      teleDrive.getActiveChannel()?.username?.toLowerCase() !== 'lanoflix'
    ) {
      await teleDrive.selectChannel(FIXED_TELEGRAM_CHANNEL).catch(() => {});
    }

    if (teleDrive.isAuthenticated()) {
      const exported = teleDrive.exportSessionString();
      if (exported && exported.length <= 1024) {
        ownerPinnedState.tgSession = exported;
      }
      const ch = teleDrive.getActiveChannel();
      if (ch) {
        ownerPinnedState.tgChannelId = ch.username ? `@${ch.username}` : FIXED_TELEGRAM_CHANNEL;
        ownerPinnedState.tgChannelTitle = ch.title;
      }
    }

    res.json({
      telegramAuthenticated: teleDrive.isAuthenticated(),
      sessionInvalidated: sessionInvalidated && !teleDrive.isAuthenticated(),
      activeChannel: teleDrive.getActiveChannel(),
      channels: teleDrive.isAuthenticated() ? teleDrive.getChannels() : [],
      tgSession: ownerPinnedState.tgSession || null,
      pinnedConfig: ownerPinnedState,
    });
  });

  // ---------------------------------------------------------------------------
  // Smart TV QR / Short-Code Pairing (Phone Google Sign-In -> Authorizes TV)
  // ---------------------------------------------------------------------------
  interface TvPairSession {
    pairId: string;
    tvSecret: string;
    shortCode: string;
    createdAt: number;
    expiresAt: number;
    authorizedPayload?: {
      ownerToken: string;
      driveSessionId: string;
      accessToken: string;
      hasFfmpeg: boolean;
      pinnedConfig?: typeof ownerPinnedState;
      user: { email: string; displayName: string; photoLink: string | null };
    };
  }

  const tvPairs = new Map<string, TvPairSession>();
  const TV_PAIR_TTL_MS = 3 * 60 * 1000;
  const MAX_TV_PAIRS = 50;
  const SHORT_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

  function pruneTvPairs(): void {
    const now = Date.now();
    for (const [id, entry] of tvPairs) {
      if (now > entry.expiresAt) {
        tvPairs.delete(id);
      }
    }
  }

  function generateShortCode(): string {
    const bytes = crypto.randomBytes(6);
    let out = '';
    for (let i = 0; i < 6; i++) {
      out += SHORT_CODE_CHARS[bytes[i] % SHORT_CODE_CHARS.length];
    }
    return out;
  }

  app.post('/api/auth/tv-pair/start', (_req: Request, res: Response) => {
    pruneTvPairs();
    if (tvPairs.size >= MAX_TV_PAIRS) {
      const oldestKey = tvPairs.keys().next().value;
      if (oldestKey) tvPairs.delete(oldestKey);
    }

    const pairId = crypto.randomBytes(12).toString('hex');
    const tvSecret = crypto.randomBytes(24).toString('hex');
    const shortCode = generateShortCode();
    const now = Date.now();

    tvPairs.set(pairId, {
      pairId,
      tvSecret,
      shortCode,
      createdAt: now,
      expiresAt: now + TV_PAIR_TTL_MS,
    });

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      pairId,
      tvSecret,
      shortCode,
      expiresInSec: Math.floor(TV_PAIR_TTL_MS / 1000),
    });
  });

  app.get('/api/auth/tv-pair/poll', (req: Request, res: Response) => {
    pruneTvPairs();
    res.setHeader('Cache-Control', 'no-store');

    const pairId = typeof req.query.id === 'string' ? req.query.id.trim() : '';
    const secret = typeof req.query.secret === 'string' ? req.query.secret.trim() : '';

    if (!/^[a-f0-9]{24}$/.test(pairId) || !/^[a-f0-9]{48}$/.test(secret)) {
      res.status(400).json({ status: 'expired', error: 'Sessão de pareamento inválida.' });
      return;
    }

    const entry = tvPairs.get(pairId);
    if (!entry || Date.now() > entry.expiresAt) {
      if (entry) tvPairs.delete(pairId);
      res.json({ status: 'expired' });
      return;
    }

    const expectedBuf = Buffer.from(entry.tvSecret, 'utf-8');
    const actualBuf = Buffer.from(secret, 'utf-8');
    if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
      res.status(403).json({ status: 'expired', error: 'Chave de pareamento inválida.' });
      return;
    }

    if (!entry.authorizedPayload) {
      res.json({ status: 'pending' });
      return;
    }

    const payload = entry.authorizedPayload;
    // One-time retrieval: remove pairing entry immediately
    tvPairs.delete(pairId);
    res.json({
      status: 'authorized',
      ...payload,
    });
  });

  app.post('/api/auth/tv-pair/authorize', async (req: Request, res: Response) => {
    pruneTvPairs();
    pruneOwnerSessions();
    pruneDriveSessions();

    const authHeader = req.headers.authorization || '';
    const accessToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!accessToken || accessToken.length < 20) {
      res.status(401).json({ error: 'Token Google ausente.' });
      return;
    }

    const pairIdInput = typeof req.body?.pairId === 'string' ? req.body.pairId.trim() : '';
    const codeInput =
      typeof req.body?.code === 'string'
        ? req.body.code.trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
        : '';

    let target: TvPairSession | undefined;
    if (/^[a-f0-9]{24}$/.test(pairIdInput)) {
      target = tvPairs.get(pairIdInput);
    } else if (/^[A-Z0-9]{6}$/.test(codeInput)) {
      for (const entry of tvPairs.values()) {
        if (entry.shortCode === codeInput) {
          target = entry;
          break;
        }
      }
    }

    if (!target || Date.now() > target.expiresAt) {
      if (target) tvPairs.delete(target.pairId);
      res.status(404).json({ error: 'Código da TV expirado ou não encontrado. Gere um novo na TV.' });
      return;
    }

    if (target.authorizedPayload) {
      res.status(409).json({ error: 'Este código da TV já foi utilizado.' });
      return;
    }

    try {
      const checkRes = await fetch(
        'https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress,photoLink)',
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (!checkRes.ok) {
        res.status(401).json({ error: 'Sessão Google inválida ou expirada.' });
        return;
      }

      const about = (await checkRes.json()) as {
        user?: { displayName?: string; emailAddress?: string; photoLink?: string };
      };
      const email = (about.user?.emailAddress || '').trim().toLowerCase();
      if (!email || email !== OWNER_EMAIL) {
        res.status(403).json({
          error: 'Acesso restrito. Apenas a conta Google do proprietário pode liberar a TV.',
        });
        return;
      }

      const ownerToken = signOwnerToken(email);
      const driveSessionId = crypto.randomBytes(24).toString('hex');
      const userProfile = {
        email,
        displayName: about.user?.displayName || email,
        photoLink: about.user?.photoLink || null,
      };

      const pairNow = Date.now();
      driveSessions.set(driveSessionId, {
        accessToken,
        ownerEmail: email,
        createdAt: pairNow,
        lastAccessedAt: pairNow,
        files: new Map(),
        probeCache: new Map(),
      });

      ownerSessions.set(ownerToken, {
        email,
        displayName: userProfile.displayName,
        createdAt: Date.now(),
        driveSessionId,
      });

      target.authorizedPayload = {
        ownerToken,
        driveSessionId,
        accessToken,
        hasFfmpeg: await ensureFfmpegReady(),
        pinnedConfig: ownerPinnedState,
        user: userProfile,
      };
      // Keep authorized payload briefly for TV poll pickup (up to 60s)
      target.expiresAt = Math.min(target.expiresAt, Date.now() + 60_000);

      res.json({ ok: true, user: userProfile });
    } catch {
      res.status(502).json({ error: 'Não foi possível validar sua conta Google.' });
    }
  });

  // ---------------------------------------------------------------------------
  // Status & Configuration Check
  // ---------------------------------------------------------------------------
  app.get('/api/telegram/status', requireOwnerAuth, async (_req: Request, res: Response) => {
    const callerAuthed = teleDrive.isAuthenticated();

    const stats = teleDrive.getStats();
    res.json({
      configured: isTelegramConfigured(),
      authenticated: callerAuthed,
      fixedViaEnv: teleDrive.isFixedViaEnv(),
      hasTmdbKey: isTmdbConfigured(),
      hasFfmpeg: await ensureFfmpegReady(),
      user: callerAuthed ? teleDrive.getUserInfo() : undefined,
      activeChannel: callerAuthed ? teleDrive.getActiveChannel() : null,
      channels: callerAuthed ? teleDrive.getChannels() : [],
      indexedCount: callerAuthed ? stats.indexedCount : 0,
      totalBytes: callerAuthed ? stats.totalBytes : 0,
    });
  });

  app.post('/api/telegram/export-session', requireTelegramAuth, (_req: Request, res: Response) => {
    const sessionString = teleDrive.exportSessionString();
    if (!sessionString) {
      res.status(404).json({ error: 'Sessão ativa indisponível para exportação.' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ sessionString });
  });

  // ---------------------------------------------------------------------------
  // Telegram MTProto QR Code Login (Recommended — instant, bypasses SMS delays)
  // ---------------------------------------------------------------------------
  app.post('/api/telegram/auth/qr/start', requireOwnerAuth, async (_req: Request, res: Response) => {
    try {
      const qr = await teleDrive.startQrLogin();
      res.json({ ok: true, ...qr });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erro ao gerar QR Code.' });
    }
  });

  app.get('/api/telegram/auth/qr/poll', requireOwnerAuth, async (_req: Request, res: Response) => {
    try {
      const result = await teleDrive.pollQrLogin();
      if (result.status === 'authenticated') {
        const token = issueBearerToken();
        if (result.sessionString) ownerPinnedState.tgSession = result.sessionString;
        const ch = teleDrive.getActiveChannel();
        if (ch) {
          ownerPinnedState.tgChannelId = ch.username ? `@${ch.username}` : FIXED_TELEGRAM_CHANNEL;
          ownerPinnedState.tgChannelTitle = ch.title;
        }
        res.json({
          status: 'authenticated',
          token,
          sessionString: result.sessionString,
          user: teleDrive.getUserInfo(),
          activeChannel: ch,
          channels: teleDrive.getChannels(),
        });
        return;
      }
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erro ao verificar QR Code.' });
    }
  });

  app.post('/api/telegram/auth/qr/password', requireOwnerAuth, async (req: Request, res: Response) => {
    try {
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      const result = await teleDrive.verifyQrPassword(password);
      const token = issueBearerToken();
      if (result.sessionString) ownerPinnedState.tgSession = result.sessionString;
      const ch = teleDrive.getActiveChannel();
      if (ch) {
        ownerPinnedState.tgChannelId = ch.username ? `@${ch.username}` : FIXED_TELEGRAM_CHANNEL;
        ownerPinnedState.tgChannelTitle = ch.title;
      }
      res.json({
        ok: true,
        token,
        sessionString: result.sessionString,
        user: teleDrive.getUserInfo(),
        activeChannel: ch,
        channels: teleDrive.getChannels(),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Senha 2FA incorreta.' });
    }
  });

  // ---------------------------------------------------------------------------
  // Telegram MTProto 2-Step Phone Login (uses server TELEGRAM_API_ID / TELEGRAM_API_HASH)
  // ---------------------------------------------------------------------------
  app.post('/api/telegram/auth/send-code', requireOwnerAuth, async (req: Request, res: Response) => {
    try {
      const phone = typeof req.body?.phone === 'string' ? req.body.phone : '';
      const forceSMS = Boolean(req.body?.forceSMS);
      const result = await teleDrive.sendLoginCode(phone, forceSMS);
      res.json({ ok: true, isCodeViaApp: result.isCodeViaApp });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erro ao enviar código.' });
    }
  });

  app.post('/api/telegram/auth/verify-code', requireOwnerAuth, async (req: Request, res: Response) => {
    try {
      const code = typeof req.body?.code === 'string' ? req.body.code : '';
      const password = typeof req.body?.password === 'string' ? req.body.password : undefined;
      const result = await teleDrive.verifyLoginCode(code, password);

      if (result.needsPassword) {
        res.json({ needsPassword: true });
        return;
      }

      const token = issueBearerToken();
      if (result.sessionString) ownerPinnedState.tgSession = result.sessionString;
      const ch = teleDrive.getActiveChannel();
      if (ch) {
        ownerPinnedState.tgChannelId = ch.username ? `@${ch.username}` : FIXED_TELEGRAM_CHANNEL;
        ownerPinnedState.tgChannelTitle = ch.title;
      }
      res.json({
        ok: true,
        token,
        sessionString: result.sessionString,
        user: teleDrive.getUserInfo(),
        activeChannel: ch,
        channels: teleDrive.getChannels(),
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erro ao verificar código.' });
    }
  });

  app.post('/api/telegram/auth/logout', requireTelegramAuth, async (req: Request, res: Response) => {
    const authHeader = req.headers.authorization || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (bearer) validSessionTokens.delete(bearer);
    delete ownerPinnedState.tgSession;
    await teleDrive.disconnect();
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // Channel selection (dialogs OR public @username / t.me link) & Catalog Scan
  // ---------------------------------------------------------------------------
  app.post('/api/telegram/channel', requireTelegramAuth, async (req: Request, res: Response) => {
    try {
      const channelRef =
        (typeof req.body?.channelRef === 'string' && req.body.channelRef.trim()) ||
        (typeof req.body?.channelId === 'string' && req.body.channelId.trim()) ||
        '';
      if (!channelRef) {
        res.status(400).json({ error: 'Informe o @usuario, link t.me/... ou ID do canal.' });
        return;
      }
      await teleDrive.selectChannel(channelRef);
      const ch = teleDrive.getActiveChannel();
      if (ch) {
        ownerPinnedState.tgChannelId = ch.username ? `@${ch.username}` : ch.id;
        ownerPinnedState.tgChannelTitle = ch.title;
      }
      res.json({ ok: true, activeChannel: ch, channels: teleDrive.getChannels() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Erro ao trocar de canal.' });
    }
  });

  app.get('/api/telegram/catalog', requireTelegramAuth, async (req: Request, res: Response) => {
    try {
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const data = await teleDrive.scanCatalog(refresh);

      // Attach short-lived signed stream tokens for all media and auxiliary IDs
      const streamTokens: Record<string, string> = {};
      const signAuxUrl = (url: string | null | undefined): string | null => {
        if (!url) return null;
        const m = /^\/api\/telegram\/aux\/([a-zA-Z0-9_-]+)$/.exec(url);
        if (!m) return url;
        const auxId = m[1];
        const tok = createStreamToken(auxId);
        streamTokens[auxId] = tok;
        return `${url}?st=${encodeURIComponent(tok)}`;
      };

      for (const m of data.movies) {
        streamTokens[m.file.id] = createStreamToken(m.file.id);
        m.posterUrl = signAuxUrl(m.posterUrl);
        m.file.folderPosterUrl = signAuxUrl(m.file.folderPosterUrl);
        for (const sub of m.file.subtitles) {
          streamTokens[sub.id] = createStreamToken(sub.id);
        }
      }
      for (const s of data.series) {
        s.posterUrl = signAuxUrl(s.posterUrl);
        for (const season of s.seasons) {
          for (const ep of season.episodes) {
            streamTokens[ep.file.id] = createStreamToken(ep.file.id);
            ep.file.folderPosterUrl = signAuxUrl(ep.file.folderPosterUrl);
            for (const sub of ep.file.subtitles) {
              streamTokens[sub.id] = createStreamToken(sub.id);
            }
          }
        }
      }

      res.json({
        movies: data.movies,
        series: data.series,
        indexedCount: data.indexedCount,
        totalBytes: data.totalBytes,
        activeChannel: teleDrive.getActiveChannel(),
        streamTokens,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : `Falha ao ler catálogo do canal ${FIXED_TELEGRAM_CHANNEL}.`,
      });
    }
  });

  // ---------------------------------------------------------------------------
  // Probe video duration & Dual Audio tracks via ffprobe
  // ---------------------------------------------------------------------------
  app.get('/api/telegram/probe/:id', requireTelegramAuth, async (req: Request, res: Response) => {
    const mediaId = String(req.params.id || '');
    if (!isValidMediaId(mediaId)) {
      res.status(400).json({ error: 'ID de mídia inválido.' });
      return;
    }

    try {
      const info = await teleDrive.probeMedia(mediaId, `http://127.0.0.1:${PORT}`, INTERNAL_TOKEN);
      res.json(info);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Não foi possível analisar as faixas de áudio.',
      });
    }
  });

  // ---------------------------------------------------------------------------
  // Stream video from TeleDrive Storage (Direct Range OR Live FFmpeg MKV Remux)
  // ---------------------------------------------------------------------------
  app.get('/api/telegram/stream/:id', async (req: Request, res: Response) => {
    const mediaId = String(req.params.id || '');
    const st = typeof req.query.st === 'string' ? req.query.st : '';

    if (!isValidMediaId(mediaId) || !verifyStreamToken(mediaId, st)) {
      res.status(401).json({ error: 'Token de reprodução inválido ou expirado.' });
      return;
    }

    const media = await resolveTelegramMedia(mediaId);
    if (!media) {
      res.status(404).json({ error: 'Arquivo não encontrado no catálogo.' });
      return;
    }

    const mode = req.query.mode === 'direct' ? 'direct' : 'remux';

    if (mode === 'direct' || !(await ensureFfmpegReady())) {
      await serveRawRangeStream(req, res, media);
      return;
    }

    // Live FFmpeg remux: keeps H.264 video intact (-c:v copy) and transcodes non-H.264 (e.g. x265/HEVC/XviD)
    // to H.264 for universal browser playback, while converting selected audio track (5.1 AC3/DTS) to AAC stereo.
    const audioTrack = Math.max(0, Math.min(15, parseInt(String(req.query.audio ?? '0'), 10) || 0));
    const startSec = Math.max(0, Math.min(86400, Number(req.query.start ?? '0') || 0));
    const forceTranscode = req.query.transcode === '1';
    let cachedProbe = teleDrive.getCachedProbe(mediaId);
    if (!cachedProbe) {
      try {
        cachedProbe = await Promise.race([
          teleDrive.probeMedia(mediaId, `http://127.0.0.1:${PORT}`, INTERNAL_TOKEN),
          new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 9_000)),
        ]);
      } catch {
        // Proceed with filename heuristics if probe fails
      }
    }
    const detectedCodec = (cachedProbe?.videoCodec || '').toLowerCase();
    const internalUrl = `http://127.0.0.1:${PORT}/_internal/raw/${encodeURIComponent(mediaId)}`;
    streamSyncedFfmpegRemux(req, res, {
      internalUrl,
      fileName: media.fileName,
      detectedCodec,
      detectedPixFmt: cachedProbe?.videoPixFmt,
      detectedProfile: cachedProbe?.videoProfile,
      detectedLevel: cachedProbe?.videoLevel,
      detectedWidth: cachedProbe?.width,
      detectedBitrate: cachedProbe?.bitrate,
      audioTrack,
      startSec,
      forceTranscode,
    });
  });

  app.get(
    [
      '/api/telegram/hls/:id/:st/:audio/:start/:tx/index.m3u8',
      '/api/telegram/hls/:id/:st/:audio/:start/index.m3u8',
    ],
    async (req: Request, res: Response) => {
      const mediaId = String(req.params.id || '');
      const st = String(req.params.st || '');
      if (!isValidMediaId(mediaId) || !verifyStreamToken(mediaId, st)) {
        res.status(401).json({ error: 'Token de reprodução inválido ou expirado.' });
        return;
      }
      const media = await resolveTelegramMedia(mediaId);
      if (!media) {
        res.status(404).json({ error: 'Arquivo não encontrado no catálogo.' });
        return;
      }
      const audioTrack = Math.max(0, Math.min(15, parseInt(String(req.params.audio || '0'), 10) || 0));
      const startSec = Math.max(0, Math.min(86400, Number(req.params.start || '0') || 0));
      const forceTranscode = req.params.tx === '1' || req.query.transcode === '1';
      let cachedProbe = teleDrive.getCachedProbe(mediaId);
      if (!cachedProbe && !forceTranscode) {
        try {
          // Ensure we know the exact video codec/level/10-bit profile before spawning FFmpeg
          // so HEVC or H.264 High@L5.1 videos with generic Telegram names are never misrouted to copy!
          cachedProbe = await Promise.race([
            teleDrive.probeMedia(mediaId, `http://127.0.0.1:${PORT}`, INTERNAL_TOKEN),
            new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 12_000)),
          ]);
        } catch {
          // fallback to filename heuristics
        }
      }
      const selectedAudio = cachedProbe?.audioTracks?.[audioTrack];
      const job = await ensureHlsJob({
        jobKey: `tg:${mediaId}:${audioTrack}:${startSec}:${forceTranscode ? 1 : 0}`,
        mediaKey: `tg:${mediaId}`,
        internalUrl: `http://127.0.0.1:${PORT}/_internal/raw/${encodeURIComponent(mediaId)}`,
        internalToken: INTERNAL_TOKEN,
        fileName: media.fileName,
        detectedCodec: (cachedProbe?.videoCodec || '').toLowerCase(),
        detectedPixFmt: cachedProbe?.videoPixFmt,
        detectedProfile: cachedProbe?.videoProfile,
        detectedLevel: cachedProbe?.videoLevel,
        detectedWidth: cachedProbe?.width,
        detectedBitrate: cachedProbe?.bitrate,
        detectedAudioCodec: selectedAudio?.codec,
        detectedAudioChannels: selectedAudio?.channels,
        forceTranscode,
        audioTrack,
        startSec,
      });
      if (!job) {
        res.status(503).json({ error: 'Conversor de vídeo indisponível no momento.' });
        return;
      }
      await serveHlsPlaylist(req, res, job);
    }
  );

  app.get(
    [
      '/api/telegram/hls/:id/:st/:audio/:start/:tx/:segName',
      '/api/telegram/hls/:id/:st/:audio/:start/:segName',
    ],
    async (req: Request, res: Response) => {
      const mediaId = String(req.params.id || '');
      const st = String(req.params.st || '');
      const segName = String(req.params.segName || '');
      if (!isValidMediaId(mediaId) || !verifyStreamToken(mediaId, st)) {
        res.status(401).end();
        return;
      }
      const media = await resolveTelegramMedia(mediaId);
      if (!media) {
        res.status(404).end();
        return;
      }
      const audioTrack = Math.max(0, Math.min(15, parseInt(String(req.params.audio || '0'), 10) || 0));
      const startSec = Math.max(0, Math.min(86400, Number(req.params.start || '0') || 0));
      const forceTranscode = req.params.tx === '1' || req.query.transcode === '1';
      const cachedProbe = teleDrive.getCachedProbe(mediaId);
      const selectedAudio = cachedProbe?.audioTracks?.[audioTrack];
      const job = await ensureHlsJob({
        jobKey: `tg:${mediaId}:${audioTrack}:${startSec}:${forceTranscode ? 1 : 0}`,
        mediaKey: `tg:${mediaId}`,
        internalUrl: `http://127.0.0.1:${PORT}/_internal/raw/${encodeURIComponent(mediaId)}`,
        internalToken: INTERNAL_TOKEN,
        fileName: media.fileName,
        detectedCodec: (cachedProbe?.videoCodec || '').toLowerCase(),
        detectedPixFmt: cachedProbe?.videoPixFmt,
        detectedProfile: cachedProbe?.videoProfile,
        detectedLevel: cachedProbe?.videoLevel,
        detectedWidth: cachedProbe?.width,
        detectedBitrate: cachedProbe?.bitrate,
        detectedAudioCodec: selectedAudio?.codec,
        detectedAudioChannels: selectedAudio?.channels,
        forceTranscode,
        audioTrack,
        startSec,
      });
      if (!job) {
        res.status(503).end();
        return;
      }
      await serveHlsSegment(req, res, job, segName);
    }
  );

  // ---------------------------------------------------------------------------
  // Auxiliary TeleDrive files (folder poster images & .srt/.vtt subtitles)
  // ---------------------------------------------------------------------------
  app.get('/api/telegram/aux/:id', async (req: Request, res: Response) => {
    const auxId = String(req.params.id || '');
    const st = typeof req.query.st === 'string' ? req.query.st : '';

    if (!isValidMediaId(auxId)) {
      res.status(400).end();
      return;
    }

    // Allow either valid signed stream token or verified owner session
    const hasAuth = verifyStreamToken(auxId, st) || (teleDrive.isAuthenticated() && isOwnerAuthenticated(req));

    if (!hasAuth) {
      res.status(401).end();
      return;
    }

    const aux = teleDrive.getAuxFileById(auxId);
    if (!aux) {
      res.status(404).end();
      return;
    }

    try {
      const buf = await teleDrive.downloadAuxFile(aux);
      if (aux.fileName.toLowerCase().endsWith('.srt')) {
        res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
        res.send(srtToVtt(buf.toString('utf-8')));
        return;
      }
      if (aux.fileName.toLowerCase().endsWith('.vtt')) {
        res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
        res.send(buf);
        return;
      }
      res.setHeader('Content-Type', aux.mimeType || 'image/jpeg');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.send(buf);
    } catch {
      res.status(500).end();
    }
  });

  // ---------------------------------------------------------------------------
  // Google Drive High-Speed Engine & Live HLS Remuxing (client-side Bearer only)
  // ---------------------------------------------------------------------------
  app.get('/_internal/gdrive-raw/:sid/:fileId', async (req: Request, res: Response) => {
    const token = req.headers['x-internal-token'];
    const remoteIp = req.socket.remoteAddress || '';
    const isLoopback =
      remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === '::ffff:127.0.0.1';
    if (!isLoopback || typeof token !== 'string' || token !== INTERNAL_TOKEN) {
      res.status(403).end();
      return;
    }

    const sid = String(req.params.sid || '');
    const fileId = String(req.params.fileId || '');
    if (!isValidSessionId(sid) || !isValidDriveFileId(fileId)) {
      res.status(400).end();
      return;
    }

    const session = driveSessions.get(sid);
    if (!session) {
      res.status(404).end();
      return;
    }
    session.lastAccessedAt = Date.now();
    const meta = session.files.get(fileId);

    await googleDriveEngine.serveRangeStream(req, res, {
      fileId,
      knownSize: meta?.size ?? 0,
      fileName: meta?.fileName,
      mimeType: meta?.mimeType,
      getAccessToken: () => session.accessToken,
      onResolvedSize: (sz) => {
        if (meta && meta.size === 0) meta.size = sz;
      },
    });
  });

  app.post('/api/gdrive/session', async (req: Request, res: Response) => {
    pruneDriveSessions();
    const authHeader = req.headers.authorization || '';
    const accessToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!accessToken || accessToken.length < 20) {
      res.status(401).json({ error: 'Token do Google Drive ausente.' });
      return;
    }

    try {
      const checkRes = await fetch(
        'https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress)',
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (!checkRes.ok) {
        res.status(401).json({ error: 'Token do Google Drive inválido ou expirado.' });
        return;
      }

      const about = (await checkRes.json()) as {
        user?: { displayName?: string; emailAddress?: string };
      };
      const email = (about.user?.emailAddress || '').trim().toLowerCase();
      if (!email || email !== OWNER_EMAIL) {
        res.status(403).json({
          error: 'Acesso restrito. Apenas a conta Google do proprietário pode acessar o LANOFLIX.',
        });
        return;
      }

      const sessionId = crypto.randomBytes(24).toString('hex');
      const nowTs = Date.now();
      driveSessions.set(sessionId, {
        accessToken,
        ownerEmail: email,
        createdAt: nowTs,
        lastAccessedAt: nowTs,
        files: new Map(),
        probeCache: new Map(),
      });
      res.json({ sessionId });
    } catch {
      res.status(502).json({ error: 'Não foi possível validar sua sessão do Google Drive.' });
    }
  });

  // Seamless in-place Google Drive token renewal: keeps exact sessionId, streamTokens, files & active HLS jobs intact
  app.put('/api/gdrive/session/:sid/token', requireOwnerAuth, async (req: Request, res: Response) => {
    pruneDriveSessions();
    const sid = String(req.params.sid || '');
    const authHeader = req.headers.authorization || '';
    const accessToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

    if (!isValidSessionId(sid)) {
      res.status(400).json({ error: 'Sessão do Google Drive inválida.' });
      return;
    }
    if (!accessToken || accessToken.length < 20) {
      res.status(401).json({ error: 'Novo token do Google Drive ausente.' });
      return;
    }

    try {
      const checkRes = await fetch(
        'https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress)',
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (!checkRes.ok) {
        res.status(401).json({ error: 'Token do Google Drive inválido ou expirado.' });
        return;
      }
      const about = (await checkRes.json()) as {
        user?: { displayName?: string; emailAddress?: string };
      };
      const email = (about.user?.emailAddress || '').trim().toLowerCase();
      if (!email || email !== OWNER_EMAIL) {
        res.status(403).json({ error: 'Conta Google não autorizada para renovar esta sessão.' });
        return;
      }

      const existing = driveSessions.get(sid);
      const nowTs = Date.now();
      if (existing) {
        existing.accessToken = accessToken;
        existing.lastAccessedAt = nowTs;
        res.json({ ok: true, sessionId: sid, preserved: true });
        return;
      }

      // If server restarted while movie was paused, recreate under the same validated sid
      driveSessions.set(sid, {
        accessToken,
        ownerEmail: email,
        createdAt: nowTs,
        lastAccessedAt: nowTs,
        files: new Map(),
        probeCache: new Map(),
      });
      res.json({ ok: true, sessionId: sid, preserved: false });
    } catch {
      res.status(502).json({ error: 'Não foi possível renovar sua sessão do Google Drive.' });
    }
  });

  app.post('/api/gdrive/register-files', (req: Request, res: Response) => {
    pruneDriveSessions();
    const sid = String(req.headers['x-drive-session'] || '');
    const authHeader = req.headers.authorization || '';
    const accessToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

    if (!isValidSessionId(sid)) {
      res.status(400).json({ error: 'Sessão do Google Drive inválida.' });
      return;
    }
    const session = driveSessions.get(sid);
    if (!session || !accessToken || session.accessToken !== accessToken) {
      res.status(401).json({ error: 'Sessão do Google Drive expirada.' });
      return;
    }
    session.lastAccessedAt = Date.now();

    const rawFiles = Array.isArray(req.body?.files) ? req.body.files.slice(0, 2500) : [];
    const streamTokens: Record<string, string> = {};

    for (const entry of rawFiles) {
      const id = typeof entry?.id === 'string' ? entry.id : '';
      const fileName = typeof entry?.fileName === 'string' ? entry.fileName.slice(0, 300) : '';
      const size = typeof entry?.size === 'number' && Number.isFinite(entry.size) ? Math.max(0, entry.size) : 0;
      const mimeType =
        typeof entry?.mimeType === 'string' ? entry.mimeType.slice(0, 120) : 'application/octet-stream';
      if (!isValidDriveFileId(id) || !fileName) continue;

      session.files.set(id, { fileName, size, mimeType });
      streamTokens[id] = createStreamToken(`gd:${sid}:${id}`);
    }

    res.json({ streamTokens });
  });

  app.get('/api/gdrive/probe/:fileId', async (req: Request, res: Response) => {
    const fileId = String(req.params.fileId || '');
    const sid = String(req.headers['x-drive-session'] || req.query.sid || '');
    const authHeader = req.headers.authorization || '';
    const accessToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

    if (!isValidDriveFileId(fileId) || !isValidSessionId(sid)) {
      res.status(400).json({ error: 'Parâmetros inválidos.' });
      return;
    }
    const session = driveSessions.get(sid);
    if (!session || !accessToken || session.accessToken !== accessToken) {
      res.status(401).json({ error: 'Sessão do Google Drive expirada.' });
      return;
    }
    session.lastAccessedAt = Date.now();
    const meta = session.files.get(fileId);
    if (!meta) {
      res.status(404).json({ error: 'Arquivo não encontrado na sessão do Google Drive.' });
      return;
    }

    const cached = session.probeCache.get(fileId) ?? googleDriveEngine.getCachedProbe(fileId, meta.size);
    if (cached) {
      session.probeCache.set(fileId, cached);
      res.json(cached);
      return;
    }

    try {
      const internalUrl = `http://127.0.0.1:${PORT}/_internal/gdrive-raw/${encodeURIComponent(sid)}/${encodeURIComponent(fileId)}`;
      const info = await probeInternalMediaUrl(internalUrl, meta.fileName);
      session.probeCache.set(fileId, info);
      googleDriveEngine.setCachedProbe(fileId, meta.size, info);
      res.json(info);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Não foi possível analisar o vídeo no Google Drive.',
      });
    }
  });

  app.get('/api/gdrive/stream/:fileId', async (req: Request, res: Response) => {
    const fileId = String(req.params.fileId || '');
    const sid = typeof req.query.sid === 'string' ? req.query.sid : '';
    const st = typeof req.query.st === 'string' ? req.query.st : '';

    if (!isValidDriveFileId(fileId) || !isValidSessionId(sid) || !verifyStreamToken(`gd:${sid}:${fileId}`, st)) {
      res.status(401).json({ error: 'Token de reprodução do Google Drive inválido ou expirado.' });
      return;
    }

    const session = driveSessions.get(sid);
    const meta = session?.files.get(fileId);
    if (!session || !meta) {
      res.status(404).json({ error: 'Sessão ou arquivo do Google Drive não encontrado.' });
      return;
    }
    session.lastAccessedAt = Date.now();

    const mode = req.query.mode === 'direct' ? 'direct' : 'remux';
    if (mode === 'direct' || !(await ensureFfmpegReady())) {
      await googleDriveEngine.serveRangeStream(req, res, {
        fileId,
        knownSize: meta.size,
        fileName: meta.fileName,
        mimeType: meta.mimeType,
        getAccessToken: () => session.accessToken,
        onResolvedSize: (sz) => {
          if (meta.size === 0) meta.size = sz;
        },
      });
      return;
    }

    const audioTrack = Math.max(0, Math.min(15, parseInt(String(req.query.audio ?? '0'), 10) || 0));
    const startSec = Math.max(0, Math.min(86400, Number(req.query.start ?? '0') || 0));
    const forceTranscode = req.query.transcode === '1';
    const internalUrl = `http://127.0.0.1:${PORT}/_internal/gdrive-raw/${encodeURIComponent(sid)}/${encodeURIComponent(fileId)}`;

    let cachedProbe = session.probeCache.get(fileId) ?? googleDriveEngine.getCachedProbe(fileId, meta.size);
    if (!cachedProbe) {
      try {
        cachedProbe = await probeInternalMediaUrl(internalUrl, meta.fileName);
        session.probeCache.set(fileId, cachedProbe);
        googleDriveEngine.setCachedProbe(fileId, meta.size, cachedProbe);
      } catch {
        // fallback to filename heuristics
      }
    }

    streamSyncedFfmpegRemux(req, res, {
      internalUrl,
      fileName: meta.fileName,
      detectedCodec: (cachedProbe?.videoCodec || '').toLowerCase(),
      detectedPixFmt: cachedProbe?.videoPixFmt,
      detectedProfile: cachedProbe?.videoProfile,
      detectedWidth: cachedProbe?.width,
      detectedBitrate: cachedProbe?.bitrate,
      audioTrack,
      startSec,
      forceTranscode,
    });
  });

  app.get(
    [
      '/api/gdrive/hls/:fileId/:sid/:st/:audio/:start/:tx/index.m3u8',
      '/api/gdrive/hls/:fileId/:sid/:st/:audio/:start/index.m3u8',
    ],
    async (req: Request, res: Response) => {
      const fileId = String(req.params.fileId || '');
      const sid = String(req.params.sid || '');
      const st = String(req.params.st || '');
      if (!isValidDriveFileId(fileId) || !isValidSessionId(sid) || !verifyStreamToken(`gd:${sid}:${fileId}`, st)) {
        res.status(401).json({ error: 'Token de reprodução do Google Drive inválido ou expirado.' });
        return;
      }
      const session = driveSessions.get(sid);
      const meta = session?.files.get(fileId);
      if (!session || !meta) {
        res.status(404).json({ error: 'Sessão ou arquivo do Google Drive não encontrado.' });
        return;
      }
      session.lastAccessedAt = Date.now();
      const audioTrack = Math.max(0, Math.min(15, parseInt(String(req.params.audio || '0'), 10) || 0));
      const startSec = Math.max(0, Math.min(86400, Number(req.params.start || '0') || 0));
      const forceTranscode = req.params.tx === '1' || req.query.transcode === '1';
      const internalUrl = `http://127.0.0.1:${PORT}/_internal/gdrive-raw/${encodeURIComponent(sid)}/${encodeURIComponent(fileId)}`;
      const cachedProbe = session.probeCache.get(fileId) ?? googleDriveEngine.getCachedProbe(fileId, meta.size);
      const selectedAudio = cachedProbe?.audioTracks?.[audioTrack];
      const job = await ensureHlsJob({
        jobKey: `gd:${sid}:${fileId}:${audioTrack}:${startSec}:${forceTranscode ? 1 : 0}`,
        mediaKey: `gd:${fileId}`,
        internalUrl,
        internalToken: INTERNAL_TOKEN,
        fileName: meta.fileName,
        detectedCodec: (cachedProbe?.videoCodec || '').toLowerCase(),
        detectedPixFmt: cachedProbe?.videoPixFmt,
        detectedProfile: cachedProbe?.videoProfile,
        detectedWidth: cachedProbe?.width,
        detectedBitrate: cachedProbe?.bitrate,
        detectedAudioCodec: selectedAudio?.codec,
        detectedAudioChannels: selectedAudio?.channels,
        forceTranscode,
        audioTrack,
        startSec,
      });
      if (!job) {
        res.status(503).json({ error: 'Conversor de vídeo indisponível no momento.' });
        return;
      }
      await serveHlsPlaylist(req, res, job);
    }
  );

  app.get(
    [
      '/api/gdrive/hls/:fileId/:sid/:st/:audio/:start/:tx/:segName',
      '/api/gdrive/hls/:fileId/:sid/:st/:audio/:start/:segName',
    ],
    async (req: Request, res: Response) => {
      const fileId = String(req.params.fileId || '');
      const sid = String(req.params.sid || '');
      const st = String(req.params.st || '');
      const segName = String(req.params.segName || '');
      if (!isValidDriveFileId(fileId) || !isValidSessionId(sid) || !verifyStreamToken(`gd:${sid}:${fileId}`, st)) {
        res.status(401).end();
        return;
      }
      const session = driveSessions.get(sid);
      const meta = session?.files.get(fileId);
      if (!session || !meta) {
        res.status(404).end();
        return;
      }
      session.lastAccessedAt = Date.now();
      const audioTrack = Math.max(0, Math.min(15, parseInt(String(req.params.audio || '0'), 10) || 0));
      const startSec = Math.max(0, Math.min(86400, Number(req.params.start || '0') || 0));
      const forceTranscode = req.params.tx === '1' || req.query.transcode === '1';
      const internalUrl = `http://127.0.0.1:${PORT}/_internal/gdrive-raw/${encodeURIComponent(sid)}/${encodeURIComponent(fileId)}`;
      const cachedProbe = session.probeCache.get(fileId) ?? googleDriveEngine.getCachedProbe(fileId, meta.size);
      const selectedAudio = cachedProbe?.audioTracks?.[audioTrack];
      const job = await ensureHlsJob({
        jobKey: `gd:${sid}:${fileId}:${audioTrack}:${startSec}:${forceTranscode ? 1 : 0}`,
        mediaKey: `gd:${fileId}`,
        internalUrl,
        internalToken: INTERNAL_TOKEN,
        fileName: meta.fileName,
        detectedCodec: (cachedProbe?.videoCodec || '').toLowerCase(),
        detectedPixFmt: cachedProbe?.videoPixFmt,
        detectedProfile: cachedProbe?.videoProfile,
        detectedWidth: cachedProbe?.width,
        detectedBitrate: cachedProbe?.bitrate,
        detectedAudioCodec: selectedAudio?.codec,
        detectedAudioChannels: selectedAudio?.channels,
        forceTranscode,
        audioTrack,
        startSec,
      });
      if (!job) {
        res.status(503).end();
        return;
      }
      await serveHlsSegment(req, res, job, segName);
    }
  );

  app.get('/api/gdrive/aux/:fileId', async (req: Request, res: Response) => {
    const fileId = String(req.params.fileId || '');
    const sid = typeof req.query.sid === 'string' ? req.query.sid : '';
    const st = typeof req.query.st === 'string' ? req.query.st : '';

    if (!isValidDriveFileId(fileId) || !isValidSessionId(sid) || !verifyStreamToken(`gd:${sid}:${fileId}`, st)) {
      res.status(401).end();
      return;
    }

    const session = driveSessions.get(sid);
    const meta = session?.files.get(fileId);
    if (!session || !meta) {
      res.status(404).end();
      return;
    }
    session.lastAccessedAt = Date.now();

    try {
      let upstream: globalThis.Response | null = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        upstream = await fetch(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`,
          { headers: { Authorization: `Bearer ${session.accessToken}` } }
        );
        if (upstream.ok || upstream.status === 401 || upstream.status === 404) break;
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
      }
      if (!upstream || !upstream.ok) {
        res.status(upstream?.status || 502).end();
        return;
      }
      const buf = Buffer.from(await upstream.arrayBuffer());
      if (meta.fileName.toLowerCase().endsWith('.srt')) {
        res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
        res.send(srtToVtt(buf.toString('utf-8')));
        return;
      }
      if (meta.fileName.toLowerCase().endsWith('.vtt')) {
        res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
        res.send(buf);
        return;
      }
      res.setHeader('Content-Type', meta.mimeType || 'image/jpeg');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.send(buf);
    } catch {
      res.status(500).end();
    }
  });

  // ---------------------------------------------------------------------------
  // Fixed PC HD Network Server Bridge (Home PC -> Smart TV & Web)
  // ---------------------------------------------------------------------------
  app.get('/api/pchd/status', requireOwnerAuth, async (_req: Request, res: Response) => {
    const status = await pcHdBridge.getStatus();
    res.json(status);
  });

  app.post('/api/pchd/connect', requireOwnerAuth, async (req: Request, res: Response) => {
    const url = typeof req.body?.url === 'string' ? req.body.url : '';
    const token = typeof req.body?.token === 'string' ? req.body.token : '';
    const label = typeof req.body?.label === 'string' ? req.body.label : undefined;

    try {
      const status = await pcHdBridge.connect(url, token, label);
      res.json(status);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Não foi possível conectar ao servidor do seu PC.',
      });
    }
  });

  app.post('/api/pchd/disconnect', requireOwnerAuth, (_req: Request, res: Response) => {
    pcHdBridge.disconnectSession();
    res.json({ ok: true });
  });

  app.get('/api/pchd/catalog', requireOwnerAuth, async (req: Request, res: Response) => {
    const forceRefresh = req.query.refresh === '1';
    try {
      const result = await pcHdBridge.scanCatalog(forceRefresh, (id) =>
        createStreamToken(`pchd:${id}`)
      );
      res.json(result);
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Não foi possível sincronizar o HD do PC.',
      });
    }
  });

  app.get('/_internal/pchd-raw/:id', async (req: Request, res: Response) => {
    const token = req.headers['x-internal-token'];
    if (token !== INTERNAL_TOKEN) {
      res.status(403).end();
      return;
    }
    const id = String(req.params.id || '');
    await pcHdBridge.proxyFileStream(req, res, id);
  });

  app.get('/api/pchd/probe/:id', requireOwnerAuth, async (req: Request, res: Response) => {
    const id = String(req.params.id || '');
    const entry = pcHdBridge.getFile(id);
    if (!entry) {
      res.status(404).json({ error: 'Arquivo não encontrado no catálogo do HD do PC.' });
      return;
    }

    const cached = pcHdBridge.getCachedProbe(id);
    if (cached) {
      res.json(cached);
      return;
    }

    try {
      const internalUrl = `http://127.0.0.1:${PORT}/_internal/pchd-raw/${encodeURIComponent(id)}`;
      const info = await probeInternalMediaUrl(internalUrl, entry.fileName);
      pcHdBridge.setCachedProbe(id, info);
      res.json(info);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Falha ao analisar faixas de áudio do vídeo.',
      });
    }
  });

  app.get('/api/pchd/stream/:id', async (req: Request, res: Response) => {
    const id = String(req.params.id || '');
    const st = typeof req.query.st === 'string' ? req.query.st : '';

    if (!verifyStreamToken(`pchd:${id}`, st)) {
      res.status(401).json({ error: 'Token de reprodução inválido ou expirado.' });
      return;
    }

    const entry = pcHdBridge.getFile(id);
    if (!entry) {
      res.status(404).json({ error: 'Arquivo não encontrado no HD do PC.' });
      return;
    }

    const mode = String(req.query.mode || 'direct');
    if (mode !== 'remux' || !(await ensureFfmpegReady())) {
      await pcHdBridge.proxyFileStream(req, res, id);
      return;
    }

    const audioTrack = Math.max(0, Math.min(15, parseInt(String(req.query.audio ?? '0'), 10) || 0));
    const startSec = Math.max(0, Math.min(86400, Number(req.query.start ?? '0') || 0));
    const forceTranscode = req.query.transcode === '1';
    const internalUrl = `http://127.0.0.1:${PORT}/_internal/pchd-raw/${encodeURIComponent(id)}`;

    let cachedProbe = pcHdBridge.getCachedProbe(id);
    if (!cachedProbe) {
      try {
        cachedProbe = await probeInternalMediaUrl(internalUrl, entry.fileName);
        pcHdBridge.setCachedProbe(id, cachedProbe);
      } catch {
        // fallback to filename heuristics
      }
    }

    streamSyncedFfmpegRemux(req, res, {
      internalUrl,
      fileName: entry.fileName,
      detectedCodec: (cachedProbe?.videoCodec || '').toLowerCase(),
      detectedPixFmt: cachedProbe?.videoPixFmt,
      detectedProfile: cachedProbe?.videoProfile,
      detectedWidth: cachedProbe?.width,
      detectedBitrate: cachedProbe?.bitrate,
      audioTrack,
      startSec,
      forceTranscode,
    });
  });

  app.get(
    [
      '/api/pchd/hls/:id/:st/:audio/:start/:tx/index.m3u8',
      '/api/pchd/hls/:id/:st/:audio/:start/index.m3u8',
    ],
    async (req: Request, res: Response) => {
      const id = String(req.params.id || '');
      const st = String(req.params.st || '');
      if (!verifyStreamToken(`pchd:${id}`, st)) {
        res.status(401).json({ error: 'Token de reprodução inválido ou expirado.' });
        return;
      }
      const entry = pcHdBridge.getFile(id);
      if (!entry) {
        res.status(404).json({ error: 'Arquivo não encontrado no HD do PC.' });
        return;
      }
      const audioTrack = Math.max(0, Math.min(15, parseInt(String(req.params.audio || '0'), 10) || 0));
      const startSec = Math.max(0, Math.min(86400, Number(req.params.start || '0') || 0));
      const forceTranscode = req.params.tx === '1' || req.query.transcode === '1';
      const internalUrl = `http://127.0.0.1:${PORT}/_internal/pchd-raw/${encodeURIComponent(id)}`;
      const cachedProbe = pcHdBridge.getCachedProbe(id);
      const job = await ensureHlsJob({
        jobKey: `pchd:${id}:${audioTrack}:${startSec}:${forceTranscode ? 1 : 0}`,
        mediaKey: `pchd:${id}`,
        internalUrl,
        internalToken: INTERNAL_TOKEN,
        fileName: entry.fileName,
        detectedCodec: (cachedProbe?.videoCodec || '').toLowerCase(),
        detectedPixFmt: cachedProbe?.videoPixFmt,
        detectedProfile: cachedProbe?.videoProfile,
        detectedWidth: cachedProbe?.width,
        detectedBitrate: cachedProbe?.bitrate,
        forceTranscode,
        audioTrack,
        startSec,
      });
      if (!job) {
        res.status(503).json({ error: 'Conversor de vídeo indisponível no momento.' });
        return;
      }
      await serveHlsPlaylist(req, res, job);
    }
  );

  app.get(
    [
      '/api/pchd/hls/:id/:st/:audio/:start/:tx/:segName',
      '/api/pchd/hls/:id/:st/:audio/:start/:segName',
    ],
    async (req: Request, res: Response) => {
      const id = String(req.params.id || '');
      const st = String(req.params.st || '');
      const segName = String(req.params.segName || '');
      if (!verifyStreamToken(`pchd:${id}`, st)) {
        res.status(401).end();
        return;
      }
      const entry = pcHdBridge.getFile(id);
      if (!entry) {
        res.status(404).end();
        return;
      }
      const audioTrack = Math.max(0, Math.min(15, parseInt(String(req.params.audio || '0'), 10) || 0));
      const startSec = Math.max(0, Math.min(86400, Number(req.params.start || '0') || 0));
      const forceTranscode = req.params.tx === '1' || req.query.transcode === '1';
      const internalUrl = `http://127.0.0.1:${PORT}/_internal/pchd-raw/${encodeURIComponent(id)}`;
      const cachedProbe = pcHdBridge.getCachedProbe(id);
      const job = await ensureHlsJob({
        jobKey: `pchd:${id}:${audioTrack}:${startSec}:${forceTranscode ? 1 : 0}`,
        mediaKey: `pchd:${id}`,
        internalUrl,
        internalToken: INTERNAL_TOKEN,
        fileName: entry.fileName,
        detectedCodec: (cachedProbe?.videoCodec || '').toLowerCase(),
        detectedPixFmt: cachedProbe?.videoPixFmt,
        detectedProfile: cachedProbe?.videoProfile,
        detectedWidth: cachedProbe?.width,
        detectedBitrate: cachedProbe?.bitrate,
        forceTranscode,
        audioTrack,
        startSec,
      });
      if (!job) {
        res.status(503).end();
        return;
      }
      await serveHlsSegment(req, res, job, segName);
    }
  );

  app.get('/api/pchd/aux/:id', async (req: Request, res: Response) => {
    const id = String(req.params.id || '');
    const st = typeof req.query.st === 'string' ? req.query.st : '';

    if (!verifyStreamToken(`pchd:${id}`, st)) {
      res.status(401).end();
      return;
    }

    await pcHdBridge.proxyAuxFile(res, id);
  });

  app.get('/api/pchd/download/server', requireOwnerAuth, (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="lanoflix-hd-server.mjs"');
    res.setHeader('Cache-Control', 'no-store');
    res.send(getPcHdServerScriptTemplate());
  });

  app.get('/api/pchd/download/windows-bat', requireOwnerAuth, (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="iniciar-lanoflix-hd.bat"');
    res.setHeader('Cache-Control', 'no-store');
    res.send(getWindowsLauncherBatTemplate());
  });

  // ---------------------------------------------------------------------------
  // TMDB Batch Metadata Lookup (also enriches Local HD / External Drive folders!)
  // ---------------------------------------------------------------------------
  app.post('/api/tmdb/enrich', requireOwnerAuth, async (req: Request, res: Response) => {
    if (!isTmdbConfigured()) {
      res.json({ configured: false, results: {} });
      return;
    }

    const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 60) : [];
    const results: Record<string, unknown> = {};

    const tasks = items.map(
      (item: { key?: unknown; kind?: unknown; title?: unknown; year?: unknown }) => async () => {
        if (
          typeof item?.key !== 'string' ||
          typeof item?.title !== 'string' ||
          (item.kind !== 'movie' && item.kind !== 'series')
        ) {
          return;
        }
        const year = typeof item.year === 'number' && Number.isFinite(item.year) ? item.year : null;
        const meta = await lookupTmdbMetadata(item.kind, item.title, year);
        if (meta) {
          results[item.key] = meta;
        }
      }
    );

    const concurrency = 6;
    let cursor = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
        while (cursor < tasks.length) {
          const i = cursor++;
          await tasks[i]();
        }
      })
    );

    res.json({ configured: true, results });
  });

  // ---------------------------------------------------------------------------
  // Vite Dev Middleware or Static Production Build
  // ---------------------------------------------------------------------------
  if (process.env.NODE_ENV !== 'production' && !process.argv.includes('--prod')) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`CineVault server running on http://localhost:${PORT}`);
  });
  server.requestTimeout = 0;
  server.timeout = 0;
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  const gracefulShutdown = async () => {
    try {
      await teleDrive.disconnect();
    } catch {
      // ignore disconnect errors during exit
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.once('SIGTERM', () => void gracefulShutdown());
  process.once('SIGINT', () => void gracefulShutdown());
}

async function serveRawRangeStream(
  req: Request,
  res: Response,
  media: {
    id: string;
    fileName: string;
    totalSize: number;
    mimeType: string;
    parts: Array<{
      seg: number;
      messageId: number;
      size: number;
      offsetStart: number;
      offsetEnd: number;
      media: any;
    }>;
  }
) {
  const totalSize = media.totalSize;
  const rangeHeader = req.headers.range;
  const isInternalLoopback =
    req.path.startsWith('/_internal/') || typeof req.headers['x-internal-token'] === 'string';
  let start = 0;
  let end = totalSize - 1;

  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match) {
      res.status(416).setHeader('Content-Range', `bytes */${totalSize}`).end();
      return;
    }
    if (!match[1] && match[2]) {
      start = Math.max(0, totalSize - parseInt(match[2], 10));
      end = totalSize - 1;
    } else {
      if (match[1]) start = parseInt(match[1], 10);
      if (match[2]) end = Math.min(totalSize - 1, parseInt(match[2], 10));
    }

    if (start >= totalSize || start > end) {
      res.status(416).setHeader('Content-Range', `bytes */${totalSize}`).end();
      return;
    }

    // Cap open-ended browser Range requests (Range: bytes=N-) to 8 MB windows for instant start & crisp seeking
    const MAX_EXTERNAL_RANGE_BYTES = 8 * 1024 * 1024;
    if (!match[2] && !isInternalLoopback && end - start + 1 > MAX_EXTERNAL_RANGE_BYTES) {
      end = start + MAX_EXTERNAL_RANGE_BYTES - 1;
    }
  }

  const contentLength = end - start + 1;
  const ext = media.fileName.toLowerCase();
  const contentType =
    ext.endsWith('.mp4') || ext.endsWith('.m4v')
      ? 'video/mp4'
      : ext.endsWith('.webm')
        ? 'video/webm'
        : ext.endsWith('.mkv')
          ? 'video/x-matroska'
          : media.mimeType || 'application/octet-stream';

  req.setTimeout(0);
  res.setTimeout(0);
  res.socket?.setNoDelay(true);

  res.status(rangeHeader ? 206 : 200);
  res.setHeader('Content-Type', contentType);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('Content-Length', String(contentLength));
  if (rangeHeader) {
    res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
  }

  const controller = new AbortController();
  const onAbort = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.on('close', onAbort);

  const waitForDrainOrAbort = () =>
    new Promise<void>((resolve) => {
      if (controller.signal.aborted || res.destroyed || res.writableEnded) {
        resolve();
        return;
      }
      const done = () => {
        res.removeListener('drain', done);
        res.removeListener('close', done);
        res.removeListener('error', done);
        controller.signal.removeEventListener('abort', done);
        resolve();
      };
      res.once('drain', done);
      res.once('close', done);
      res.once('error', done);
      controller.signal.addEventListener('abort', done, { once: true });
    });

  const hlsJobKey =
    isInternalLoopback && typeof req.headers['x-hls-job-key'] === 'string'
      ? req.headers['x-hls-job-key']
      : '';

  let bytesSent = 0;
  let streamFailed = false;
  try {
    for await (const chunk of teleDrive.streamByteRange(
      media as any,
      start,
      end,
      controller.signal
    )) {
      if (controller.signal.aborted || res.destroyed) break;
      if (hlsJobKey) {
        await waitForHlsJobPace(hlsJobKey, controller.signal);
        if (controller.signal.aborted || res.destroyed) break;
      }
      const canContinue = res.write(chunk);
      bytesSent += chunk.length;
      if (!canContinue) {
        await waitForDrainOrAbort();
      }
    }
  } catch (err) {
    streamFailed = true;
    if (!controller.signal.aborted) {
      console.error('Telegram range stream error:', err instanceof Error ? err.message : err);
    }
    if (!res.destroyed && bytesSent < contentLength) {
      // Destroy TCP connection rather than clean EOF so ffmpeg triggers -reconnect at exact byte offset
      res.destroy(err instanceof Error ? err : new Error('stream interrupted'));
      return;
    }
  } finally {
    res.removeListener('close', onAbort);
    if (!streamFailed && !res.writableEnded && !res.destroyed) {
      res.end();
      if (
        !isInternalLoopback &&
        !controller.signal.aborted &&
        contentLength >= 2 * 1024 * 1024 &&
        end + 1 < totalSize
      ) {
        teleDrive.warmAhead(media as any, end + 1, 5);
      }
    }
  }
}

startServer().catch((err) => {
  console.error('Failed to start CineVault server:', err);
  process.exit(1);
});
