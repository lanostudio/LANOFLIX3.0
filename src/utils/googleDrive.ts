import {
  GoogleAuthProvider,
  getRedirectResult,
  onAuthStateChanged,
  signInWithPopup,
  signInWithRedirect,
  type User,
} from '@firebase/auth';
import type {
  GoogleDriveFolderSummary,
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
import { auth, type OwnerCloudConfig } from './firebaseSync.ts';

export const SCOPES = ['https://www.googleapis.com/auth/drive.readonly'];

const provider = new GoogleAuthProvider();
for (const scope of SCOPES) {
  provider.addScope(scope);
}
provider.setCustomParameters({ login_hint: 'lanostudio@gmail.com' });

// Strictly in-memory token cache (never stored in localStorage/sessionStorage)
let isSigningIn = false;
let cachedAccessToken: string | null = null;
let cachedOwnerToken: string | null = null;
let tokenIssuedAtMs = 0;

export interface OwnerSignInResult {
  user?: User;
  accessToken: string;
  ownerToken: string;
  driveSessionId: string;
  hasFfmpeg?: boolean;
  ownerProfile: { email: string; displayName: string; photoLink: string | null };
}

export function getOwnerAuthToken(): string | null {
  return cachedOwnerToken;
}

export function getOwnerAuthHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  if (cachedOwnerToken) {
    headers['X-Owner-Token'] = cachedOwnerToken;
  }
  return headers;
}

export function setPairedOwnerSession(accessToken: string, ownerToken: string): void {
  cachedAccessToken = accessToken;
  cachedOwnerToken = ownerToken;
  tokenIssuedAtMs = Date.now();
}

export function isDriveTokenExpiringSoon(): boolean {
  if (!cachedAccessToken || !tokenIssuedAtMs) return false;
  return Date.now() - tokenIssuedAtMs >= 50 * 60 * 1000;
}

async function exchangeGoogleTokenForOwnerSession(
  accessToken: string,
  user?: User
): Promise<OwnerSignInResult> {
  const sessionRes = await fetch('/api/auth/session', {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const sessionData = (await sessionRes.json()) as {
    ownerToken?: string;
    driveSessionId?: string;
    hasFfmpeg?: boolean;
    user?: { email: string; displayName: string; photoLink: string | null };
    error?: string;
  };

  if (!sessionRes.ok || !sessionData.ownerToken || !sessionData.driveSessionId) {
    await auth.signOut().catch(() => {});
    cachedAccessToken = null;
    cachedOwnerToken = null;
    throw new Error(
      sessionData.error || 'Acesso restrito. Use a conta Google autorizada do LANOFLIX.'
    );
  }

  cachedAccessToken = accessToken;
  cachedOwnerToken = sessionData.ownerToken;
  tokenIssuedAtMs = Date.now();
  return {
    user,
    accessToken,
    ownerToken: sessionData.ownerToken,
    driveSessionId: sessionData.driveSessionId,
    hasFfmpeg: Boolean(sessionData.hasFfmpeg),
    ownerProfile: sessionData.user || {
      email: user?.email || '',
      displayName: user?.displayName || user?.email || 'Proprietário',
      photoLink: user?.photoURL || null,
    },
  };
}

export function initGoogleAuth(
  onAuthSuccess?: (user: User, token: string) => void,
  onAuthFailure?: () => void
) {
  return onAuthStateChanged(auth, (user: User | null) => {
    if (user) {
      if (cachedAccessToken && cachedOwnerToken) {
        onAuthSuccess?.(user, cachedAccessToken);
      } else if (!isSigningIn) {
        cachedAccessToken = null;
        cachedOwnerToken = null;
        onAuthFailure?.();
      }
    } else {
      // Do not clear a session paired via Smart TV QR code
      if (cachedOwnerToken) return;
      cachedAccessToken = null;
      cachedOwnerToken = null;
      onAuthFailure?.();
    }
  });
}

export async function completeRedirectSignIn(): Promise<OwnerSignInResult | null> {
  try {
    isSigningIn = true;
    const result = await getRedirectResult(auth);
    if (!result) return null;
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Não foi possível obter a permissão da sua conta Google.');
    }
    return await exchangeGoogleTokenForOwnerSession(credential.accessToken, result.user);
  } finally {
    isSigningIn = false;
  }
}

export async function googleDriveSignIn(): Promise<OwnerSignInResult> {
  try {
    isSigningIn = true;
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Não foi possível obter a permissão da sua conta Google.');
    }
    return await exchangeGoogleTokenForOwnerSession(credential.accessToken, result.user);
  } catch (err) {
    const code = (err as { code?: string })?.code || '';
    if (
      code === 'auth/popup-blocked' ||
      code === 'auth/operation-not-supported-in-this-environment'
    ) {
      await signInWithRedirect(auth, provider);
      throw new Error('REDIRECTING_TO_GOOGLE');
    }
    throw err;
  } finally {
    isSigningIn = false;
  }
}

