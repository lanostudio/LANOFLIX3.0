import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const RUNTIME_BIN_DIR = '/tmp/lanoflix-bin';
const RUNTIME_FFMPEG_PATH = path.join(RUNTIME_BIN_DIR, 'ffmpeg');
const RUNTIME_FFPROBE_PATH = path.join(RUNTIME_BIN_DIR, 'ffprobe');

const BINARY_SOURCES = {
  ffmpeg: {
    url: 'https://registry.npmjs.org/@ffmpeg-installer/linux-x64/-/linux-x64-4.1.0.tgz',
    tarEntrySuffix: '/ffmpeg',
    sha512Base64:
      'Y5BWhGLU/WpQjOArNIgXD3z5mxxdV8c41C+U15nsE5yF8tVcdCGet5zPs5Zy3Ta6bU7haGpIzryutqCGQA/W8A==',
    destPath: RUNTIME_FFMPEG_PATH,
  },
  ffprobe: {
    url: 'https://registry.npmjs.org/@ffprobe-installer/linux-x64/-/linux-x64-5.2.0.tgz',
    tarEntrySuffix: '/ffprobe',
    sha512Base64:
      'D3UeqTLYPNs7pBWPLUYGehPdRVqU8eACox4OZy3pZUZatxye2YKlvBwEfaLdL1v2Z4FOAlLUhms0kY8m8kqSRA==',
    destPath: RUNTIME_FFPROBE_PATH,
  },
} as const;

let bootstrapPromise: Promise<boolean> | null = null;

const EXE_SUFFIX = process.platform === 'win32' ? '.exe' : '';
const resolvedBinCache: Record<string, string | null> = {};

/**
 * Procura um executável (ffmpeg/ffprobe) em: variável FFMPEG_PATH / FFPROBE_PATH,
 * locais comuns (Linux, Homebrew/macOS), PATH do sistema e, por fim, o binário
 * baixado em runtime. Antes só existia /usr/bin, então em Windows, macOS, Docker
 * com ffmpeg em /usr/local/bin etc. o conversor era tratado como "indisponível"
 * e MKV/HEVC/áudio 5.1 não tocavam.
 */
function resolveBinary(name: 'ffmpeg' | 'ffprobe', runtimePath: string): string | null {
  const cached = resolvedBinCache[name];
  if (cached && fs.existsSync(cached)) return cached;

  const candidates: string[] = [];
  const envOverride = process.env[name === 'ffmpeg' ? 'FFMPEG_PATH' : 'FFPROBE_PATH'];
  if (envOverride) candidates.push(envOverride);
  candidates.push(
    `/usr/bin/${name}`,
    `/usr/local/bin/${name}`,
    `/opt/homebrew/bin/${name}`,
    `/snap/bin/${name}`
  );
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, `${name}${EXE_SUFFIX}`));
  }
  candidates.push(runtimePath);

  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c) && fs.statSync(c).isFile()) {
        resolvedBinCache[name] = c;
        return c;
      }
    } catch {
      // ignora e tenta o próximo candidato
    }
  }
  return null;
}

export function getFfmpegBin(): string {
  return resolveBinary('ffmpeg', RUNTIME_FFMPEG_PATH) || '/usr/bin/ffmpeg';
}

export function getFfprobeBin(): string {
  return resolveBinary('ffprobe', RUNTIME_FFPROBE_PATH) || '/usr/bin/ffprobe';
}

export function hasFfmpegAvailable(): boolean {
  return Boolean(
    resolveBinary('ffmpeg', RUNTIME_FFMPEG_PATH) && resolveBinary('ffprobe', RUNTIME_FFPROBE_PATH)
  );
}

function extractFileFromTar(tarBuf: Buffer, entrySuffix: string): Buffer | null {
  let offset = 0;
  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    // End-of-archive zero block
    if (header.every((b) => b === 0)) break;

    const rawName = header.subarray(0, 100).toString('utf-8').replace(/\0.*$/, '');
    const rawPrefix = header.subarray(345, 500).toString('utf-8').replace(/\0.*$/, '');
    const fullName = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;

    const rawSize = header.subarray(124, 136).toString('utf-8').replace(/\0.*$/, '').trim();
    const fileSize = parseInt(rawSize, 8) || 0;
    const typeFlag = header[156];

    const dataStart = offset + 512;
    const dataEnd = dataStart + fileSize;

    if ((typeFlag === 0 || typeFlag === 48) && fullName.endsWith(entrySuffix) && fileSize > 0) {
      return tarBuf.subarray(dataStart, dataEnd);
    }

    const paddedSize = Math.ceil(fileSize / 512) * 512;
    offset = dataStart + paddedSize;
  }
  return null;
}

async function downloadAndInstallBinary(
  spec: (typeof BINARY_SOURCES)['ffmpeg'] | (typeof BINARY_SOURCES)['ffprobe']
): Promise<boolean> {
  if (fs.existsSync(spec.destPath)) return true;

  fs.mkdirSync(RUNTIME_BIN_DIR, { recursive: true });
  const res = await fetch(spec.url);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${spec.url}`);
  }
  const tgzBuf = Buffer.from(await res.arrayBuffer());

  // Verify npm package SHA-512 integrity before decompressing/writing
  const digest = crypto.createHash('sha512').update(tgzBuf).digest('base64');
  if (digest !== spec.sha512Base64) {
    throw new Error(`Checksum mismatch for ${spec.url}`);
  }

  const tarBuf = zlib.gunzipSync(tgzBuf);
  const binBuf = extractFileFromTar(tarBuf, spec.tarEntrySuffix);
  if (!binBuf || binBuf.length < 1024) {
    throw new Error(`Binary entry ${spec.tarEntrySuffix} not found in archive`);
  }

  const tmpPath = `${spec.destPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, binBuf, { mode: 0o755 });
  fs.chmodSync(tmpPath, 0o755);
  fs.renameSync(tmpPath, spec.destPath);
  return true;
}

/**
 * Ensures ffmpeg and ffprobe are present on disk.
 * - In local/dev containers with system packages, returns immediately.
 * - In slim Cloud Run production containers without /usr/bin/ffmpeg, downloads
 *   verified Linux x64 binaries into /tmp/lanoflix-bin at runtime so the
 *   production build stays well below the 250 MB deployment limit.
 */
export async function ensureFfmpegReady(): Promise<boolean> {
  if (hasFfmpegAvailable()) return true;
  if (process.platform !== 'linux' || process.arch !== 'x64') {
    return false;
  }
  if (bootstrapPromise) return bootstrapPromise;

  bootstrapPromise = (async () => {
    try {
      await Promise.all([
        resolveBinary('ffmpeg', RUNTIME_FFMPEG_PATH)
          ? Promise.resolve(true)
          : downloadAndInstallBinary(BINARY_SOURCES.ffmpeg),
        resolveBinary('ffprobe', RUNTIME_FFPROBE_PATH)
          ? Promise.resolve(true)
          : downloadAndInstallBinary(BINARY_SOURCES.ffprobe),
      ]);
      return hasFfmpegAvailable();
    } catch (err) {
      console.error(
        '[ffmpeg-runtime] Failed to bootstrap runtime binaries:',
        err instanceof Error ? err.message : err
      );
      bootstrapPromise = null;
      return hasFfmpegAvailable();
    }
  })();

  return bootstrapPromise;
}
