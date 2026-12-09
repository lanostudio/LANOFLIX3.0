import type { WatchProgressEntry } from '../types/media.ts';

const WATCH_PROGRESS_KEY = 'cinevault_watch_progress_v1';
const MY_LIST_KEY = 'cinevault_my_list_v1';
const CUSTOM_COVERS_KEY = 'cinevault_custom_covers_v1';
const SAVED_DRIVE_FOLDER_KEY = 'lanoflix_gdrive_folder_v1';

export interface SavedDriveFolder {
  id: string;
  name: string;
}

export function loadSavedDriveFolder(): SavedDriveFolder | null {
  try {
    const raw = localStorage.getItem(SAVED_DRIVE_FOLDER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<SavedDriveFolder>;
    if (typeof parsed?.id === 'string' && parsed.id && typeof parsed?.name === 'string') {
      return { id: parsed.id, name: parsed.name };
    }
    return null;
  } catch {
    return null;
  }
}

export function saveDriveFolder(folder: SavedDriveFolder | null): void {
  try {
    if (!folder) {
      localStorage.removeItem(SAVED_DRIVE_FOLDER_KEY);
    } else {
      localStorage.setItem(SAVED_DRIVE_FOLDER_KEY, JSON.stringify(folder));
    }
  } catch {
    // ignore quota issues
  }
}

export function loadWatchProgress(): Record<string, WatchProgressEntry> {
  try {
    const raw = localStorage.getItem(WATCH_PROGRESS_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as Record<string, WatchProgressEntry>;
  } catch {
    return {};
  }
}

export function saveWatchProgressEntry(entry: WatchProgressEntry): Record<string, WatchProgressEntry> {
  const current = loadWatchProgress();
  // Remove if essentially finished (>= 95%)
  if (entry.duration > 30 && entry.currentTime / entry.duration >= 0.95) {
    delete current[entry.mediaId];
  } else if (entry.currentTime >= 5) {
    current[entry.mediaId] = entry;
  }
  try {
    localStorage.setItem(WATCH_PROGRESS_KEY, JSON.stringify(current));
  } catch {
    // ignore quota issues
  }
  return current;
}

export function loadMyList(): string[] {
  try {
    const raw = localStorage.getItem(MY_LIST_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function toggleMyListId(catalogId: string): string[] {
  const list = loadMyList();
  const next = list.includes(catalogId)
    ? list.filter((id) => id !== catalogId)
    : [catalogId, ...list];
  try {
    localStorage.setItem(MY_LIST_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

export function loadCustomCovers(): Record<string, string> {
  try {
    const raw = localStorage.getItem(CUSTOM_COVERS_KEY);
    if (!raw) return {};
    return JSON.parse(raw) as Record<string, string>;
  } catch {
    return {};
  }
}

export function saveCustomCover(catalogId: string, dataUrl: string): Record<string, string> {
  const current = loadCustomCovers();
  current[catalogId] = dataUrl;
  try {
    localStorage.setItem(CUSTOM_COVERS_KEY, JSON.stringify(current));
  } catch {
    // ignore quota
  }
  return current;
}