/**
 * Renews the Google Drive OAuth access token in-place on the active server session
 * without changing driveSessionId, invalidating streamTokens, or losing movie position.
 */
export async function renewGoogleDriveSessionToken(
  driveSessionId: string
): Promise<{ accessToken: string; preserved: boolean }> {
  isSigningIn = true;
  try {
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Não foi possível renovar o acesso ao Google Drive.');
    }
    const freshToken = credential.accessToken;
    const res = await fetch(`/api/gdrive/session/${encodeURIComponent(driveSessionId)}/token`, {
      method: 'PUT',
      headers: getOwnerAuthHeaders({ Authorization: `Bearer ${freshToken}` }),
    });
    const data = (await res.json()) as { ok?: boolean; preserved?: boolean; error?: string };
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'Não foi possível atualizar a conexão com o Google Drive.');
    }
    cachedAccessToken = freshToken;
    tokenIssuedAtMs = Date.now();
    return { accessToken: freshToken, preserved: Boolean(data.preserved) };
  } finally {
    isSigningIn = false;
  }
}

export async function startTvPairing(): Promise<{
  pairId: string;
  tvSecret: string;
  shortCode: string;
  expiresInSec: number;
}> {
  const res = await fetch('/api/auth/tv-pair/start', { method: 'POST' });
  const data = (await res.json()) as {
    pairId?: string;
    tvSecret?: string;
    shortCode?: string;
    expiresInSec?: number;
    error?: string;
  };
  if (!res.ok || !data.pairId || !data.tvSecret || !data.shortCode) {
    throw new Error(data.error || 'Não foi possível gerar o código da TV.');
  }
  return {
    pairId: data.pairId,
    tvSecret: data.tvSecret,
    shortCode: data.shortCode,
    expiresInSec: data.expiresInSec ?? 180,
  };
}

export async function syncOwnerCloudConfigToServer(
  config: Partial<OwnerCloudConfig>
): Promise<{
  telegramAuthenticated: boolean;
  sessionInvalidated?: boolean;
  activeChannel: { id: string; title: string; username?: string | null; isPublic?: boolean } | null;
  tgSession: string | null;
  pinnedConfig: OwnerCloudConfig;
} | null> {
  if (!cachedOwnerToken) return null;
  try {
    const res = await fetch('/api/owner/sync-config', {
      method: 'POST',
      headers: getOwnerAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(config),
    });
    if (!res.ok) return null;
    return (await res.json()) as {
      telegramAuthenticated: boolean;
      sessionInvalidated?: boolean;
      activeChannel: { id: string; title: string; username?: string | null; isPublic?: boolean } | null;
      tgSession: string | null;
      pinnedConfig: OwnerCloudConfig;
    };
  } catch {
    return null;
  }
}

export async function pollTvPairing(
  pairId: string,
  secret: string
): Promise<
  | { status: 'pending' | 'expired' }
  | {
      status: 'authorized';
      ownerToken: string;
      driveSessionId: string;
      accessToken: string;
      hasFfmpeg?: boolean;
      pinnedConfig?: OwnerCloudConfig;
      user: { email: string; displayName: string; photoLink: string | null };
    }
