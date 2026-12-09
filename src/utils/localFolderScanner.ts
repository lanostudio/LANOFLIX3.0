import type {
  MediaFileItem,
  MovieCatalogItem,
  SeriesCatalogItem,
  SubtitleItem,
  TmdbMetadata,
} from '../types/media.ts';
import {
  buildCatalogFromFiles,
  isImageFile,
  isSubtitleFile,
  isVideoFile,
  parseMediaFile,
} from './filenameParser.ts';
import { getOwnerAuthHeaders } from './googleDrive.ts';

// Minimal TypeScript definitions for the Browser File System Access API
export interface LocalDirectoryHandle {
  kind: 'directory';
  name: string;
  values(): AsyncIterable<LocalDirectoryHandle | LocalFileHandle>;
  queryPermission?: (descriptor?: { mode?: 'read' | 'readwrite' }) => Promise<'granted' | 'denied' | 'prompt'>;
  requestPermission?: (descriptor?: { mode?: 'read' | 'readwrite' }) => Promise<'granted' | 'denied' | 'prompt'>;
}

interface LocalFileHandle {
  kind: 'file';
  name: string;
  getFile(): Promise<File>;
}

const IDB_NAME = 'lanoflix_local_handles';
const IDB_STORE = 'handles';
const IDB_KEY = 'primary_directory';

function openHandleDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function supportsDirectoryPicker(): boolean {
  return typeof window !== 'undefined' && typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function';
}

