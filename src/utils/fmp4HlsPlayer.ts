export interface HlsSegmentEntry {
  index: number;
  uri: string;
  duration: number;
  startTime: number;
  endTime: number;
}

export interface Fmp4HlsPlayerOptions {
  video: HTMLVideoElement;
  playlistUrl: string;
  onFatalError: (reason: string) => void;
  onManifestLoaded?: (totalSegments: number) => void;
}

export function supportsFmp4Mse(): boolean {
  if (typeof window === 'undefined' || typeof MediaSource === 'undefined') return false;
  if (typeof MediaSource.isTypeSupported !== 'function') return false;
  return (
    MediaSource.isTypeSupported('video/mp4; codecs="avc1.640028, mp4a.40.2"') ||
    MediaSource.isTypeSupported('video/mp4; codecs="avc1.4d401f, mp4a.40.2"')
  );
}

function findAsciiBox(bytes: Uint8Array, tag: string): number {
  const b0 = tag.charCodeAt(0);
  const b1 = tag.charCodeAt(1);
  const b2 = tag.charCodeAt(2);
  const b3 = tag.charCodeAt(3);
  for (let i = 0; i <= bytes.length - 4; i++) {
    if (
      bytes[i] === b0 &&
      bytes[i + 1] === b1 &&
      bytes[i + 2] === b2 &&
      bytes[i + 3] === b3
    ) {
      return i;
    }
  }
  return -1;
}

function detectMimeCodecFromInit(initBytes: Uint8Array): {
  mime: string | null;
  codecUnsupported: boolean;
} {
  const hex = (n: number) => n.toString(16).padStart(2, '0');
  const avcIdx = findAsciiBox(initBytes, 'avcC');
  const hasMp4a = findAsciiBox(initBytes, 'mp4a') >= 0;

  // Reject non-AVC video tracks (HEVC/hvcC, MPEG4/mp4v, AV1/av01, VP9/vp09, VC-1) immediately
  // instead of lying to MSE with an avc1 string, so the player auto-switches to universal H.264 transcode.
  if (avcIdx < 0 || avcIdx + 7 >= initBytes.length) {
    return { mime: null, codecUnsupported: true };
  }

  const profileIdc = initBytes[avcIdx + 5];
  const compatFlags = initBytes[avcIdx + 6];
  const levelIdc = initBytes[avcIdx + 7];

  // 10-bit / 4:2:2 / 4:4:4 H.264 profiles (High 10=110, High 4:2:2=122, High 4:4:4=244) fail on most browsers & TVs
  if (profileIdc === 0x6e || profileIdc === 0x7a || profileIdc === 0xf4 || levelIdc > 42) {
    return { mime: null, codecUnsupported: true };
  }

  const avcCodec = `avc1.${hex(profileIdc)}${hex(compatFlags)}${hex(levelIdc)}`;
  const exactMime = hasMp4a
    ? `video/mp4; codecs="${avcCodec}, mp4a.40.2"`
    : `video/mp4; codecs="${avcCodec}"`;

  if (MediaSource.isTypeSupported(exactMime)) {
    return { mime: exactMime, codecUnsupported: false };
  }

  return { mime: null, codecUnsupported: true };
}

function parseHlsPlaylist(text: string): {
  initUri: string | null;
  segments: HlsSegmentEntry[];
  ended: boolean;
} {
  const lines = text.split(/\r?\n/);
  let initUri: string | null = null;
  let ended = false;
  const segments: HlsSegmentEntry[] = [];
  let pendingDur = 4;
  let cursor = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MAP:')) {
      const m = /URI="([^"]+)"/.exec(line);
      if (m) initUri = m[1];
    } else if (line.startsWith('#EXTINF:')) {
      const val = parseFloat(line.slice('#EXTINF:'.length).split(',')[0]);
      if (Number.isFinite(val) && val > 0) pendingDur = val;
    } else if (line === '#EXT-X-ENDLIST') {
      ended = true;
    } else if (!line.startsWith('#')) {
      const startTime = cursor;
      cursor += pendingDur;
      segments.push({
        index: segments.length,
        uri: line,
        duration: pendingDur,
        startTime,
        endTime: cursor,
      });
    }
  }

  return { initUri, segments, ended };
}