> {
  const res = await fetch(
    `/api/auth/tv-pair/poll?id=${encodeURIComponent(pairId)}&secret=${encodeURIComponent(secret)}`
  );
  const data = (await res.json()) as {
    status?: 'pending' | 'expired' | 'authorized';
    ownerToken?: string;
    driveSessionId?: string;
    accessToken?: string;
    hasFfmpeg?: boolean;
    pinnedConfig?: OwnerCloudConfig;
    user?: { email: string; displayName: string; photoLink: string | null };
  };
  if (data.status === 'authorized' && data.ownerToken && data.driveSessionId && data.accessToken && data.user) {
    return {
      status: 'authorized',
      ownerToken: data.ownerToken,
      driveSessionId: data.driveSessionId,
      accessToken: data.accessToken,
      hasFfmpeg: Boolean(data.hasFfmpeg),
      pinnedConfig: data.pinnedConfig,
      user: data.user,
    };
  }
  return { status: data.status === 'pending' ? 'pending' : 'expired' };
}

export async function authorizeTvPairing(target: {
  pairId?: string;
  code?: string;
}): Promise<{ email: string; displayName: string; photoLink: string | null }> {
  isSigningIn = true;
  try {
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Não foi possível obter a permissão da sua conta Google.');
    }

    const res = await fetch('/api/auth/tv-pair/authorize', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${credential.accessToken}`,
      },
      body: JSON.stringify(target),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      error?: string;
      user?: { email: string; displayName: string; photoLink: string | null };
    };
    if (!res.ok || !data.ok) {
      await auth.signOut().catch(() => {});
      throw new Error(data.error || 'Não foi possível autorizar a Smart TV.');
    }
    return (
      data.user || {
        email: result.user.email || '',
        displayName: result.user.displayName || result.user.email || 'Proprietário',
        photoLink: result.user.photoURL || null,
      }
    );
  } finally {
    isSigningIn = false;
  }
}

export function getGoogleDriveAccessToken(): string | null {
  return cachedAccessToken;
}

export async function googleDriveLogout(): Promise<void> {
  const prevOwnerToken = cachedOwnerToken;
  cachedAccessToken = null;
  cachedOwnerToken = null;
  tokenIssuedAtMs = 0;
  if (prevOwnerToken) {
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        headers: { 'X-Owner-Token': prevOwnerToken },
      });
    } catch {
      // ignore network errors during logout
    }
  }
  await auth.signOut().catch(() => {});
}

interface DriveApiFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  parents?: string[];
}

async function driveListQuery(accessToken: string, q: string, pageSize = 200): Promise<DriveApiFile[]> {
  const collected: DriveApiFile[] = [];
  let pageToken: string | undefined;

  do {
    const params = new URLSearchParams({
      q,
      fields: 'nextPageToken, files(id, name, mimeType, size, parents)',
      pageSize: String(pageSize),
      includeItemsFromAllDrives: 'true',
      supportsAllDrives: 'true',
    });
    if (pageToken) params.set('pageToken', pageToken);

    let res: globalThis.Response | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      res = await fetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (res.status === 401 || res.ok) break;
      if (res.status === 429 || res.status >= 500) {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        continue;
      }
      break;
    }

    if (!res) {
      throw new Error('Falha de rede ao acessar o Google Drive.');
    }
    if (res.status === 401) {
      cachedAccessToken = null;
      throw new Error('Sessão do Google Drive expirou. Clique em Renovar acesso para continuar.');
    }
    if (!res.ok) {
      throw new Error(`Erro ao acessar o Google Drive (${res.status}).`);
    }

    const data = (await res.json()) as { files?: DriveApiFile[]; nextPageToken?: string };
    if (Array.isArray(data.files)) {
      collected.push(...data.files);
    }
    pageToken = data.nextPageToken;
  } while (pageToken && collected.length < 2500);

  return collected;
}

export async function listGoogleDriveRootFolders(
  accessToken: string
): Promise<GoogleDriveFolderSummary[]> {
  const files = await driveListQuery(
    accessToken,
    "mimeType = 'application/vnd.google-apps.folder' and 'root' in parents and trashed = false",
    100
  );
  return files
    .map((f) => ({ id: f.id, name: f.name }))
    .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
}

export async function registerGoogleDriveStreamSession(
  accessToken: string
): Promise<string> {
  const res = await fetch('/api/gdrive/session', {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const data = (await res.json()) as { sessionId?: string; error?: string };
  if (!res.ok || !data.sessionId) {
    throw new Error(data.error || 'Falha ao iniciar sessão de streaming do Google Drive.');
  }
  return data.sessionId;
}

export async function scanGoogleDriveFolder(
  accessToken: string,
  rootFolderId: string | 'all',
  rootFolderName: string,
  driveSessionId: string
): Promise<{
  movies: MovieCatalogItem[];
  series: SeriesCatalogItem[];
  totalFiles: number;
  totalBytes: number;
  streamTokens: Record<string, string>;
  driveSessionId: string;
}> {
  const folderPathMap = new Map<string, string>();
  const videoEntries: Array<{ folderPath: string; file: DriveApiFile }> = [];
  const folderPosters = new Map<string, string>();
  const folderSubtitles = new Map<string, SubtitleItem[]>();
  const neededFileMeta: Array<{ id: string; fileName: string; size: number; mimeType: string }> = [];

  if (rootFolderId === 'all') {
    // Fast query for all video files across Drive
    const videos = await driveListQuery(
      accessToken,
      "trashed = false and (mimeType contains 'video/' or name contains '.mkv' or name contains '.mp4' or name contains '.avi' or name contains '.mov')",
      200
    );
    for (const f of videos) {
      if (!isVideoFile(f.name)) continue;
      const size = Number(f.size ?? 0) || 0;
      videoEntries.push({ folderPath: '/MOVIES', file: f });
      neededFileMeta.push({ id: f.id, fileName: f.name, size, mimeType: f.mimeType });
    }
  } else {
    // Recursively walk the chosen Drive folder so MOVIES / SÉRIES / KIDS structure is preserved
    folderPathMap.set(rootFolderId, `/${rootFolderName}`);
    const queue: Array<{ id: string; path: string }> = [{ id: rootFolderId, path: `/${rootFolderName}` }];
    const visited = new Set<string>([rootFolderId]);

    while (queue.length > 0 && visited.size < 250) {
      const batch = queue.splice(0, 6);
      await Promise.all(
        batch.map(async (dir) => {
          const safeId = dir.id.replace(/'/g, "\\'");
          const children = await driveListQuery(
            accessToken,
            `'${safeId}' in parents and trashed = false`,
            200
          );

          for (const child of children) {
            if (child.mimeType === 'application/vnd.google-apps.folder') {
              if (!visited.has(child.id)) {
                visited.add(child.id);
                const childPath = `${dir.path}/${child.name}`;
                folderPathMap.set(child.id, childPath);
                queue.push({ id: child.id, path: childPath });
              }
              continue;
            }

            if (isVideoFile(child.name)) {
              const size = Number(child.size ?? 0) || 0;
              videoEntries.push({ folderPath: dir.path, file: child });
              neededFileMeta.push({
                id: child.id,
                fileName: child.name,
                size,
                mimeType: child.mimeType || 'video/x-matroska',
              });
            } else if (isImageFile(child.name)) {
              if (!folderPosters.has(dir.path) || /poster|capa|cover|folder/i.test(child.name)) {
                folderPosters.set(dir.path, child.id);
                neededFileMeta.push({
                  id: child.id,
                  fileName: child.name,
                  size: Number(child.size ?? 0) || 0,
                  mimeType: child.mimeType || 'image/jpeg',
                });
              }
            } else if (isSubtitleFile(child.name)) {
              const list = folderSubtitles.get(dir.path) ?? [];
              list.push({
                id: child.id,
                label: child.name.replace(/\.[^.]+$/, ''),
                language: /pt|por|br|dub/i.test(child.name)
                  ? 'pt-BR'
                  : /en|eng/i.test(child.name)
                    ? 'en'
                    : 'und',
                fileName: child.name,
                source: 'gdrive',
              });
              folderSubtitles.set(dir.path, list);
              neededFileMeta.push({
                id: child.id,
                fileName: child.name,
                size: Number(child.size ?? 0) || 0,
                mimeType: child.mimeType || 'text/plain',
              });
            }
          }
        })
      );
    }
  }

  // Register scanned file metadata with server for signed stream tokens & ffmpeg remuxing
  const streamTokens: Record<string, string> = {};
  let activeSessionId = driveSessionId;

  if (neededFileMeta.length > 0) {
    const registerAllBatches = async (sid: string): Promise<boolean> => {
      const tempTokens: Record<string, string> = {};
      for (let i = 0; i < neededFileMeta.length; i += 250) {
        const chunk = neededFileMeta.slice(i, i + 250);
        const regRes = await fetch('/api/gdrive/register-files', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${accessToken}`,
            'X-Drive-Session': sid,
          },
          body: JSON.stringify({ files: chunk }),
        });

        if (regRes.status === 401) {
          return false;
        }
        if (!regRes.ok) {
          throw new Error(
            `Não foi possível registrar os arquivos do Google Drive (${regRes.status}).`
          );
        }

        const regData = (await regRes.json()) as { streamTokens?: Record<string, string> };
        Object.assign(tempTokens, regData.streamTokens ?? {});
      }
      Object.assign(streamTokens, tempTokens);
      return true;
    };

    const registered = await registerAllBatches(activeSessionId);
    if (!registered) {
      // Server session may have been cleared by a restart; re-register session once with current token
      activeSessionId = await registerGoogleDriveStreamSession(accessToken);
      const retried = await registerAllBatches(activeSessionId);
      if (!retried) {
        throw new Error('Sessão do Google Drive expirou. Saia e entre novamente com sua conta Google.');
      }
    }
  }

  let totalBytes = 0;
  const mediaFiles: MediaFileItem[] = videoEntries.map(({ folderPath, file }) => {
    const size = Number(file.size ?? 0) || 0;
    totalBytes += size;
    const parentFolder = folderPath.split('/').slice(0, -1).join('/') || '/';
    const posterFileId = folderPosters.get(folderPath) || folderPosters.get(parentFolder) || null;
    const posterToken = posterFileId ? streamTokens[posterFileId] : null;
    const folderPosterUrl =
      posterFileId && posterToken
        ? `/api/gdrive/aux/${encodeURIComponent(posterFileId)}?sid=${encodeURIComponent(activeSessionId)}&st=${encodeURIComponent(posterToken)}`
        : null;

    return parseMediaFile({
      id: file.id,
      source: 'gdrive',
      folderPath,
      fileName: file.name,
      totalSize: size,
      partsCount: 1,
      folderPosterUrl,
      subtitles: folderSubtitles.get(folderPath) ?? [],
    });
  });

  const { movies, series } = buildCatalogFromFiles(mediaFiles);

  // Enrich with TMDB metadata in batches of 60
  try {
    const allItems = [
      ...movies.map((m) => ({ key: m.id, kind: 'movie' as const, title: m.title, year: m.year })),
      ...series.map((s) => ({ key: s.id, kind: 'series' as const, title: s.title, year: s.year })),
    ];

    for (let i = 0; i < allItems.length; i += 60) {
      const chunk = allItems.slice(i, i + 60);
      const res = await fetch('/api/tmdb/enrich', {
        method: 'POST',
        headers: getOwnerAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ items: chunk }),
      });
      if (!res.ok) continue;
      const data = (await res.json()) as { results?: Record<string, TmdbMetadata> };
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
    // optional TMDB enrichment
  }

  return {
    movies,
    series,
    totalFiles: mediaFiles.length,
    totalBytes,
    streamTokens,
    driveSessionId: activeSessionId,
  };
}
