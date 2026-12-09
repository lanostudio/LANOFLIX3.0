import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { Readable } from 'node:stream';
import type { Request, Response } from 'express';
import {
  buildCatalogFromFiles,
  isImageFile,
  isSubtitleFile,
  isVideoFile,
  parseMediaFile,
} from '../src/utils/filenameParser.ts';
import type {
  MediaFileItem,
  MediaProbeInfo,
  MovieCatalogItem,
  PcHdStatusResponse,
  SeriesCatalogItem,
  SubtitleItem,
} from '../src/types/media.ts';
import { srtToVtt } from './teledrive.ts';
import { isTmdbConfigured, lookupTmdbMetadata } from './tmdb.ts';

export interface PcHdConnectionConfig {
  origin: string;
  token: string;
  label?: string;
  fixedViaEnv: boolean;
}

export interface PcHdRemoteEntry {
  id: string;
  folderPath: string;
  fileName: string;
  size: number;
  mtimeMs: number;
}

export interface PcHdCatalogResult {
  movies: MovieCatalogItem[];
  series: SeriesCatalogItem[];
  folderName: string;
  totalFiles: number;
  totalBytes: number;
}

function isValidPcHdFileId(id: string): boolean {
  return /^[a-zA-Z0-9_-]{8,96}$/.test(id);
}

function isPrivateOrSpecialIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 192 && b === 0) return true; // 192.0.0.0/16 IETF/TEST-NET
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateOrSpecialIp(ip: string): boolean {
  const cleaned = ip.trim().toLowerCase();
  const family = net.isIP(cleaned);
  if (family === 4) {
    return isPrivateOrSpecialIpv4(cleaned);
  }
  if (family === 6) {
    if (cleaned === '::' || cleaned === '::1') return true;
    // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:169.254.169.254)
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(cleaned);
    if (mapped) return isPrivateOrSpecialIpv4(mapped[1]);
    // Unique local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
    if (/^(fc|fd|fe[89ab]|ff)/.test(cleaned)) return true;
    return false;
  }
  return true;
}

export async function parseAndValidatePcHdUrl(rawUrl: string): Promise<string> {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 512) {
    throw new Error('Informe um endereço HTTPS válido do servidor do seu HD.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Endereço inválido. Use o formato https://seu-tunel.trycloudflare.com');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(
      'Por segurança e compatibilidade com a TV, o endereço do servidor precisa começar com https:// (ex: túnel Cloudflare).'
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error('Não inclua usuário ou senha dentro da URL.');
  }

  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    throw new Error('Endereços locais/internos não são acessíveis pela nuvem. Use o link HTTPS do túnel.');
  }

  if (net.isIP(host)) {
    if (isPrivateOrSpecialIp(host)) {
      throw new Error('Endereços IP privados não são permitidos. Use o link público HTTPS do túnel.');
    }
  } else {
    let records: Array<{ address: string; family: number }>;
    try {
      records = await dns.lookup(host, { all: true });
    } catch {
      throw new Error('Não foi possível resolver o domínio informado. Verifique se o túnel está ativo no seu PC.');
    }
    if (!records.length || records.some((r) => isPrivateOrSpecialIp(r.address))) {
      throw new Error('O endereço informado aponta para uma rede privada bloqueada por segurança.');
    }
  }

  return parsed.origin;
}

export class PcHdBridgeService {
  private sessionConfig: PcHdConnectionConfig | null = null;
  private cachedFolderName: string | null = null;
  private cachedCatalog: PcHdCatalogResult | null = null;
  private fileMap = new Map<string, PcHdRemoteEntry>();
  private probeCache = new Map<string, MediaProbeInfo>();