/**
 * Lightweight, zero-dependency MSE fMP4 HLS engine for Chrome/Edge/Firefox/Android/Smart TV.
 * Streams small independent .m4s segments from FFmpeg's local read-ahead buffer with
 * automatic silent retries, smart back-buffer eviction, and micro-gap nudging.
 */
export class Fmp4HlsPlayer {
  private video: HTMLVideoElement;
  private playlistUrl: string;
  private baseUrl: string;
  private onFatalError: (reason: string) => void;
  private onManifestLoaded?: (totalSegments: number) => void;

  private mediaSource: MediaSource | null = null;
  private objectUrl: string | null = null;
  private sourceBuffer: SourceBuffer | null = null;
  private destroyed = false;
  private abortController = new AbortController();
  private segFetchAbort: AbortController | null = null;

  private initUri: string | null = null;
  private segments: HlsSegmentEntry[] = [];
  private playlistEnded = false;
  private nextSegIdx = 0;
  private hasSnappedInitialOffset = false;
  private targetForwardSec = 44;
  private pendingSeekTarget: number | null = null;
  private lastNewSegmentAt = Date.now();
  private lastObservedTime = -1;
  private lastObservedMoveAt = Date.now();

  private loopRunning = false;
  private manifestPollTimer: number | null = null;
  private pumpTimer: number | null = null;
  private waitingListener: (() => void) | null = null;
  private timeUpdateListener: (() => void) | null = null;

