import fs from 'fs';
import type { Request, Response } from 'express';
import type { MediaProbeInfo } from '../src/types/media.ts';
import { waitForHlsJobPace } from './hlsManager.ts';

const GD_CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB aligned blocks over Google Cloud <-> Drive fiber
const GD_EDGE_WINDOW = 2 * 1024 * 1024; // Pin first 2 MB and last 2 MB (moov / MKV EBML + Cues)
const GD_MAX_EDGE_CHUNKS = 16; // 32 MB pinned edge cache
const GD_MAX_ROLLING_CHUNKS = 24; // 48 MB rolling playback cache
const GD_MAX_EXTERNAL_RANGE = 32 * 1024 * 1024; // Cap raw direct browser range to 32 MB
const GD_PROBE_DISK_PATH = '/tmp/lanoflix-gd-probes.json';
const GD_MAX_DISK_PROBES = 400;

export class DriveUpstreamError extends Error {
  public readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'DriveUpstreamError';
    this.statusCode = statusCode;
  }
}

interface InFlightChunk {
  promise: Promise<Buffer>;
  waiters: number;
  controller: AbortController;
}

class GoogleDriveEngine {
  private edgeCache = new Map<string, Buffer>();
  private rollingCache = new Map<string, Buffer>();
  private inFlight = new Map<string, InFlightChunk>();
  private fileSizeCache = new Map<string, number>();
  private diskProbeCache = new Map<string, MediaProbeInfo>();

  constructor() {
    this.loadProbeCacheFromDisk();
  }