  private getEnvConfig(): PcHdConnectionConfig | null {
    const rawUrl = (process.env.PC_HD_URL || '').trim();
    const token = (process.env.PC_HD_TOKEN || '').trim();
    const label = (process.env.PC_HD_LABEL || '').trim() || undefined;
    if (!rawUrl || !token) return null;
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== 'https:') return null;
      return {
        origin: parsed.origin,
        token,
        label,
        fixedViaEnv: true,
      };
    } catch {
      return null;
    }
  }

  public getActiveConfig(): PcHdConnectionConfig | null {
    return this.sessionConfig ?? this.getEnvConfig();
  }

  public async connect(rawUrl: string, rawToken: string, label?: string): Promise<PcHdStatusResponse> {
    const token = rawToken.trim();
    if (token.length < 16 || token.length > 256) {
      throw new Error('O token de acesso deve ter pelo menos 16 caracteres.');
    }

    const origin = await parseAndValidatePcHdUrl(rawUrl);
    const candidate: PcHdConnectionConfig = {
      origin,
      token,
      label: label?.trim() || undefined,
      fixedViaEnv: false,
    };

    const health = await this.fetchHealth(candidate);
    this.sessionConfig = candidate;
    this.cachedFolderName = candidate.label || health.folderName || 'HD do PC';
    this.cachedCatalog = null;
    this.fileMap.clear();
    this.probeCache.clear();

    return {
      configured: true,
      connected: true,
      fixedViaEnv: false,
      originHost: new URL(origin).host,
      folderName: this.cachedFolderName,
      indexedCount: health.fileCount,
      totalBytes: health.totalBytes,
    };
  }

  public disconnectSession(): void {
    this.sessionConfig = null;
    this.cachedCatalog = null;
    this.cachedFolderName = null;
    this.fileMap.clear();
    this.probeCache.clear();
  }

  public async getStatus(): Promise<PcHdStatusResponse> {
    const cfg = this.getActiveConfig();
    if (!cfg) {
      return {
        configured: false,
        connected: false,
        fixedViaEnv: false,
      };
    }

    try {
      // Re-validate URL/DNS even for env-configured origin
      const validatedOrigin = await parseAndValidatePcHdUrl(cfg.origin);
      const health = await this.fetchHealth({ ...cfg, origin: validatedOrigin });
      const folderName = cfg.label || health.folderName || this.cachedFolderName || 'HD do PC';
      this.cachedFolderName = folderName;
      return {
        configured: true,
        connected: true,
        fixedViaEnv: cfg.fixedViaEnv,
        originHost: new URL(validatedOrigin).host,
        folderName,
        indexedCount: this.cachedCatalog?.totalFiles ?? health.fileCount,
        totalBytes: this.cachedCatalog?.totalBytes ?? health.totalBytes,
      };
    } catch (err) {
      return {
        configured: true,
        connected: false,
        fixedViaEnv: cfg.fixedViaEnv,
        originHost: (() => {
          try {
            return new URL(cfg.origin).host;
          } catch {
            return undefined;
          }
        })(),
        folderName: cfg.label || this.cachedFolderName || 'HD do PC',
        error:
          err instanceof Error
            ? err.message
            : 'Servidor do HD offline. Verifique se o PC e o túnel estão ligados.',
      };
    }
  }

  private async fetchHealth(
    cfg: PcHdConnectionConfig
  ): Promise<{ folderName: string; fileCount: number; totalBytes: number }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(`${cfg.origin}/health`, {
        headers: { Authorization: `Bearer ${cfg.token}` },
        redirect: 'error',
        signal: controller.signal,
      });
      if (res.status === 401 || res.status === 403) {
        throw new Error('Token de acesso recusado pelo servidor do HD. Verifique se copiou corretamente.');
      }
      if (!res.ok) {
        throw new Error(`Servidor do HD respondeu com erro (${res.status}).`);
      }
      const data = (await res.json()) as {
        ok?: boolean;
        folderName?: string;
        fileCount?: number;
        totalBytes?: number;
      };
      if (!data.ok) {
        throw new Error('Resposta inválida do servidor do HD.');
      }
      return {
        folderName: typeof data.folderName === 'string' && data.folderName ? data.folderName : 'HD do PC',
        fileCount: Number(data.fileCount) || 0,
        totalBytes: Number(data.totalBytes) || 0,
      };
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new Error('Tempo esgotado ao conectar no servidor do seu PC. Verifique se ele está rodando.');
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  public async scanCatalog(
    forceRefresh: boolean,
    mintStreamToken: (id: string) => string
  ): Promise<PcHdCatalogResult & { streamTokens: Record<string, string> }> {
    const cfg = this.getActiveConfig();
    if (!cfg) {
      throw new Error('Servidor fixo do HD não configurado.');
    }

    const validatedOrigin = await parseAndValidatePcHdUrl(cfg.origin);

    if (!forceRefresh && this.cachedCatalog && this.fileMap.size > 0) {
      const streamTokens = this.mintAllTokens(this.cachedCatalog, mintStreamToken);
      return { ...this.cachedCatalog, streamTokens };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    let payload: {
      folderName?: string;
      files?: Array<{
        id?: string;
        folderPath?: string;
        fileName?: string;
        size?: number;
        mtimeMs?: number;
      }>;
    };

    try {
      const res = await fetch(
        `${validatedOrigin}/catalog${forceRefresh ? '?refresh=1' : ''}`,
        {
          headers: { Authorization: `Bearer ${cfg.token}` },
          redirect: 'error',
          signal: controller.signal,
        }
      );
      if (res.status === 401 || res.status === 403) {
        throw new Error('Token de acesso recusado pelo servidor do HD.');
      }
      if (!res.ok) {
        throw new Error(`Falha ao ler o catálogo do HD (${res.status}).`);
      }
      payload = (await res.json()) as typeof payload;
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new Error('Tempo esgotado ao ler a lista de arquivos do seu HD.');
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }

    const rawFiles = Array.isArray(payload.files) ? payload.files : [];
    const nextFileMap = new Map<string, PcHdRemoteEntry>();
    const folderPosters = new Map<string, string>();
    const folderSubtitles = new Map<string, SubtitleItem[]>();
    const videoEntries: PcHdRemoteEntry[] = [];

    for (const raw of rawFiles) {
      if (
        typeof raw?.id !== 'string' ||
        !isValidPcHdFileId(raw.id) ||
        typeof raw.fileName !== 'string' ||
        typeof raw.folderPath !== 'string'
      ) {
        continue;
      }
      const entry: PcHdRemoteEntry = {
        id: raw.id,
        folderPath: raw.folderPath.startsWith('/') ? raw.folderPath : `/${raw.folderPath}`,
        fileName: raw.fileName,
        size: Number(raw.size) || 0,
        mtimeMs: Number(raw.mtimeMs) || 0,
      };
      nextFileMap.set(entry.id, entry);

      if (isVideoFile(entry.fileName)) {
        videoEntries.push(entry);
      } else if (isImageFile(entry.fileName)) {
        if (!folderPosters.has(entry.folderPath) || /poster|capa|cover|folder/i.test(entry.fileName)) {
          const st = mintStreamToken(entry.id);
          folderPosters.set(
            entry.folderPath,
            `/api/pchd/aux/${encodeURIComponent(entry.id)}?st=${encodeURIComponent(st)}`
          );
        }
      } else if (isSubtitleFile(entry.fileName)) {
        const list = folderSubtitles.get(entry.folderPath) ?? [];
        list.push({
          id: entry.id,
          label: entry.fileName.replace(/\.[^.]+$/, ''),
          language: /pt|por|br/i.test(entry.fileName)
            ? 'pt-BR'
            : /en|eng/i.test(entry.fileName)
              ? 'en'
              : 'und',
          fileName: entry.fileName,
          source: 'pchd',
        });
        folderSubtitles.set(entry.folderPath, list);
      }
    }

    let totalBytes = 0;
    const parsedFiles: MediaFileItem[] = videoEntries.map((entry) => {
      totalBytes += entry.size;
      const parentFolder = entry.folderPath.split('/').slice(0, -1).join('/') || '/';
      const posterUrl =
        folderPosters.get(entry.folderPath) || folderPosters.get(parentFolder) || null;
      const subtitles = folderSubtitles.get(entry.folderPath) ?? [];

      return parseMediaFile({
        id: entry.id,
        source: 'pchd',
        folderPath: entry.folderPath,
        fileName: entry.fileName,
        totalSize: entry.size,
        partsCount: 1,
        folderPosterUrl: posterUrl,
        subtitles,
      });
    });

    const { movies, series } = buildCatalogFromFiles(parsedFiles);

    // Enrich with TMDB metadata on the server
    if (isTmdbConfigured()) {
      const enrichTasks: Array<() => Promise<void>> = [
        ...movies.map((m) => async () => {
          const meta = await lookupTmdbMetadata('movie', m.title, m.year);
          if (!meta) return;
          m.title = meta.title || m.title;
          m.posterUrl = meta.posterUrl || m.posterUrl;
          m.backdropUrl = meta.backdropUrl || m.backdropUrl;
          m.overview = meta.overview || m.overview;
          m.rating = meta.rating;
          m.genres = meta.genres;
          if (meta.releaseYear && !m.year) m.year = meta.releaseYear;
        }),
        ...series.map((s) => async () => {
          const meta = await lookupTmdbMetadata('series', s.title, s.year);
          if (!meta) return;
          s.title = meta.title || s.title;
          s.posterUrl = meta.posterUrl || s.posterUrl;
          s.backdropUrl = meta.backdropUrl || s.backdropUrl;
          s.overview = meta.overview || s.overview;
          s.rating = meta.rating;
          s.genres = meta.genres;
          if (meta.releaseYear && !s.year) s.year = meta.releaseYear;
        }),
      ];

      let cursor = 0;
      const concurrency = 6;
      await Promise.all(
        Array.from({ length: Math.min(concurrency, enrichTasks.length) }, async () => {
          while (cursor < enrichTasks.length) {
            const idx = cursor++;
            try {
              await enrichTasks[idx]();
            } catch {
              // ignore individual TMDB failure
            }
          }
        })
      );
    }

    const folderName =
      cfg.label ||
      (typeof payload.folderName === 'string' && payload.folderName) ||
      'HD do PC';

    this.fileMap = nextFileMap;
    this.probeCache.clear();
    this.cachedFolderName = folderName;
    this.cachedCatalog = {
      movies,
      series,
      folderName,
      totalFiles: parsedFiles.length,
      totalBytes,
    };

    const streamTokens = this.mintAllTokens(this.cachedCatalog, mintStreamToken);
    return { ...this.cachedCatalog, streamTokens };
  }

  private mintAllTokens(
    catalog: PcHdCatalogResult,
    mint: (id: string) => string
  ): Record<string, string> {
    const tokens: Record<string, string> = {};
    for (const m of catalog.movies) {
      tokens[m.file.id] = mint(m.file.id);
      for (const sub of m.file.subtitles) {
        tokens[sub.id] = mint(sub.id);
      }
    }
    for (const s of catalog.series) {
      for (const season of s.seasons) {
        for (const ep of season.episodes) {
          tokens[ep.file.id] = mint(ep.file.id);
          for (const sub of ep.file.subtitles) {
            tokens[sub.id] = mint(sub.id);
          }
        }
      }
    }
    return tokens;
  }

  public getFile(id: string): PcHdRemoteEntry | undefined {
    if (!isValidPcHdFileId(id)) return undefined;
    return this.fileMap.get(id);
  }

  public getCachedProbe(id: string): MediaProbeInfo | undefined {
    return this.probeCache.get(id);
  }

  public setCachedProbe(id: string, info: MediaProbeInfo): void {
    this.probeCache.set(id, info);
  }

  public async proxyFileStream(req: Request, res: Response, fileId: string): Promise<void> {
    const cfg = this.getActiveConfig();
    const entry = this.getFile(fileId);
    if (!cfg || !entry) {
      res.status(404).end();
      return;
    }

    let validatedOrigin: string;
    try {
      validatedOrigin = await parseAndValidatePcHdUrl(cfg.origin);
    } catch {
      res.status(403).end();
      return;
    }

    const controller = new AbortController();
    req.on('close', () => controller.abort());

    const headers: Record<string, string> = {
      Authorization: `Bearer ${cfg.token}`,
    };
    if (req.headers.range) {
      headers.Range = req.headers.range;
    }

    try {
      const upstream = await fetch(`${validatedOrigin}/file/${encodeURIComponent(fileId)}`, {
        headers,
        redirect: 'error',
        signal: controller.signal,
      });

      if (!upstream.ok && upstream.status !== 206) {
        res.status(upstream.status).end();
        return;
      }

      res.status(upstream.status);
      const ext = entry.fileName.toLowerCase();
      const contentType = ext.endsWith('.mp4')
        ? 'video/mp4'
        : ext.endsWith('.webm')
          ? 'video/webm'
          : ext.endsWith('.mkv')
            ? 'video/x-matroska'
            : upstream.headers.get('content-type') || 'application/octet-stream';

      res.setHeader('Content-Type', contentType);
      res.setHeader('Accept-Ranges', 'bytes');
      const contentLength = upstream.headers.get('content-length');
      if (contentLength) res.setHeader('Content-Length', contentLength);
      const contentRange = upstream.headers.get('content-range');
      if (contentRange) res.setHeader('Content-Range', contentRange);

      if (!upstream.body) {
        res.end();
        return;
      }

      const expectedLength = contentLength ? Number(contentLength) : 0;
      let bytesSent = 0;
      const nodeStream = Readable.fromWeb(
        upstream.body as unknown as import('node:stream/web').ReadableStream
      );
      req.on('close', () => nodeStream.destroy());
      nodeStream.on('data', (chunk: Buffer) => {
        bytesSent += chunk.length;
      });
      nodeStream.on('error', (err) => {
        if (!res.destroyed && (!expectedLength || bytesSent < expectedLength)) {
          res.destroy(err instanceof Error ? err : new Error('pchd stream interrupted'));
        } else if (!res.writableEnded) {
          res.end();
        }
      });
      nodeStream.pipe(res);
    } catch {
      if (!res.headersSent) res.status(502).end();
      else if (!res.writableEnded) res.end();
    }
  }

  public async proxyAuxFile(res: Response, fileId: string): Promise<void> {
    const cfg = this.getActiveConfig();
    const entry = this.getFile(fileId);
    if (!cfg || !entry) {
      res.status(404).end();
      return;
    }

    // Cap auxiliary files (posters / subtitles) at 15MB
    if (entry.size > 15 * 1024 * 1024) {
      res.status(413).end();
      return;
    }

    let validatedOrigin: string;
    try {
      validatedOrigin = await parseAndValidatePcHdUrl(cfg.origin);
    } catch {
      res.status(403).end();
      return;
    }

    try {
      const upstream = await fetch(`${validatedOrigin}/file/${encodeURIComponent(fileId)}`, {
        headers: { Authorization: `Bearer ${cfg.token}` },
        redirect: 'error',
      });
      if (!upstream.ok) {
        res.status(upstream.status).end();
        return;
      }
      const buf = Buffer.from(await upstream.arrayBuffer());
      const lower = entry.fileName.toLowerCase();
      if (lower.endsWith('.srt')) {
        res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
        res.send(srtToVtt(buf.toString('utf-8')));
        return;
      }
      if (lower.endsWith('.vtt')) {
        res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
        res.send(buf);
        return;
      }
      const imgType = lower.endsWith('.png')
        ? 'image/png'
        : lower.endsWith('.webp')
          ? 'image/webp'
          : 'image/jpeg';
      res.setHeader('Content-Type', imgType);
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.send(buf);
    } catch {
      res.status(502).end();
    }
  }
}