  constructor(opts: Fmp4HlsPlayerOptions) {
    this.video = opts.video;
    this.playlistUrl = opts.playlistUrl.includes('?')
      ? `${opts.playlistUrl}&mse=1`
      : `${opts.playlistUrl}?mse=1`;
    const cleanPath = opts.playlistUrl.split('?')[0];
    this.baseUrl = cleanPath.slice(0, cleanPath.lastIndexOf('/') + 1);
    this.onFatalError = opts.onFatalError;
    this.onManifestLoaded = opts.onManifestLoaded;
    void this.start();
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.abortController.abort();
    this.segFetchAbort?.abort();
    this.segFetchAbort = null;

    if (this.manifestPollTimer !== null) {
      window.clearInterval(this.manifestPollTimer);
      this.manifestPollTimer = null;
    }
    if (this.pumpTimer !== null) {
      window.clearInterval(this.pumpTimer);
      this.pumpTimer = null;
    }
    if (this.waitingListener) {
      this.video.removeEventListener('waiting', this.waitingListener);
      this.waitingListener = null;
    }
    if (this.timeUpdateListener) {
      this.video.removeEventListener('timeupdate', this.timeUpdateListener);
      this.timeUpdateListener = null;
    }

    try {
      if (this.mediaSource && this.mediaSource.readyState === 'open') {
        if (this.sourceBuffer && this.sourceBuffer.updating) {
          this.sourceBuffer.abort();
        }
        this.mediaSource.endOfStream();
      }
    } catch {
      // ignore teardown errors
    }

    if (this.objectUrl) {
      try {
        this.video.removeAttribute('src');
        this.video.load();
      } catch {
        // ignore
      }
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
    this.mediaSource = null;
    this.sourceBuffer = null;
  }

  /**
   * Attempts an instant in-window seek without restarting server FFmpeg.
   * Returns true if target time is already buffered or already generated in the active playlist.
   */
  public seekLocal(relSec: number): boolean {
    if (this.destroyed || !this.sourceBuffer) return false;
    const clamped = Math.max(0, relSec);

    // 1. Already inside MSE buffered ranges -> instantaneous 0ms seek
    const buffered = this.video.buffered;
    for (let i = 0; i < buffered.length; i++) {
      if (clamped >= buffered.start(i) && clamped <= buffered.end(i) - 0.2) {
        this.video.currentTime = clamped;
        this.nudgeIfAtGap();
        void this.pumpLoop();
        return true;
      }
    }

    // 2. Inside already-generated server .m4s segments still retained on disk -> jump without restarting FFmpeg
    if (this.segments.length > 0) {
      const lastSeg = this.segments[this.segments.length - 1];
      if (clamped <= lastSeg.endTime - 0.5) {
        const idx = this.segments.findIndex((s) => clamped >= s.startTime && clamped < s.endTime);
        const targetIdx = idx >= 0 ? idx : Math.max(0, this.segments.length - 1);
        const minRetainedIdx = Math.max(0, this.nextSegIdx - 16);
        if (targetIdx >= minRetainedIdx) {
          this.pendingSeekTarget = clamped;
          this.nextSegIdx = targetIdx;
          this.segFetchAbort?.abort();
          void this.pumpLoop();
          return true;
        }
      }
    }

    return false;
  }

  private resolveUri(uri: string): string {
    if (/^https?:\/\//i.test(uri) || uri.startsWith('/')) return uri;
    return `${this.baseUrl}${uri}`;
  }

  private async fetchWithRetries(
    url: string,
    asText: boolean,
    signal: AbortSignal,
    maxAttempts = 10
  ): Promise<string | ArrayBuffer> {
    let lastErr: unknown;
    const delays = [500, 900, 1300, 1800, 2200, 2800, 3200, 3600, 4000, 4500];
    let networkFailures = 0;
    let warmingRetries = 0;
    const maxWarmingRetries = 28; // Up to ~40s silent patience while FFmpeg seeks a 22 GB file

    while (true) {
      if (signal.aborted || this.destroyed) {
        throw new Error('ABORTED');
      }
      try {
        const res = await fetch(url, {
          signal,
          cache: 'no-store',
        });
        if (res.status === 401 || res.status === 403) {
          throw new Error(`AUTH_${res.status}`);
        }
        if (res.status === 404) {
          // 404 usually means server restarted or session vanished; fast-fail after 2 attempts
          networkFailures += 1;
          lastErr = new Error('HTTP_404');
          if (networkFailures >= 2) {
            break;
          }
          await this.sleep(600, signal);
          continue;
        }
        if (res.status === 502) {
          // 502 from server HLS means FFmpeg exited abnormally; fast-fail after 3 attempts to trigger clean recovery
          networkFailures += 1;
          lastErr = new Error('HTTP_502');
          if (networkFailures >= 3) {
            break;
          }
          await this.sleep(800, signal);
          continue;
        }
        if (res.status === 503) {
          // Server FFmpeg is alive and warming up / seeking — wait quietly without erroring
          warmingRetries += 1;
          if (warmingRetries > maxWarmingRetries) {
            throw new Error('HTTP_503');
          }
          await this.sleep(1200, signal);
          continue;
        }
        if (!res.ok) {
          throw new Error(`HTTP_${res.status}`);
        }
        return asText ? await res.text() : await res.arrayBuffer();
      } catch (err) {
        lastErr = err;
        if (signal.aborted || this.destroyed) throw new Error('ABORTED');
        if (err instanceof Error && err.message.startsWith('AUTH_')) throw err;
        networkFailures += 1;
        if (networkFailures >= maxAttempts) {
          break;
        }
        await this.sleep(delays[Math.min(networkFailures - 1, delays.length - 1)], signal);
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error('NETWORK_FAILED');
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.destroyed) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        window.clearTimeout(timer);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async start(): Promise<void> {
    try {
      // 1. Fetch initial playlist & init.mp4 first so we know exact H.264/AAC codec string
      await this.refreshManifest();
      if (this.destroyed) return;

      const initUrl = this.resolveUri(this.initUri || 'init.mp4');
      const initBuf = (await this.fetchWithRetries(
        initUrl,
        false,
        this.abortController.signal
      )) as ArrayBuffer;
      if (this.destroyed) return;

      const initBytes = new Uint8Array(initBuf);
      const detected = detectMimeCodecFromInit(initBytes);
      if (!detected.mime) {
        this.onFatalError(detected.codecUnsupported ? 'CODEC_UNSUPPORTED' : 'MSE_UNSUPPORTED');
        return;
      }

      // 2. Attach MediaSource to <video> and wait for sourceopen
      const ms = new MediaSource();
      this.mediaSource = ms;
      this.objectUrl = URL.createObjectURL(ms);
      this.video.src = this.objectUrl;

      await new Promise<void>((resolve, reject) => {
        const onOpen = () => {
          cleanup();
          resolve();
        };
        const onAbort = () => {
          cleanup();
          reject(new Error('ABORTED'));
        };
        const cleanup = () => {
          ms.removeEventListener('sourceopen', onOpen);
          this.abortController.signal.removeEventListener('abort', onAbort);
        };
        ms.addEventListener('sourceopen', onOpen, { once: true });
        this.abortController.signal.addEventListener('abort', onAbort, { once: true });
      });

      if (this.destroyed || ms.readyState !== 'open') return;

      const sb = ms.addSourceBuffer(detected.mime);
      sb.mode = 'segments';
      this.sourceBuffer = sb;

      try {
        await this.appendToSourceBuffer(initBuf);
      } catch {
        if (!this.destroyed) {
          this.onFatalError('CODEC_UNSUPPORTED');
        }
        return;
      }
      if (this.destroyed) return;

      // 3. Attach smooth gap-nudging listeners & periodic manifest/buffer pump
      this.waitingListener = () => {
        this.nudgeIfAtGap();
        void this.pumpLoop();
      };
      this.timeUpdateListener = () => {
        this.nudgeIfAtGap();
      };
      this.video.addEventListener('waiting', this.waitingListener);
      this.video.addEventListener('timeupdate', this.timeUpdateListener);

      this.lastNewSegmentAt = Date.now();
      this.lastObservedMoveAt = Date.now();

      this.manifestPollTimer = window.setInterval(() => {
        if (!this.destroyed && !this.playlistEnded) {
          void this.refreshManifest()
            .then(() => this.pumpLoop())
            .catch((err) => {
              if (this.destroyed) return;
              const msg = err instanceof Error ? err.message : '';
              if (msg === 'AUTH_401' || msg === 'AUTH_403' || msg === 'HTTP_404' || msg === 'HTTP_502') {
                this.onFatalError(msg);
              }
            });
        }
      }, 1200);

      this.pumpTimer = window.setInterval(() => {
        if (!this.destroyed) {
          this.nudgeIfAtGap();
          void this.pumpLoop();
        }
      }, 700);

      void this.pumpLoop();
    } catch (err) {
      if (this.destroyed) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'ABORTED') return;
      this.onFatalError(msg);
    }
  }

  private async refreshManifest(): Promise<void> {
    if (this.destroyed) return;
    const text = (await this.fetchWithRetries(
      this.playlistUrl,
      true,
      this.abortController.signal
    )) as string;
    if (this.destroyed) return;

    const parsed = parseHlsPlaylist(text);
    if (parsed.initUri) this.initUri = parsed.initUri;
    if (parsed.segments.length > this.segments.length) {
      this.segments = parsed.segments;
      this.lastNewSegmentAt = Date.now();
      this.onManifestLoaded?.(this.segments.length);
    }
    if (parsed.ended) {
      this.playlistEnded = true;
    }
  }

  private waitForUpdateEnd(sb: SourceBuffer): Promise<void> {
    if (!sb.updating) return Promise.resolve();
    return new Promise((resolve) => {
      sb.addEventListener('updateend', () => resolve(), { once: true });
    });
  }

  private async removeBufferedRange(start: number, end: number): Promise<void> {
    const sb = this.sourceBuffer;
    if (!sb || this.destroyed || end <= start + 0.1) return;
    await this.waitForUpdateEnd(sb);
    if (this.destroyed || this.mediaSource?.readyState !== 'open') return;
    try {
      sb.remove(start, end);
      await this.waitForUpdateEnd(sb);
    } catch {
      // ignore range remove race
    }
  }

  private async appendToSourceBuffer(data: ArrayBuffer): Promise<void> {
    const sb = this.sourceBuffer;
    if (!sb || this.destroyed || this.mediaSource?.readyState !== 'open') return;

    for (let attempt = 0; attempt < 3; attempt++) {
      await this.waitForUpdateEnd(sb);
      if (this.destroyed || this.mediaSource?.readyState !== 'open') return;
      try {
        sb.appendBuffer(data);
        await this.waitForUpdateEnd(sb);
        return;
      } catch (err) {
        const isQuota =
          err instanceof DOMException && err.name === 'QuotaExceededError';
        if (!isQuota || attempt === 2) {
          throw err;
        }
        // Self-heal QuotaExceededError (common on 22 GB movies / phones with 60 MB MSE limit)
        this.targetForwardSec = Math.max(12, this.targetForwardSec - 8);
        const ct = this.video.currentTime;
        if (ct > 3) {
          await this.removeBufferedRange(0, Math.max(0, ct - 2));
        }
        const totalEnd =
          this.video.buffered.length > 0
            ? this.video.buffered.end(this.video.buffered.length - 1)
            : ct;
        if (totalEnd > ct + 20) {
          await this.removeBufferedRange(ct + 16, totalEnd + 1);
        }
      }
    }
  }

  private getBufferedEndAround(time: number): number {
    const buffered = this.video.buffered;
    for (let i = 0; i < buffered.length; i++) {
      if (time >= buffered.start(i) - 0.5 && time <= buffered.end(i) + 0.5) {
        return buffered.end(i);
      }
    }
    return time;
  }

  private nudgeIfAtGap(): void {
    const v = this.video;
    if (this.destroyed || !v.buffered || v.buffered.length === 0) return;

    const ct = v.currentTime;
    const now = Date.now();
    if (Math.abs(ct - this.lastObservedTime) > 0.02) {
      this.lastObservedTime = ct;
      this.lastObservedMoveAt = now;
    }

    if (v.paused) return;

    // 1. Always snap past leading PTS offset (even 0.02s-0.04s on MKV B-frame remuxes)
    const start0 = v.buffered.start(0);
    if (ct < start0 - 0.005) {
      this.hasSnappedInitialOffset = true;
      v.currentTime = start0 + 0.02;
      this.lastObservedMoveAt = now;
      v.play().catch(() => {});
      return;
    }

    // 2. Nudge across inter-range micro/keyframe gaps (<= 6.0s)
    for (let i = 0; i < v.buffered.length - 1; i++) {
      const rangeEnd = v.buffered.end(i);
      const nextStart = v.buffered.start(i + 1);
      if (ct >= rangeEnd - 0.35 && ct < nextStart && nextStart - rangeEnd <= 6.0) {
        v.currentTime = nextStart + 0.02;
        this.lastObservedMoveAt = now;
        v.play().catch(() => {});
        return;
      }
    }

    // 3. Stuck-frame self-heal: if playback sits frozen with buffered video right ahead, nudge +0.06s
    if (v.readyState < 3 && now - this.lastObservedMoveAt > 2200) {
      for (let i = 0; i < v.buffered.length; i++) {
        const rStart = v.buffered.start(i);
        const rEnd = v.buffered.end(i);
        if (rEnd > ct + 0.15 && rStart <= ct + 6.0) {
          const jumpTo = Math.max(ct + 0.06, rStart + 0.02);
          if (jumpTo < rEnd - 0.05) {
            v.currentTime = jumpTo;
            this.lastObservedMoveAt = now;
            v.play().catch(() => {});
            return;
          }
        }
      }
    }
  }

  private async pumpLoop(): Promise<void> {
    if (this.loopRunning || this.destroyed || !this.sourceBuffer) return;
    this.loopRunning = true;

    try {
      while (!this.destroyed && this.sourceBuffer && this.mediaSource?.readyState === 'open') {
        // Handle pending in-window seek cleanly
        if (this.pendingSeekTarget !== null) {
          const target = this.pendingSeekTarget;
          this.pendingSeekTarget = null;
          const buffered = this.video.buffered;
          if (buffered.length > 0) {
            await this.removeBufferedRange(0, buffered.end(buffered.length - 1) + 1);
          }
          if (this.destroyed) return;
          const seg = this.segments[this.nextSegIdx];
          if (seg) {
            const ctrl = new AbortController();
            this.segFetchAbort = ctrl;
            const onGlobalAbort = () => ctrl.abort();
            this.abortController.signal.addEventListener('abort', onGlobalAbort, { once: true });
            try {
              const segData = (await this.fetchWithRetries(
                this.resolveUri(seg.uri),
                false,
                ctrl.signal
              )) as ArrayBuffer;
              if (this.destroyed) return;
              await this.appendToSourceBuffer(segData);
              this.nextSegIdx += 1;
              if (this.video.buffered.length > 0) {
                const start0 = this.video.buffered.start(0);
                const end0 = this.video.buffered.end(0);
                this.video.currentTime = Math.max(start0 + 0.01, Math.min(target, end0 - 0.1));
              }
            } finally {
              this.abortController.signal.removeEventListener('abort', onGlobalAbort);
              if (this.segFetchAbort === ctrl) this.segFetchAbort = null;
            }
          }
          continue;
        }

        // Trim old back-buffer behind playback (> 25s old) so Chrome MSE never hits memory quota
        const ct = this.video.currentTime;
        if (this.video.buffered.length > 0) {
          const firstStart = this.video.buffered.start(0);
          if (ct - firstStart > 28) {
            await this.removeBufferedRange(firstStart, Math.max(firstStart, ct - 15));
          }
        }

        // Check if forward buffer already has enough runway
        const bufferedAhead = this.getBufferedEndAround(ct) - ct;
        if (bufferedAhead >= this.targetForwardSec && this.hasSnappedInitialOffset) {
          break;
        }

        // If we caught up to the end of known playlist segments, check manifest or finish stream
        if (this.nextSegIdx >= this.segments.length) {
          if (this.playlistEnded) {
            if (this.mediaSource.readyState === 'open' && !this.sourceBuffer.updating) {
              try {
                this.mediaSource.endOfStream();
              } catch {
                // ignore
              }
            }
            break;
          }
          await this.refreshManifest().catch((err) => {
            if (this.destroyed) return;
            const msg = err instanceof Error ? err.message : '';
            if (msg === 'AUTH_401' || msg === 'AUTH_403' || msg === 'HTTP_404' || msg === 'HTTP_502') {
              this.onFatalError(msg);
            }
          });
          if (this.destroyed) return;
          if (this.nextSegIdx >= this.segments.length) {
            const currentAhead = this.getBufferedEndAround(this.video.currentTime) - this.video.currentTime;
            if (
              !this.playlistEnded &&
              (!this.video.paused || !this.hasSnappedInitialOffset) &&
              currentAhead < 6 &&
              Date.now() - this.lastNewSegmentAt > 35_000
            ) {
              this.onFatalError('MANIFEST_STALLED');
              return;
            }
            break;
          }
        }

        const seg = this.segments[this.nextSegIdx];
        if (!seg) break;

        const ctrl = new AbortController();
        this.segFetchAbort = ctrl;
        const onGlobalAbort = () => ctrl.abort();
        this.abortController.signal.addEventListener('abort', onGlobalAbort, { once: true });

        try {
          const segData = (await this.fetchWithRetries(
            this.resolveUri(seg.uri),
            false,
            ctrl.signal
          )) as ArrayBuffer;
          if (this.destroyed) return;
          if (this.pendingSeekTarget !== null) continue;

          await this.appendToSourceBuffer(segData);
          this.nextSegIdx += 1;

          // After first segment appends, snap even tiny MKV B-frame PTS offsets and start playback
          if (!this.hasSnappedInitialOffset && this.video.buffered.length > 0) {
            this.hasSnappedInitialOffset = true;
            const start0 = this.video.buffered.start(0);
            if (this.video.currentTime < start0 - 0.005) {
              this.video.currentTime = start0 + 0.02;
            }
            this.lastObservedMoveAt = Date.now();
            this.video.play().catch(() => {});
          }
        } catch (err) {
          if (this.destroyed) return;
          if (err instanceof Error && err.message === 'ABORTED') {
            if (this.pendingSeekTarget !== null) continue;
            break;
          }
          const isDecodeOrDom =
            err instanceof DOMException && err.name !== 'QuotaExceededError';
          this.onFatalError(
            isDecodeOrDom ? 'CODEC_UNSUPPORTED' : err instanceof Error ? err.message : 'SEGMENT_ERROR'
          );
          return;
        } finally {
          this.abortController.signal.removeEventListener('abort', onGlobalAbort);
          if (this.segFetchAbort === ctrl) this.segFetchAbort = null;
        }
      }
    } finally {
      this.loopRunning = false;
    }
  }
}