  private loadProbeCacheFromDisk(): void {
    try {
      if (!fs.existsSync(GD_PROBE_DISK_PATH)) return;
      const raw = fs.readFileSync(GD_PROBE_DISK_PATH, 'utf-8');
      const parsed = JSON.parse(raw) as Record<string, MediaProbeInfo>;
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (v && typeof v === 'object' && Array.isArray(v.audioTracks)) {
            this.diskProbeCache.set(k, v);
          }
        }
      }
    } catch {
      // ignore corrupt cache file
    }
  }

  private saveProbeCacheToDisk(): void {
    try {
      while (this.diskProbeCache.size > GD_MAX_DISK_PROBES) {
        const oldest = this.diskProbeCache.keys().next().value;
        if (oldest) this.diskProbeCache.delete(oldest);
        else break;
      }
      const obj: Record<string, MediaProbeInfo> = {};
      for (const [k, v] of this.diskProbeCache) {
        obj[k] = v;
      }
      fs.writeFileSync(GD_PROBE_DISK_PATH, JSON.stringify(obj), { mode: 0o600 });
    } catch {
      // non-fatal
    }
  }

  public getCachedProbe(fileId: string, size: number): MediaProbeInfo | undefined {
    return this.diskProbeCache.get(`${fileId}:${size}`);
  }

  public setCachedProbe(fileId: string, size: number, info: MediaProbeInfo): void {
    const key = `${fileId}:${size}`;
    this.diskProbeCache.delete(key);
    this.diskProbeCache.set(key, info);
    this.saveProbeCacheToDisk();
  }

  private isEdgeChunk(totalSize: number, chunkOffset: number): boolean {
    if (chunkOffset < GD_EDGE_WINDOW) return true;
    if (totalSize > 0 && chunkOffset + GD_CHUNK_SIZE >= Math.max(0, totalSize - GD_EDGE_WINDOW)) {
      return true;
    }
    return false;
  }

  private getFromCache(cacheKey: string): Buffer | undefined {
    const edge = this.edgeCache.get(cacheKey);
    if (edge) {
      this.edgeCache.delete(cacheKey);
      this.edgeCache.set(cacheKey, edge);
      return edge;
    }
    const rolling = this.rollingCache.get(cacheKey);
    if (rolling) {
      this.rollingCache.delete(cacheKey);
      this.rollingCache.set(cacheKey, rolling);
      return rolling;
    }
    return undefined;
  }

  private storeInCache(cacheKey: string, totalSize: number, chunkOffset: number, buf: Buffer): void {
    if (this.isEdgeChunk(totalSize, chunkOffset)) {
      if (this.edgeCache.size >= GD_MAX_EDGE_CHUNKS) {
        const oldest = this.edgeCache.keys().next().value;
        if (oldest) this.edgeCache.delete(oldest);
      }
      this.edgeCache.set(cacheKey, buf);
      return;
    }
    if (this.rollingCache.size >= GD_MAX_ROLLING_CHUNKS) {
      const oldest = this.rollingCache.keys().next().value;
      if (oldest) this.rollingCache.delete(oldest);
    }
    this.rollingCache.set(cacheKey, buf);
  }

  private async sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  public async resolveFileSize(
    fileId: string,
    knownSize: number,
    getAccessToken: () => string,
    signal?: AbortSignal
  ): Promise<number> {
    if (knownSize > 0) {
      this.fileSizeCache.set(fileId, knownSize);
      return knownSize;
    }
    const cached = this.fileSizeCache.get(fileId);
    if (cached && cached > 0) return cached;

    const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true&acknowledgeAbuse=true`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${getAccessToken()}`,
        Range: 'bytes=0-0',
      },
      signal,
    });
    if (res.status === 401) {
      throw new DriveUpstreamError(401, 'Sessão do Google Drive expirou.');
    }
    if (res.status === 403 || res.status === 404) {
      throw new DriveUpstreamError(res.status, `Google Drive retornou status ${res.status}.`);
    }
    const contentRange = res.headers.get('content-range') || '';
    const match = /\/(\d+)$/.exec(contentRange);
    let size = match ? Number(match[1]) : 0;
    if (!size) {
      size = Number(res.headers.get('content-length') || 0) || 0;
    }
    try {
      await res.body?.cancel();
    } catch {
      // ignore
    }
    if (size > 0) {
      this.fileSizeCache.set(fileId, size);
    }
    return size;
  }

  private async downloadChunkWithRetries(
    cacheKey: string,
    fileId: string,
    totalSize: number,
    chunkOffset: number,
    expectedLen: number,
    getAccessToken: () => string,
    signal: AbortSignal
  ): Promise<Buffer> {
    const endByte = chunkOffset + expectedLen - 1;
    const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true&acknowledgeAbuse=true`;
    let lastError: unknown;

    for (let attempt = 0; attempt < 6; attempt++) {
      if (signal.aborted) throw new Error('ABORTED');

      const attemptController = new AbortController();
      const onParentAbort = () => attemptController.abort();
      signal.addEventListener('abort', onParentAbort, { once: true });
      const timeoutTimer = setTimeout(() => attemptController.abort(), 16_000);

      try {
        const res = await fetch(url, {
          headers: {
            Authorization: `Bearer ${getAccessToken()}`,
            Range: `bytes=${chunkOffset}-${endByte}`,
          },
          signal: attemptController.signal,
        });

        if (res.status === 401) {
          throw new DriveUpstreamError(401, 'Sessão do Google Drive expirou.');
        }
        if (res.status === 404) {
          throw new DriveUpstreamError(404, 'Arquivo não encontrado no Google Drive.');
        }
        if (res.status === 403) {
          const errText = await res.text().catch(() => '');
          // Google returns 403 rateLimitExceeded / userRateLimitExceeded on burst throttling -> retryable
          if (/rateLimit|quota|limit/i.test(errText) && attempt < 5) {
            await this.sleepAbortable(Math.min(4000, 450 * (attempt + 1)), signal);
            continue;
          }
          throw new DriveUpstreamError(403, 'Sem permissão ou limite temporário atingido no Google Drive.');
        }

        if (res.status === 408 || res.status === 429 || res.status >= 500) {
          lastError = new DriveUpstreamError(res.status, `Google Drive upstream ${res.status}`);
          try {
            await res.body?.cancel();
          } catch {
            // ignore
          }
          const retryAfter = Number(res.headers.get('retry-after') || '0');
          const waitMs = retryAfter > 0
            ? Math.min(6000, retryAfter * 1000)
            : Math.min(3500, 300 * (attempt + 1));
          await this.sleepAbortable(waitMs, signal);
          continue;
        }

        if (!res.ok && res.status !== 206) {
          throw new DriveUpstreamError(res.status, `Google Drive retornou status ${res.status}`);
        }

        const arrBuf = await res.arrayBuffer();
        const buf = Buffer.from(arrBuf);

        // Guard against silent mid-transfer truncation
        if (buf.length < expectedLen && chunkOffset + buf.length < totalSize) {
          lastError = new Error(`TRUNCATED_CHUNK_${buf.length}_OF_${expectedLen}`);
          await this.sleepAbortable(250 * (attempt + 1), signal);
          continue;
        }

        this.storeInCache(cacheKey, totalSize, chunkOffset, buf);
        return buf;
      } catch (err) {
        if (signal.aborted) throw new Error('ABORTED');
        if (err instanceof DriveUpstreamError && (err.statusCode === 401 || err.statusCode === 403 || err.statusCode === 404)) {
          throw err;
        }
        lastError = err;
        await this.sleepAbortable(Math.min(3000, 250 * (attempt + 1)), signal);
      } finally {
        clearTimeout(timeoutTimer);
        signal.removeEventListener('abort', onParentAbort);
      }
    }

    throw lastError instanceof Error ? lastError : new Error('Falha ao baixar bloco do Google Drive.');
  }

  private fetchAlignedChunk(
    fileId: string,
    totalSize: number,
    chunkOffset: number,
    getAccessToken: () => string,
    signal?: AbortSignal
  ): Promise<Buffer> {
    if (signal?.aborted) return Promise.reject(new Error('ABORTED'));

    const expectedLen = Math.min(GD_CHUNK_SIZE, Math.max(0, totalSize - chunkOffset));
    if (expectedLen <= 0) return Promise.resolve(Buffer.alloc(0));

    const cacheKey = `${fileId}:${chunkOffset}`;
    const cached = this.getFromCache(cacheKey);
    if (cached) return Promise.resolve(cached);

    let entry = this.inFlight.get(cacheKey);
    if (!entry) {
      const controller = new AbortController();
      const promise = this.downloadChunkWithRetries(
        cacheKey,
        fileId,
        totalSize,
        chunkOffset,
        expectedLen,
        getAccessToken,
        controller.signal
      ).finally(() => {
        if (this.inFlight.get(cacheKey)?.promise === promise) {
          this.inFlight.delete(cacheKey);
        }
      });
      promise.catch(() => {});
      entry = { promise, waiters: 0, controller };
      this.inFlight.set(cacheKey, entry);
    }

    entry.waiters += 1;
    let released = false;
    const release = (wasAborted: boolean) => {
      if (released) return;
      released = true;
      entry!.waiters = Math.max(0, entry!.waiters - 1);
      if (wasAborted && entry!.waiters === 0) {
        entry!.controller.abort();
      }
    };

    return new Promise<Buffer>((resolve, reject) => {
      const onAbort = () => {
        release(true);
        reject(new Error('ABORTED'));
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      entry!.promise.then(
        (buf) => {
          signal?.removeEventListener('abort', onAbort);
          release(false);
          resolve(buf);
        },
        (err) => {
          signal?.removeEventListener('abort', onAbort);
          release(false);
          reject(err);
        }
      );
    });
  }

  public warmAhead(
    fileId: string,
    totalSize: number,
    startByte: number,
    getAccessToken: () => string,
    chunkCount = 2
  ): void {
    if (startByte < 0 || startByte >= totalSize) return;
    let offset = Math.floor(startByte / GD_CHUNK_SIZE) * GD_CHUNK_SIZE;
    let remaining = Math.max(1, Math.min(3, chunkCount));
    while (remaining > 0 && offset < totalSize) {
      const cacheKey = `${fileId}:${offset}`;
      if (!this.getFromCache(cacheKey) && !this.inFlight.has(cacheKey)) {
        void this.fetchAlignedChunk(fileId, totalSize, offset, getAccessToken).catch(() => {});
      }
      offset += GD_CHUNK_SIZE;
      remaining -= 1;
    }
  }

  /**
   * Streams an exact byte range [start, end] (inclusive) from Google Drive using
   * 2 MB aligned blocks, pinned edge caching, rolling LRU cache, and adaptive
   * slow-start pipelining (1 -> 2 -> 4 chunks = up to 8 MB lookahead).
   */
  public async *streamByteRange(
    fileId: string,
    totalSize: number,
    start: number,
    end: number,
    getAccessToken: () => string,
    signal?: AbortSignal,
    paceHook?: () => Promise<void>
  ): AsyncGenerator<Buffer> {
    const clampedStart = Math.max(0, start);
    const clampedEnd = Math.min(totalSize - 1, end);
    if (clampedStart > clampedEnd) return;

    const totalRangeBytes = clampedEnd - clampedStart + 1;
    const isSmallProbe = totalRangeBytes <= GD_CHUNK_SIZE;
    const maxLookahead = isSmallProbe ? 1 : 4;
    let chunksDelivered = 0;

    const firstChunkOffset = Math.floor(clampedStart / GD_CHUNK_SIZE) * GD_CHUNK_SIZE;
    const lastChunkOffset = Math.floor(clampedEnd / GD_CHUNK_SIZE) * GD_CHUNK_SIZE;
    const queue: Array<{ chunkOffset: number; promise: Promise<Buffer> }> = [];
    let nextPrefetchOffset = firstChunkOffset;

    const getDynamicLookahead = () => {
      if (isSmallProbe) return 1;
      if (chunksDelivered === 0) return 1;
      if (chunksDelivered === 1) return 2;
      return maxLookahead;
    };

    const pushPrefetch = () => {
      const target = getDynamicLookahead();
      while (
        queue.length < target &&
        nextPrefetchOffset <= lastChunkOffset &&
        !signal?.aborted
      ) {
        const offset = nextPrefetchOffset;
        nextPrefetchOffset += GD_CHUNK_SIZE;
        const p = this.fetchAlignedChunk(fileId, totalSize, offset, getAccessToken, signal);
        p.catch(() => {});
        queue.push({ chunkOffset: offset, promise: p });
      }
    };

    pushPrefetch();

    let cursor = clampedStart;
    while (cursor <= clampedEnd && queue.length > 0) {
      if (signal?.aborted) return;

      const current = queue.shift()!;
      const rawChunk = await current.promise;
      if (rawChunk.length === 0) break;

      chunksDelivered += 1;
      if (paceHook) {
        await paceHook();
        if (signal?.aborted) return;
      }
      pushPrefetch();

      const sliceStart = cursor - current.chunkOffset;
      const maxAvailableEnd = current.chunkOffset + rawChunk.length - 1;
      const sliceEndInclusive = Math.min(clampedEnd, maxAvailableEnd);
      if (sliceEndInclusive < cursor) break;

      const slice = rawChunk.subarray(sliceStart, sliceEndInclusive - current.chunkOffset + 1);
      if (slice.length > 0) {
        yield slice;
        cursor = sliceEndInclusive + 1;
      } else {
        break;
      }
    }
  }

  public async serveRangeStream(
    req: Request,
    res: Response,
    opts: {
      fileId: string;
      knownSize: number;
      fileName?: string;
      mimeType?: string;
      getAccessToken: () => string;
      onResolvedSize?: (size: number) => void;
    }
  ): Promise<void> {
    req.setTimeout(0);
    res.setTimeout(0);
    res.socket?.setNoDelay(true);

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    req.on('close', onAbort);
    res.on('close', onAbort);

    let totalSize = opts.knownSize;
    try {
      totalSize = await this.resolveFileSize(
        opts.fileId,
        opts.knownSize,
        opts.getAccessToken,
        controller.signal
      );
      if (totalSize > 0 && opts.onResolvedSize) {
        opts.onResolvedSize(totalSize);
      }
    } catch (err) {
      req.removeListener('close', onAbort);
      res.removeListener('close', onAbort);
      if (controller.signal.aborted || res.headersSent) return;
      const status = err instanceof DriveUpstreamError ? err.statusCode : 502;
      res.status(status).end();
      return;
    }

    if (!totalSize || totalSize <= 0) {
      req.removeListener('close', onAbort);
      res.removeListener('close', onAbort);
      if (!res.headersSent) res.status(404).end();
      return;
    }

    const isInternalLoopback = Boolean(req.headers['x-internal-token']);
    const rangeHeader = req.headers.range;
    let start = 0;
    let end = totalSize - 1;
    let statusCode = 200;

    if (rangeHeader) {
      const match = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
      if (!match) {
        req.removeListener('close', onAbort);
        res.removeListener('close', onAbort);
        res.status(416).setHeader('Content-Range', `bytes */${totalSize}`).end();
        return;
      }
      const rawStart = match[1];
      const rawEnd = match[2];
      if (rawStart === '' && rawEnd !== '') {
        const suffix = Number(rawEnd);
        start = Math.max(0, totalSize - suffix);
        end = totalSize - 1;
      } else {
        start = rawStart ? Number(rawStart) : 0;
        end = rawEnd ? Math.min(totalSize - 1, Number(rawEnd)) : totalSize - 1;
      }
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= totalSize) {
        req.removeListener('close', onAbort);
        res.removeListener('close', onAbort);
        res.status(416).setHeader('Content-Range', `bytes */${totalSize}`).end();
        return;
      }
      if (!isInternalLoopback && rawEnd === '' && end - start + 1 > GD_MAX_EXTERNAL_RANGE) {
        end = Math.min(totalSize - 1, start + GD_MAX_EXTERNAL_RANGE - 1);
      }
      statusCode = 206;
    } else if (!isInternalLoopback && totalSize > GD_MAX_EXTERNAL_RANGE) {
      end = GD_MAX_EXTERNAL_RANGE - 1;
      statusCode = 206;
    }

    const contentLength = end - start + 1;
    const ext = (opts.fileName || '').toLowerCase();
    const contentType = ext.endsWith('.mp4') || ext.endsWith('.m4v')
      ? 'video/mp4'
      : ext.endsWith('.webm')
        ? 'video/webm'
        : ext.endsWith('.mkv')
          ? 'video/x-matroska'
          : opts.mimeType || 'application/octet-stream';

    const waitForDrainOrAbort = () =>
      new Promise<void>((resolve) => {
        if (controller.signal.aborted || res.destroyed || res.writableEnded) {
          resolve();
          return;
        }
        const cleanup = () => {
          res.removeListener('drain', onDone);
          res.removeListener('close', onDone);
          res.removeListener('error', onDone);
          controller.signal.removeEventListener('abort', onDone);
        };
        const onDone = () => {
          cleanup();
          resolve();
        };
        res.once('drain', onDone);
        res.once('close', onDone);
        res.once('error', onDone);
        controller.signal.addEventListener('abort', onDone, { once: true });
      });

    let headersWritten = false;
    let bytesSent = 0;
    let streamFailed = false;

    const hlsJobKey =
      isInternalLoopback && typeof req.headers['x-hls-job-key'] === 'string'
        ? req.headers['x-hls-job-key']
        : '';
    const paceHook = hlsJobKey
      ? () => waitForHlsJobPace(hlsJobKey, controller.signal)
      : undefined;

    try {
      for await (const chunk of this.streamByteRange(
        opts.fileId,
        totalSize,
        start,
        end,
        opts.getAccessToken,
        controller.signal,
        paceHook
      )) {
        if (controller.signal.aborted || res.destroyed) break;
        if (!headersWritten) {
          headersWritten = true;
          res.status(statusCode);
          res.setHeader('Content-Type', contentType);
          res.setHeader('Accept-Ranges', 'bytes');
          res.setHeader('Content-Length', String(contentLength));
          res.setHeader('X-Accel-Buffering', 'no');
          if (statusCode === 206) {
            res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
          }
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
        console.error(
          `[gdrive-engine] stream error for ${opts.fileId}:`,
          err instanceof Error ? err.message : err
        );
      }
      if (!headersWritten && !res.headersSent) {
        const status = err instanceof DriveUpstreamError ? err.statusCode : 502;
        res.status(status).end();
        return;
      }
      if (!res.destroyed && bytesSent < contentLength) {
        // Destroy socket on mid-stream error so ffmpeg -reconnect resumes at exact byte offset
        res.destroy(err instanceof Error ? err : new Error('gdrive stream interrupted'));
        return;
      }
    } finally {
      req.removeListener('close', onAbort);
      res.removeListener('close', onAbort);
      if (!streamFailed && !res.writableEnded && !res.destroyed) {
        if (!headersWritten && !res.headersSent) {
          res.status(statusCode);
          res.setHeader('Content-Type', contentType);
          res.setHeader('Accept-Ranges', 'bytes');
          res.setHeader('Content-Length', '0');
        }
        res.end();
        if (
          !isInternalLoopback &&
          !controller.signal.aborted &&
          contentLength >= 4 * 1024 * 1024 &&
          end + 1 < totalSize
        ) {
          this.warmAhead(opts.fileId, totalSize, end + 1, opts.getAccessToken, 2);
        }
      }
    }
  }
}

export const googleDriveEngine = new GoogleDriveEngine();