export function generateRecommendedToken(): string {
  return crypto.randomBytes(24).toString('hex');
}

export function getPcHdServerScriptTemplate(): string {
  return `#!/usr/bin/env node
/**
 * LANOFLIX — Servidor Local Fixo de HD do PC
 * Zero dependencias (usa apenas Node.js nativo).
 * Somente leitura (nunca altera nem apaga arquivos do seu HD).
 *
 * Como usar:
 *   1) Execute "iniciar-lanoflix-hd.bat" (Windows) ou:
 *      HD_DIR="D:\\Filmes" node lanoflix-hd-server.mjs
 *   2) Na primeira vez, a pasta e o token ficam salvos em lanoflix-hd-config.json
 *      na mesma pasta deste arquivo, para abrir sempre fixo automaticamente.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONFIG_PATH = path.join(__dirname, 'lanoflix-hd-config.json');
const PORT = Number(process.env.PORT) || 4747;
const HOST = '127.0.0.1';

const MEDIA_EXT_RE = /\\.(mp4|mkv|webm|mov|m4v|avi|ts|m2ts|srt|vtt|jpg|jpeg|png|webp)$/i;
const IGNORE_DIR_RE = /^(\\.|\\$RECYCLE|System Volume|LIXEIRA|TRASH|node_modules)/i;

function askQuestion(promptText) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(promptText, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function loadOrCreateConfig() {
  let saved = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      saved = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
    } catch {
      saved = {};
    }
  }

  let hdDir = (process.env.HD_DIR || saved.hdDir || '').trim().replace(/^["']|["']$/g, '');
  if (!hdDir) {
    console.log('');
    console.log('=== Configuracao inicial do LANOFLIX HD ===');
    hdDir = (await askQuestion('Cole o caminho completo da pasta fixa do seu HD (ex: D:\\\\Filmes): '))
      .replace(/^["']|["']$/g, '');
  }

  const resolvedDir = path.resolve(hdDir);
  if (!hdDir || !fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
    console.error('ERRO: A pasta informada nao existe ou nao e acessivel:', resolvedDir);
    process.exit(1);
  }

  let token = (process.env.HD_TOKEN || saved.token || '').trim();
  if (token.length < 16) {
    token = crypto.randomBytes(24).toString('hex');
  }

  const realBaseDir = fs.realpathSync(resolvedDir);
  const nextConfig = { hdDir: resolvedDir, token };
  if (saved.hdDir !== nextConfig.hdDir || saved.token !== nextConfig.token) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(nextConfig, null, 2), { mode: 0o600 });
  }

  return { baseDir: resolvedDir, realBaseDir, token };
}

function constantTimeTokenMatch(provided, expected) {
  const a = Buffer.from(provided || '', 'utf-8');
  const b = Buffer.from(expected || '', 'utf-8');
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

function makeFileId(relPath) {
  return 'pc_' + crypto.createHash('sha256').update(relPath).digest('hex').slice(0, 24);
}

function isConfinedPath(targetPath, baseDir) {
  const normalized = path.resolve(targetPath);
  const resolvedBase = path.resolve(baseDir);
  const prefix = resolvedBase.endsWith(path.sep) ? resolvedBase : resolvedBase + path.sep;
  return normalized === resolvedBase || normalized.startsWith(prefix);
}

function scanDirectory(baseDir, realBaseDir) {
  const fileMap = new Map();
  const list = [];
  let totalBytes = 0;
  let videoCount = 0;

  function walk(dir, relFolder, depth) {
    if (depth > 9) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (IGNORE_DIR_RE.test(entry.name)) continue;
        walk(path.join(dir, entry.name), relFolder + '/' + entry.name, depth + 1);
      } else if (entry.isFile()) {
        if (!MEDIA_EXT_RE.test(entry.name)) continue;
        const absPath = path.resolve(dir, entry.name);
        if (!isConfinedPath(absPath, baseDir)) continue;
        let realPath;
        let stat;
        try {
          realPath = fs.realpathSync(absPath);
          if (!isConfinedPath(realPath, realBaseDir)) continue;
          stat = fs.statSync(realPath);
        } catch {
          continue;
        }

        const relPath = path.relative(baseDir, absPath).replace(/\\\\/g, '/');
        const id = makeFileId(relPath);
        const item = {
          id,
          absPath: realPath,
          folderPath: relFolder || '/',
          fileName: entry.name,
          size: stat.size,
          mtimeMs: Math.floor(stat.mtimeMs),
        };
        fileMap.set(id, item);
        list.push({
          id: item.id,
          folderPath: item.folderPath,
          fileName: item.fileName,
          size: item.size,
          mtimeMs: item.mtimeMs,
        });
        if (/\\.(mp4|mkv|webm|mov|m4v|avi|ts|m2ts)$/i.test(entry.name)) {
          videoCount += 1;
          totalBytes += stat.size;
        }
      }
    }
  }

  walk(baseDir, '/' + path.basename(baseDir), 0);
  return { fileMap, list, videoCount, totalBytes, scannedAt: Date.now() };
}

function guessMimeType(fileName) {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.mp4') || lower.endsWith('.m4v')) return 'video/mp4';
  if (lower.endsWith('.mkv')) return 'video/x-matroska';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mov')) return 'video/quicktime';
  if (lower.endsWith('.srt') || lower.endsWith('.vtt')) return 'text/plain; charset=utf-8';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return 'application/octet-stream';
}

async function main() {
  const { baseDir, realBaseDir, token } = await loadOrCreateConfig();
  const folderName = path.basename(baseDir) || 'HD do PC';
  let cache = scanDirectory(baseDir, realBaseDir);

  function ensureFreshCache(force) {
    if (force || Date.now() - cache.scannedAt > 60_000) {
      cache = scanDirectory(baseDir, realBaseDir);
    }
    return cache;
  }

  const server = http.createServer((req, res) => {
    const authHeader = req.headers.authorization || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!constantTimeTokenMatch(bearer, token)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method Not Allowed' }));
      return;
    }

    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');

    if (reqUrl.pathname === '/health') {
      const current = ensureFreshCache(false);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          folderName,
          fileCount: current.videoCount,
          totalBytes: current.totalBytes,
        })
      );
      return;
    }

    if (reqUrl.pathname === '/catalog') {
      const force = reqUrl.searchParams.get('refresh') === '1';
      const current = ensureFreshCache(force);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          folderName,
          files: current.list,
        })
      );
      return;
    }

    if (reqUrl.pathname.startsWith('/file/')) {
      let fileId;
      try {
        fileId = decodeURIComponent(reqUrl.pathname.slice('/file/'.length));
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      const entry = cache.fileMap.get(fileId);
      if (!entry || !isConfinedPath(entry.absPath, realBaseDir)) {
        res.writeHead(404);
        res.end();
        return;
      }

      let stat;
      try {
        stat = fs.statSync(entry.absPath);
      } catch {
        res.writeHead(404);
        res.end();
        return;
      }

      const totalSize = stat.size;
      const mime = guessMimeType(entry.fileName);
      const rangeHeader = req.headers.range;

      if (rangeHeader) {
        const match = /^bytes=(\\d*)-(\\d*)$/.exec(rangeHeader.trim());
        if (!match) {
          res.writeHead(416, { 'Content-Range': 'bytes */' + totalSize });
          res.end();
          return;
        }
        let start = 0;
        let end = totalSize - 1;
        if (!match[1] && match[2]) {
          start = Math.max(0, totalSize - parseInt(match[2], 10));
        } else {
          if (match[1]) start = parseInt(match[1], 10);
          if (match[2]) end = Math.min(totalSize - 1, parseInt(match[2], 10));
        }
        if (start >= totalSize || start > end) {
          res.writeHead(416, { 'Content-Range': 'bytes */' + totalSize });
          res.end();
          return;
        }

        res.writeHead(206, {
          'Content-Type': mime,
          'Accept-Ranges': 'bytes',
          'Content-Length': String(end - start + 1),
          'Content-Range': 'bytes ' + start + '-' + end + '/' + totalSize,
        });
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        const stream = fs.createReadStream(entry.absPath, { start, end });
        req.on('close', () => stream.destroy());
        stream.on('error', () => {
          if (!res.writableEnded) res.end();
        });
        stream.pipe(res);
        return;
      }

      res.writeHead(200, {
        'Content-Type': mime,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(totalSize),
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(entry.absPath);
      req.on('close', () => stream.destroy());
      stream.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      stream.pipe(res);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  server.listen(PORT, HOST, () => {
    console.log('');
    console.log('==============================================================');
    console.log('  LANOFLIX — Servidor Fixo de HD do PC ativo!');
    console.log('==============================================================');
    console.log('  Pasta fixa : ' + baseDir);
    console.log('  Videos     : ' + cache.videoCount + ' arquivos encontrados');
    console.log('  Porta local: http://' + HOST + ':' + PORT);
    console.log('');
    console.log('  SEU TOKEN DE ACESSO (copie para o LANOFLIX):');
    console.log('  ' + token);
    console.log('==============================================================');
    console.log('');
  });
}

main().catch((err) => {
  console.error('Erro ao iniciar LANOFLIX HD Server:', err);
  process.exit(1);
});
`;
}