export async function saveLocalDirectoryHandle(handle: LocalDirectoryHandle): Promise<void> {
  try {
    const db = await openHandleDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(handle, IDB_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // IndexedDB unavailable in private/restricted context; ignore gracefully
  }
}

export async function loadSavedLocalDirectoryHandle(): Promise<LocalDirectoryHandle | null> {
  try {
    const db = await openHandleDb();
    const handle = await new Promise<LocalDirectoryHandle | null>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(IDB_KEY);
      req.onsuccess = () => resolve((req.result as LocalDirectoryHandle) || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return handle;
  } catch {
    return null;
  }
}

export async function clearSavedLocalDirectoryHandle(): Promise<void> {
  try {
    const db = await openHandleDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(IDB_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // ignore
  }
}

export async function pickLocalDirectoryHandle(): Promise<LocalDirectoryHandle> {
  const picker = (
    window as unknown as {
      showDirectoryPicker?: (opts?: { id?: string; mode?: 'read' }) => Promise<LocalDirectoryHandle>;
    }
  ).showDirectoryPicker;
  if (!picker) {
    throw new Error('NO_DIRECTORY_PICKER');
  }
  const handle = await picker({ id: 'lanoflix-hd', mode: 'read' });
  await saveLocalDirectoryHandle(handle);
  return handle;
}

export async function ensureDirectoryReadPermission(
  handle: LocalDirectoryHandle,
  interactive: boolean
): Promise<boolean> {
  try {
    if (handle.queryPermission) {
      const current = await handle.queryPermission({ mode: 'read' });
      if (current === 'granted') return true;
    }
    if (interactive && handle.requestPermission) {
      const req = await handle.requestPermission({ mode: 'read' });
      return req === 'granted';
    }
    return false;
  } catch {
    return false;
  }
}

function srtTextToVttUrl(srtText: string): string {
  const vtt =
    'WEBVTT\n\n' +
    srtText
      .replace(/^\uFEFF/, '')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  const blob = new Blob([vtt], { type: 'text/vtt;charset=utf-8' });
  return URL.createObjectURL(blob);
}

interface ScannedLocalEntry {
  folderPath: string;
  fileName: string;
  file: File;
}

async function buildAndEnrichLocalCatalog(entries: ScannedLocalEntry[]): Promise<{
  movies: MovieCatalogItem[];
  series: SeriesCatalogItem[];
  totalFiles: number;
  totalBytes: number;
}> {
  const folderPosters = new Map<string, string>();
  const folderSubtitles = new Map<string, SubtitleItem[]>();
  const videoEntries: Array<{ folderPath: string; file: File }> = [];

  for (const { folderPath, fileName, file } of entries) {
    if (isVideoFile(fileName)) {
      videoEntries.push({ folderPath, file });
    } else if (isImageFile(fileName)) {
      if (!folderPosters.has(folderPath) || /poster|capa|cover|folder/i.test(fileName)) {
        folderPosters.set(folderPath, URL.createObjectURL(file));
      }
    } else if (isSubtitleFile(fileName)) {
      const list = folderSubtitles.get(folderPath) ?? [];
      let objectUrl: string;
      if (fileName.toLowerCase().endsWith('.srt')) {
        const text = await file.text();
        objectUrl = srtTextToVttUrl(text);
      } else {
        objectUrl = URL.createObjectURL(file);
      }
      list.push({
        id: `local_sub_${list.length}_${fileName}`,
        label: fileName.replace(/\.[^.]+$/, ''),
        language: /pt|por|br/i.test(fileName) ? 'pt-BR' : /en|eng/i.test(fileName) ? 'en' : 'und',
        fileName,
        source: 'local',
        objectUrl,
      });
      folderSubtitles.set(folderPath, list);
    }
  }

  let totalBytes = 0;
  const parsedFiles: MediaFileItem[] = videoEntries.map(({ folderPath, file }, idx) => {
    totalBytes += file.size;
    const parentFolder = folderPath.split('/').slice(0, -1).join('/') || '/';
    const posterUrl = folderPosters.get(folderPath) || folderPosters.get(parentFolder) || null;
    const subtitles = folderSubtitles.get(folderPath) ?? [];

    return parseMediaFile({
      id: `local_${idx}_${file.size}_${file.lastModified}`,
      source: 'local',
      folderPath,
      fileName: file.name,
      totalSize: file.size,
      partsCount: 1,
      folderPosterUrl: posterUrl,
      subtitles,
      localFile: file,
    });
  });

  const { movies, series } = buildCatalogFromFiles(parsedFiles);

  // Enrich with TMDB metadata in batches of 60
  try {
    const payloadItems = [
      ...movies.map((m) => ({ key: m.id, kind: 'movie' as const, title: m.title, year: m.year })),
      ...series.map((s) => ({ key: s.id, kind: 'series' as const, title: s.title, year: s.year })),
    ];

    for (let i = 0; i < payloadItems.length; i += 60) {
      const batch = payloadItems.slice(i, i + 60);
      const res = await fetch('/api/tmdb/enrich', {
        method: 'POST',
        headers: getOwnerAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ items: batch }),
      });

      if (!res.ok) continue;
      const data = (await res.json()) as {
        configured?: boolean;
        results?: Record<string, TmdbMetadata>;
      };
      const map = data.results ?? {};

      for (const m of movies) {
        const meta = map[m.id];
        if (!meta) continue;
        m.title = meta.title || m.title;
        m.posterUrl = meta.posterUrl || m.posterUrl;
        m.backdropUrl = meta.backdropUrl || m.backdropUrl;
        m.overview = meta.overview || m.overview;
        m.rating = meta.rating;
        m.genres = meta.genres;
        if (meta.releaseYear && !m.year) m.year = meta.releaseYear;
      }
      for (const s of series) {
        const meta = map[s.id];
        if (!meta) continue;
        s.title = meta.title || s.title;
        s.posterUrl = meta.posterUrl || s.posterUrl;
        s.backdropUrl = meta.backdropUrl || s.backdropUrl;
        s.overview = meta.overview || s.overview;
        s.rating = meta.rating;
        s.genres = meta.genres;
        if (meta.releaseYear && !s.year) s.year = meta.releaseYear;
      }
    }
  } catch {
    // TMDB enrichment is optional
  }

  return {
    movies,
    series,
    totalFiles: parsedFiles.length,
    totalBytes,
  };
}

export async function scanLocalDirectoryHandle(handle: LocalDirectoryHandle): Promise<{
  movies: MovieCatalogItem[];
  series: SeriesCatalogItem[];
  totalFiles: number;
  totalBytes: number;
  folderName: string;
}> {
  const entries: ScannedLocalEntry[] = [];

  async function walk(dir: LocalDirectoryHandle, currentPath: string, depth: number) {
    if (depth > 8) return;
    for await (const child of dir.values()) {
      if (child.kind === 'directory') {
        if (/^(\.|$|\$RECYCLE|System Volume|LIXEIRA|TRASH)/i.test(child.name)) continue;
        await walk(child, `${currentPath}/${child.name}`, depth + 1);
      } else if (child.kind === 'file') {
        if (isVideoFile(child.name) || isImageFile(child.name) || isSubtitleFile(child.name)) {
          const file = await child.getFile();
          entries.push({ folderPath: currentPath, fileName: child.name, file });
        }
      }
    }
  }

  await walk(handle, `/${handle.name}`, 0);
  const result = await buildAndEnrichLocalCatalog(entries);
  return { ...result, folderName: handle.name };
}

export async function scanLocalFileList(fileList: FileList | File[]): Promise<{
  movies: MovieCatalogItem[];
  series: SeriesCatalogItem[];
  totalFiles: number;
  totalBytes: number;
  folderName: string;
}> {
  const files = Array.from(fileList);
  let rootName = 'Pasta Local';
  const entries: ScannedLocalEntry[] = [];

  for (const file of files) {
    const relPath = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
    const normalized = relPath.replace(/\\/g, '/');
    const firstSlash = normalized.indexOf('/');
    if (firstSlash > 0 && rootName === 'Pasta Local') {
      rootName = normalized.slice(0, firstSlash);
    }
    const lastSlash = normalized.lastIndexOf('/');
    const folderPath = lastSlash > 0 ? `/${normalized.slice(0, lastSlash)}` : '/MOVIES';
    const fileName = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
    entries.push({ folderPath, fileName, file });
  }

  const result = await buildAndEnrichLocalCatalog(entries);
  return { ...result, folderName: rootName };
}