export function getWindowsLauncherBatTemplate(): string {
  const lines = [
    '@echo off',
    'chcp 65001 >nul',
    'title LANOFLIX - Servidor Fixo de HD do PC',
    'cd /d "%~dp0"',
    '',
    'echo.',
    'echo ==============================================================',
    'echo   LANOFLIX - Iniciando servidor fixo do seu HD',
    'echo ==============================================================',
    'echo.',
    '',
    'set "NODE_BIN=node"',
    'where node >nul 2>&1',
    'if not errorlevel 1 goto :node_ok',
    'if exist "C:\\Program Files\\nodejs\\node.exe" set "NODE_BIN=C:\\Program Files\\nodejs\\node.exe"',
    'if exist "C:\\Program Files\\nodejs\\node.exe" goto :node_ok',
    'if exist "%LOCALAPPDATA%\\Programs\\nodejs\\node.exe" set "NODE_BIN=%LOCALAPPDATA%\\Programs\\nodejs\\node.exe"',
    'if exist "%LOCALAPPDATA%\\Programs\\nodejs\\node.exe" goto :node_ok',
    'echo [ERRO] Node.js nao encontrado neste computador.',
    'echo Instale gratuitamente a versao LTS em: https://nodejs.org',
    'pause',
    'exit /b 1',
    '',
    ':node_ok',
    'if exist "%~dp0lanoflix-hd-server.mjs" goto :script_ok',
    'echo [ERRO] Coloque o arquivo lanoflix-hd-server.mjs na mesma pasta deste .bat',
    'pause',
    'exit /b 1',
    '',
    ':script_ok',
    'echo Iniciando servidor do HD em uma segunda janela...',
    'start "LANOFLIX HD Local" cmd /k ""%NODE_BIN%" "%~dp0lanoflix-hd-server.mjs""',
    '',
    'timeout /t 2 /nobreak >nul',
    '',
    'set "CF_BIN=cloudflared"',
    'where cloudflared >nul 2>&1',
    'if not errorlevel 1 goto :cf_ok',
    'if exist "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe" set "CF_BIN=C:\\Program Files (x86)\\cloudflared\\cloudflared.exe"',
    'if exist "C:\\Program Files (x86)\\cloudflared\\cloudflared.exe" goto :cf_ok',
    'if exist "C:\\Program Files\\cloudflared\\cloudflared.exe" set "CF_BIN=C:\\Program Files\\cloudflared\\cloudflared.exe"',
    'if exist "C:\\Program Files\\cloudflared\\cloudflared.exe" goto :cf_ok',
    'if exist "%LOCALAPPDATA%\\Microsoft\\WinGet\\Links\\cloudflared.exe" set "CF_BIN=%LOCALAPPDATA%\\Microsoft\\WinGet\\Links\\cloudflared.exe"',
    'if exist "%LOCALAPPDATA%\\Microsoft\\WinGet\\Links\\cloudflared.exe" goto :cf_ok',
    'echo.',
    'echo [AVISO] cloudflared nao encontrado para gerar o link HTTPS da Smart TV.',
    'echo Abra o Prompt de Comando e digite:',
    'echo   winget install --id Cloudflare.cloudflared',
    'echo Depois execute este arquivo novamente.',
    'pause',
    'exit /b 0',
    '',
    ':cf_ok',
    'echo.',
    'echo Iniciando tunel HTTPS seguro para sua Smart TV...',
    'echo 1. Na outra janela, digite o caminho do HD (ex: E:\\) e copie o TOKEN.',
    'echo 2. Nesta janela, copie o link https://....trycloudflare.com que vai aparecer abaixo.',
    'echo 3. Cole o link e o token no LANOFLIX!',
    'echo.',
    '"%CF_BIN%" tunnel --url http://127.0.0.1:4747',
    'pause',
  ];
  return lines.join('\r\n') + '\r\n';
}
