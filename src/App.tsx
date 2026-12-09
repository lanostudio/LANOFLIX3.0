import {
  Loader2,
  Play,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  X,
} from './components/Icons.tsx';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DetailModal } from './components/DetailModal.tsx';
import { FluidShelf } from './components/FluidShelf.tsx';
import { HeroShowcase } from './components/HeroShowcase.tsx';
import { OwnerGate, type TvPairedPayload } from './components/OwnerGate.tsx';
import { PosterArtwork } from './components/PosterArtwork.tsx';
import { SourceHub } from './components/SourceHub.tsx';
import { SourceModal } from './components/SourceModal.tsx';
import { TopBar, type NavSection } from './components/TopBar.tsx';
import { VideoPlayer } from './components/VideoPlayer.tsx';
import type {
  CatalogItem,
  GoogleDriveFolderSummary,
  MediaFileItem,
  MediaSource,
  MovieCatalogItem,
  PcHdStatusResponse,
  SeriesCatalogItem,
  TelegramStatusResponse,
  WatchProgressEntry,
} from './types/media.ts';
import { formatBytes, formatDuration } from './utils/filenameParser.ts';
import {
  loadCloudWatchProgress,
  loadOwnerCloudConfig,
  saveCloudWatchProgress,
  saveOwnerCloudConfig,
  type OwnerCloudConfig,
} from './utils/firebaseSync.ts';
import {
  completeRedirectSignIn,
  getGoogleDriveAccessToken,
  getOwnerAuthHeaders,
  googleDriveLogout,
  googleDriveSignIn,
  initGoogleAuth,
  listGoogleDriveRootFolders,
  registerGoogleDriveStreamSession,
  renewGoogleDriveSessionToken,
  scanGoogleDriveFolder,
  setPairedOwnerSession,
  syncOwnerCloudConfigToServer,
} from './utils/googleDrive.ts';
import {
  clearSavedLocalDirectoryHandle,
  ensureDirectoryReadPermission,
  loadSavedLocalDirectoryHandle,
  pickLocalDirectoryHandle,
  scanLocalDirectoryHandle,
  scanLocalFileList,
  supportsDirectoryPicker,
  type LocalDirectoryHandle,
} from './utils/localFolderScanner.ts';
import {
  loadCustomCovers,
  loadMyList,
  loadSavedDriveFolder,
  loadWatchProgress,
  saveCustomCover,
  saveDriveFolder,
  saveWatchProgressEntry,
  toggleMyListId,
} from './utils/storage.ts';

interface ActivePlayback {
  file: MediaFileItem;
  catalogItem: CatalogItem;
  episodeLabel?: string;
}

const KIDS_FOLDER_REGEX = /\/(kids|infantil|infantis|animac[aã]o|animacoes|anima[cç][oõ]es|desenhos?|disney|pixar|dreamworks)(\/|$)/i;
const KIDS_GENRES = new Set(['animação', 'animacao', 'família', 'familia', 'kids', 'infantil', 'animation', 'family']);

function isKidsItem(item: CatalogItem): boolean {
  if (KIDS_FOLDER_REGEX.test(item.folderPath)) return true;
  if (item.genres.some((g) => KIDS_GENRES.has(g.trim().toLowerCase()))) return true;
  return false;
}

export default function App() {
  // Active chosen library: null shows the initial 3-source chooser (Telegram / Google Drive / HD Local)
  const [activeSource, setActiveSource] = useState<MediaSource | null>(null);
  const [activeSection, setActiveSection] = useState<NavSection>('home');
  const [searchQuery, setSearchQuery] = useState('');
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [sourceModalTab, setSourceModalTab] = useState<MediaSource>('telegram');

  // Telegram TeleDrive state
  const [telegramToken, setTelegramToken] = useState<string | null>(null);
  const [telegramStatus, setTelegramStatus] = useState<TelegramStatusResponse | null>(null);
  const [tgMovies, setTgMovies] = useState<MovieCatalogItem[]>([]);
  const [tgSeries, setTgSeries] = useState<SeriesCatalogItem[]>([]);
  const [tgStreamTokens, setTgStreamTokens] = useState<Record<string, string>>({});
  const [isScanningTelegram, setIsScanningTelegram] = useState(false);
  const [inlineChannelLoading, setInlineChannelLoading] = useState(false);
  const [inlineChannelError, setInlineChannelError] = useState<string | null>(null);

  // Unified Owner Gate + Google Drive state (tokens held strictly in memory via googleDrive.ts)
  const [pairIdParam, setPairIdParam] = useState<string | null>(() => {
    try {
      const p = new URLSearchParams(window.location.search).get('pair');
      return p && /^[a-f0-9]{24}$/.test(p) ? p : null;
    } catch {
      return null;
    }
  });
  const [ownerAuthenticated, setOwnerAuthenticated] = useState(false);
  const [ownerDisplayName, setOwnerDisplayName] = useState<string | null>(null);
  const [ownerAuthError, setOwnerAuthError] = useState<string | null>(null);
  const [serverHasFfmpeg, setServerHasFfmpeg] = useState(false);
  const [driveAuthenticated, setDriveAuthenticated] = useState(false);
  const [driveUserEmail, setDriveUserEmail] = useState<string | null>(null);
  const [driveSessionId, setDriveSessionId] = useState<string | null>(null);
  const [driveFolders, setDriveFolders] = useState<GoogleDriveFolderSummary[]>([]);
  const [driveSelectedFolderId, setDriveSelectedFolderId] = useState<string>(
    () => loadSavedDriveFolder()?.id || ''
  );
  const [driveSelectedFolderName, setDriveSelectedFolderName] = useState<string | null>(
    () => loadSavedDriveFolder()?.name || null
  );
  const [driveMovies, setDriveMovies] = useState<MovieCatalogItem[]>([]);
  const [driveSeries, setDriveSeries] = useState<SeriesCatalogItem[]>([]);
  const [driveStreamTokens, setDriveStreamTokens] = useState<Record<string, string>>({});
  const [driveStats, setDriveStats] = useState<{ count: number; totalBytes: number } | null>(null);
  const [isConnectingDrive, setIsConnectingDrive] = useState(false);
  const [isScanningDrive, setIsScanningDrive] = useState(false);
  const [driveTokenVersion, setDriveTokenVersion] = useState(0);

  // Fixed PC HD Network Server state (auto-synced for Smart TV & Web)
  const [pchdStatus, setPchdStatus] = useState<PcHdStatusResponse | null>(null);
  const [pchdMovies, setPchdMovies] = useState<MovieCatalogItem[]>([]);
  const [pchdSeries, setPchdSeries] = useState<SeriesCatalogItem[]>([]);
  const [pchdStreamTokens, setPchdStreamTokens] = useState<Record<string, string>>({});
  const [pchdStats, setPchdStats] = useState<{ count: number; totalBytes: number } | null>(null);
  const [isScanningPcHd, setIsScanningPcHd] = useState(false);

  // Local HD / External Drive state (with IndexedDB handle persistence)
  const [localMovies, setLocalMovies] = useState<MovieCatalogItem[]>([]);
  const [localSeries, setLocalSeries] = useState<SeriesCatalogItem[]>([]);
  const [localStats, setLocalStats] = useState<{ count: number; totalBytes: number } | null>(null);
  const [localFolderName, setLocalFolderName] = useState<string | null>(null);
  const [savedLocalHandle, setSavedLocalHandle] = useState<LocalDirectoryHandle | null>(null);
  const [isScanningLocal, setIsScanningLocal] = useState(false);
  const fallbackFolderInputRef = useRef<HTMLInputElement>(null);

  const [catalogError, setCatalogError] = useState<string | null>(null);

  // User library preferences
  const [watchProgress, setWatchProgress] = useState<Record<string, WatchProgressEntry>>(() =>
    loadWatchProgress()
  );
  const [myList, setMyList] = useState<string[]>(() => loadMyList());
  const [customCovers, setCustomCovers] = useState<Record<string, string>>(() =>
    loadCustomCovers()
  );

  // Detail & Player modals
  const [selectedItem, setSelectedItem] = useState<CatalogItem | null>(null);
  const [playback, setPlayback] = useState<ActivePlayback | null>(null);
  const lastCloudProgressSyncRef = useRef<{ mediaId: string; syncedAt: number } | null>(null);
  const lastLocalProgressSyncRef = useRef<{ mediaId: string; savedAt: number } | null>(null);
  const latestProgressEntryRef = useRef<WatchProgressEntry | null>(null);

  // ---------------------------------------------------------------------------
  // Telegram Handlers
  // ---------------------------------------------------------------------------
  const fetchTelegramStatus = useCallback(
    async (tokenOverride?: string | null): Promise<TelegramStatusResponse | null> => {
      const tok = tokenOverride !== undefined ? tokenOverride : telegramToken;
      const headers = getOwnerAuthHeaders(tok ? { Authorization: `Bearer ${tok}` } : undefined);

      try {
        const res = await fetch('/api/telegram/status', { headers });
        if (!res.ok) return null;
        const status = (await res.json()) as TelegramStatusResponse;
        setTelegramStatus(status);
        return status;
      } catch {
        return null;
      }
    },
    [telegramToken]
  );

  const loadTelegramCatalog = useCallback(
    async (refresh = false, tokenOverride?: string | null) => {
      const tok = tokenOverride !== undefined ? tokenOverride : telegramToken;
      const headers = getOwnerAuthHeaders(tok ? { Authorization: `Bearer ${tok}` } : undefined);

      setIsScanningTelegram(true);
      setCatalogError(null);
      try {
        const res = await fetch(`/api/telegram/catalog${refresh ? '?refresh=1' : ''}`, {
          headers,
        });
        const data = (await res.json()) as {
          error?: string;
          movies?: MovieCatalogItem[];
          series?: SeriesCatalogItem[];
          streamTokens?: Record<string, string>;
        };
        if (!res.ok) throw new Error(data.error || 'Falha ao carregar catálogo do Telegram.');

        setTgMovies(data.movies ?? []);
        setTgSeries(data.series ?? []);
        setTgStreamTokens(data.streamTokens ?? {});
        await fetchTelegramStatus(tok);
      } catch (err) {
        setCatalogError(
          err instanceof Error ? err.message : 'Erro ao escanear o canal @lanoflix.'
        );
      } finally {
        setIsScanningTelegram(false);
      }
    },
    [telegramToken, fetchTelegramStatus]
  );

  // ---------------------------------------------------------------------------
  // Fixed PC HD Network Server Handlers (Smart TV & Web)
  // ---------------------------------------------------------------------------
  const fetchPcHdStatus = useCallback(async (): Promise<PcHdStatusResponse | null> => {
    try {
      const res = await fetch('/api/pchd/status', { headers: getOwnerAuthHeaders() });
      if (!res.ok) return null;
      const status = (await res.json()) as PcHdStatusResponse;
      setPchdStatus(status);
      return status;
    } catch {
      return null;
    }
  }, []);

  const loadPcHdCatalog = useCallback(
    async (refresh = false, enterAfter = false) => {
      setIsScanningPcHd(true);
      setCatalogError(null);
      try {
        const res = await fetch(`/api/pchd/catalog${refresh ? '?refresh=1' : ''}`, {
          headers: getOwnerAuthHeaders(),
        });
        const data = (await res.json()) as {
          error?: string;
          movies?: MovieCatalogItem[];
          series?: SeriesCatalogItem[];
          folderName?: string;
          totalFiles?: number;
          totalBytes?: number;
          streamTokens?: Record<string, string>;
        };
        if (!res.ok) throw new Error(data.error || 'Falha ao sincronizar o HD do PC.');

        setPchdMovies(data.movies ?? []);
        setPchdSeries(data.series ?? []);
        setPchdStreamTokens(data.streamTokens ?? {});
        setPchdStats({
          count: data.totalFiles ?? (data.movies?.length ?? 0) + (data.series?.length ?? 0),
          totalBytes: data.totalBytes ?? 0,
        });
        await fetchPcHdStatus();
        if (enterAfter) {
          setActiveSource('pchd');
          setActiveSection('home');
          setSourcesOpen(false);
        }
      } catch (err) {
        setCatalogError(
          err instanceof Error ? err.message : 'Erro ao sincronizar o servidor fixo do HD.'
        );
      } finally {
        setIsScanningPcHd(false);
      }
    },
    [fetchPcHdStatus]
  );

  const handleConnectPcHd = useCallback(
    async (url: string, token: string, label?: string) => {
      const res = await fetch('/api/pchd/connect', {
        method: 'POST',
        headers: getOwnerAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ url, token, label }),
      });
      const data = (await res.json()) as PcHdStatusResponse & { error?: string };
      if (!res.ok) {
        throw new Error(data.error || 'Não foi possível conectar ao servidor do seu PC.');
      }
      setPchdStatus(data);
      await loadPcHdCatalog(true, true);
    },
    [loadPcHdCatalog]
  );

  const handleDisconnectPcHd = useCallback(async () => {
    await fetch('/api/pchd/disconnect', {
      method: 'POST',
      headers: getOwnerAuthHeaders(),
    });
    setPchdMovies([]);
    setPchdSeries([]);
    setPchdStreamTokens({});
    setPchdStats(null);
    await fetchPcHdStatus();
    if (activeSource === 'pchd') {
      setActiveSource(null);
    }
  }, [activeSource, fetchPcHdStatus]);

  // ---------------------------------------------------------------------------
  // Google Drive Handlers (Fixed Saved Folder + Auto-Scan on Login)
  // ---------------------------------------------------------------------------
  const handleSelectDriveFolder = useCallback(
    async (
      folderId: string,
      opts?: {
        token?: string;
        sessionId?: string;
        folders?: GoogleDriveFolderSummary[];
        folderNameOverride?: string;
        autoEnter?: boolean;
      }
    ) => {
      setDriveSelectedFolderId(folderId);
      if (!folderId) return;

      const token = opts?.token || getGoogleDriveAccessToken();
      if (!token) {
        setDriveAuthenticated(false);
        setOwnerAuthenticated(false);
        setOwnerAuthError('Sua sessão expirou. Entre novamente com sua conta Google.');
        return;
      }

      const folderList = opts?.folders ?? driveFolders;
      const folderName =
        opts?.folderNameOverride ||
        (folderId === 'all'
          ? 'Meu Drive'
          : folderList.find((f) => f.id === folderId)?.name ||
            loadSavedDriveFolder()?.name ||
            'Google Drive');

      setDriveSelectedFolderName(folderName);
      saveDriveFolder({ id: folderId, name: folderName });
      void saveOwnerCloudConfig({ driveFolderId: folderId, driveFolderName: folderName }).catch(() => {});
      void syncOwnerCloudConfigToServer({ driveFolderId: folderId, driveFolderName: folderName });

      setIsScanningDrive(true);
      setCatalogError(null);
      try {
        let sid = opts?.sessionId || driveSessionId;
        if (!sid) {
          sid = await registerGoogleDriveStreamSession(token);
          setDriveSessionId(sid);
        }

        const result = await scanGoogleDriveFolder(token, folderId, folderName, sid);
        if (result.driveSessionId && result.driveSessionId !== sid) {
          setDriveSessionId(result.driveSessionId);
        }
        setDriveMovies(result.movies);
        setDriveSeries(result.series);
        setDriveStreamTokens(result.streamTokens);
        setDriveStats({ count: result.totalFiles, totalBytes: result.totalBytes });
        if (opts?.autoEnter) {
          setActiveSource('gdrive');
          setActiveSection('home');
          setSourcesOpen(false);
        }
      } catch (err) {
        setCatalogError(
          err instanceof Error ? err.message : 'Erro ao ler a pasta selecionada no Google Drive.'
        );
      } finally {
        setIsScanningDrive(false);
      }
    },
    [driveFolders, driveSessionId]
  );

  const handleRenewDriveSession = useCallback(async (): Promise<boolean> => {
    const sid = driveSessionId;
    if (!sid) {
      await googleDriveSignIn();
      setDriveTokenVersion((v) => v + 1);
      return true;
    }
    const { accessToken, preserved } = await renewGoogleDriveSessionToken(sid);
    setDriveAuthenticated(true);
    setDriveTokenVersion((v) => v + 1);
    if (!preserved && driveSelectedFolderId) {
      // Server restarted while paused: re-register scanned files under the same sessionId
      await handleSelectDriveFolder(driveSelectedFolderId, {
        token: accessToken,
        sessionId: sid,
        folderNameOverride: driveSelectedFolderName || undefined,
        autoEnter: false,
      });
    }
    return true;
  }, [driveSessionId, driveSelectedFolderId, driveSelectedFolderName, handleSelectDriveFolder]);

  const handleGoogleDriveLogout = useCallback(async () => {
    await googleDriveLogout();
    setOwnerAuthenticated(false);
    setOwnerDisplayName(null);
    setOwnerAuthError(null);
    setServerHasFfmpeg(false);
    setDriveAuthenticated(false);
    setDriveUserEmail(null);
    setDriveSessionId(null);
    setDriveFolders([]);
    setDriveMovies([]);
    setDriveSeries([]);
    setDriveStreamTokens({});
    setDriveStats(null);
    setTgMovies([]);
    setTgSeries([]);
    setTgStreamTokens({});
    setTelegramStatus(null);
    setPchdMovies([]);
    setPchdSeries([]);
    setPchdStreamTokens({});
    setPchdStats(null);
    setPchdStatus(null);
    setActiveSource(null);
    setSourcesOpen(false);
    setPlayback(null);
    setSelectedItem(null);
  }, []);

  // ---------------------------------------------------------------------------
  // Persistent Local HD Handlers (File System Access API + IndexedDB + Fallback)
  // ---------------------------------------------------------------------------
  const runScanLocalHandle = useCallback(
    async (handle: LocalDirectoryHandle, enterAfter: boolean) => {
      setIsScanningLocal(true);
      setCatalogError(null);
      try {
        const result = await scanLocalDirectoryHandle(handle);
        setLocalMovies(result.movies);
        setLocalSeries(result.series);
        setLocalStats({ count: result.totalFiles, totalBytes: result.totalBytes });
        setLocalFolderName(result.folderName);
        setSavedLocalHandle(handle);
        if (enterAfter && result.totalFiles > 0) {
          setActiveSource('local');
          setActiveSection('home');
          setSourcesOpen(false);
        } else if (result.totalFiles === 0) {
          setCatalogError('Nenhum arquivo de vídeo encontrado dentro da pasta selecionada.');
        }
      } catch {
        setCatalogError('Não foi possível ler os arquivos da pasta do seu HD.');
      } finally {
        setIsScanningLocal(false);
      }
    },
    []
  );

  const handleOpenLocalFolder = useCallback(async () => {
    if (supportsDirectoryPicker()) {
      try {
        const handle = await pickLocalDirectoryHandle();
        await runScanLocalHandle(handle, true);
        return;
      } catch (err) {
        const name = (err as { name?: string })?.name || '';
        // User cancelled the OS folder dialog
        if (name === 'AbortError') return;
        // SecurityError (cross-origin iframe) or unsupported -> fall back cleanly to webkitdirectory input
      }
    }
    fallbackFolderInputRef.current?.click();
  }, [runScanLocalHandle]);

  const handleReconnectSavedLocal = useCallback(async () => {
    if (!savedLocalHandle) {
      await handleOpenLocalFolder();
      return;
    }
    const granted = await ensureDirectoryReadPermission(savedLocalHandle, true);
    if (granted) {
      await runScanLocalHandle(savedLocalHandle, true);
    } else {
      await handleOpenLocalFolder();
    }
  }, [savedLocalHandle, handleOpenLocalFolder, runScanLocalHandle]);

  const handlePickFallbackLocalFiles = useCallback(async (files: FileList) => {
    setIsScanningLocal(true);
    setCatalogError(null);
    try {
      const result = await scanLocalFileList(files);
      setLocalMovies(result.movies);
      setLocalSeries(result.series);
      setLocalStats({ count: result.totalFiles, totalBytes: result.totalBytes });
      setLocalFolderName(result.folderName);
      if (result.totalFiles > 0) {
        setActiveSource('local');
        setActiveSection('home');
        setSourcesOpen(false);
      }
    } catch {
      setCatalogError('Não foi possível ler os arquivos da pasta selecionada.');
    } finally {
      setIsScanningLocal(false);
    }
  }, []);

  const handleClearLocal = useCallback(async () => {
    await clearSavedLocalDirectoryHandle();
    setLocalMovies([]);
    setLocalSeries([]);
    setLocalStats(null);
    setLocalFolderName(null);
    setSavedLocalHandle(null);
    if (activeSource === 'local') {
      setActiveSource(null);
    }
  }, [activeSource]);

  // ---------------------------------------------------------------------------
  // Unified Single Entrance Login -> Direct Access to Public Telegram Channel Primary
  // ---------------------------------------------------------------------------
  const bootstrapOwnerLibraries = useCallback(
    async (
      accessToken: string,
      sid: string,
      profile: { email?: string | null; displayName?: string | null },
      tvPinnedConfig?: OwnerCloudConfig
    ) => {
      setOwnerAuthenticated(true);
      setOwnerDisplayName(profile.displayName || null);
      setDriveAuthenticated(true);
      setDriveUserEmail(profile.email || null);
      setDriveSessionId(sid);
      setActiveSource('telegram');
      setActiveSection('home');

      // 1. Load compact cross-device config & watch progress from Firestore
      let cloudConfig: OwnerCloudConfig | null = null;
      try {
        cloudConfig = await loadOwnerCloudConfig();
      } catch {
        cloudConfig = null;
      }

      const localSavedFolder = loadSavedDriveFolder();
      const effectiveDriveFolderId =
        cloudConfig?.driveFolderId || tvPinnedConfig?.driveFolderId || localSavedFolder?.id || '';
      const effectiveDriveFolderName =
        cloudConfig?.driveFolderName ||
        tvPinnedConfig?.driveFolderName ||
        localSavedFolder?.name ||
        null;

      if (effectiveDriveFolderId) {
        setDriveSelectedFolderId(effectiveDriveFolderId);
        if (effectiveDriveFolderName) {
          setDriveSelectedFolderName(effectiveDriveFolderName);
        }
      }

      if (cloudConfig?.myList && cloudConfig.myList.length > 0) {
        setMyList(cloudConfig.myList);
      }

      void loadCloudWatchProgress()
        .then((cloudProg) => {
          if (!cloudProg || Object.keys(cloudProg).length === 0) return;
          setWatchProgress((prev) => {
            const merged = { ...prev };
            for (const [k, v] of Object.entries(cloudProg)) {
              if (!merged[k] || v.updatedAt > merged[k].updatedAt) {
                merged[k] = v;
              }
            }
            return merged;
          });
        })
        .catch(() => {});

      // 2. Sync saved Telegram session and permanently pin @lanoflix (https://t.me/lanoflix)
      const effectiveTgSession = cloudConfig?.tgSession || tvPinnedConfig?.tgSession || undefined;

      const syncRes = await syncOwnerCloudConfigToServer({
        ...(effectiveTgSession ? { tgSession: effectiveTgSession } : {}),
        tgChannelId: '@lanoflix',
        tgChannelTitle: 'LANOFLIX',
        ...(effectiveDriveFolderId ? { driveFolderId: effectiveDriveFolderId } : {}),
        ...(effectiveDriveFolderName ? { driveFolderName: effectiveDriveFolderName } : {}),
      });

      if (syncRes?.sessionInvalidated) {
        void saveOwnerCloudConfig({ tgSession: '' }).catch(() => {});
      }

      // 3. Check Telegram status and load the fixed @lanoflix catalog immediately
      const status = await fetchTelegramStatus(null);
      if (status?.authenticated) {
        const ch = syncRes?.activeChannel || status.activeChannel || null;
        const resolvedRef = ch?.username ? `@${ch.username}` : '@lanoflix';
        const shouldPersist =
          (syncRes?.tgSession && syncRes.tgSession !== cloudConfig?.tgSession) ||
          resolvedRef !== cloudConfig?.tgChannelId;

        if (shouldPersist) {
          void saveOwnerCloudConfig({
            ...(syncRes?.tgSession ? { tgSession: syncRes.tgSession } : {}),
            tgChannelId: resolvedRef,
            tgChannelTitle: ch?.title || 'LANOFLIX',
          }).catch(() => {});
        }

        await loadTelegramCatalog(false, null);
      }

      // Google Drive folders, PC HD, and Local HD load strictly on-demand when switching libraries
      // so the fixed @lanoflix channel gets 100% of connection & server resources right away.
      void accessToken;
    },
    [fetchTelegramStatus, loadTelegramCatalog]
  );

  // Lazy-load secondary source metadata (Google Drive root folders, PC HD, Local HD)
  // only when the user visits the Hub (!activeSource), switches to Google Drive, or opens Sources modal.
  const secondaryInitTriggeredRef = useRef(false);
  useEffect(() => {
    if (!ownerAuthenticated) {
      secondaryInitTriggeredRef.current = false;
      return;
    }
    const wantsSecondary =
      activeSource === null || activeSource === 'gdrive' || sourcesOpen;
    if (!wantsSecondary || secondaryInitTriggeredRef.current) {
      return;
    }
    secondaryInitTriggeredRef.current = true;

    const driveToken = getGoogleDriveAccessToken();
    if (driveToken && driveFolders.length === 0) {
      void listGoogleDriveRootFolders(driveToken)
        .then((folders) => {
          setDriveFolders(folders);
          if (!driveSelectedFolderId) {
            const preferred = folders.find((f) =>
              /^(lanoflix|filmes|movies|cinema|series|séries|midia|mídia)$/i.test(f.name.trim())
            );
            if (preferred) {
              setDriveSelectedFolderId(preferred.id);
              setDriveSelectedFolderName(preferred.name);
            } else {
              setDriveSelectedFolderId('all');
              setDriveSelectedFolderName('Meu Drive');
            }
          }
        })
        .catch(() => {});
    }

    if (!pchdStatus) {
      void fetchPcHdStatus();
    }

    if (!savedLocalHandle) {
      void loadSavedLocalDirectoryHandle().then((handle) => {
        if (!handle) return;
        setSavedLocalHandle(handle);
        setLocalFolderName(handle.name);
      });
    }
  }, [
    ownerAuthenticated,
    activeSource,
    sourcesOpen,
    driveFolders.length,
    driveSelectedFolderId,
    pchdStatus,
    savedLocalHandle,
    fetchPcHdStatus,
  ]);

  const handleUnifiedOwnerSignIn = useCallback(async () => {
    setIsConnectingDrive(true);
    setOwnerAuthError(null);
    setCatalogError(null);
    try {
      const { user, accessToken, driveSessionId: sid, hasFfmpeg, ownerProfile } =
        await googleDriveSignIn();
      if (hasFfmpeg !== undefined) setServerHasFfmpeg(Boolean(hasFfmpeg));
      void bootstrapOwnerLibraries(accessToken, sid, {
        email: ownerProfile.email || user?.email,
        displayName: ownerProfile.displayName || user?.displayName,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Não foi possível entrar com sua conta Google.';
      if (msg === 'REDIRECTING_TO_GOOGLE') {
        return;
      }
      if (!msg.includes('popup-closed-by-user')) {
        setOwnerAuthError(msg);
      }
    } finally {
      setIsConnectingDrive(false);
    }
  }, [bootstrapOwnerLibraries]);

  const handleTvPaired = useCallback(
    (payload: TvPairedPayload) => {
      setPairedOwnerSession(payload.accessToken, payload.ownerToken);
      setOwnerAuthError(null);
      setCatalogError(null);
      if (payload.hasFfmpeg !== undefined) setServerHasFfmpeg(Boolean(payload.hasFfmpeg));
      void bootstrapOwnerLibraries(
        payload.accessToken,
        payload.driveSessionId,
        {
          email: payload.user.email,
          displayName: payload.user.displayName,
        },
        payload.pinnedConfig
      );
    },
    [bootstrapOwnerLibraries]
  );

  const handleClearPairParam = useCallback(() => {
    setPairIdParam(null);
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('pair');
      window.history.replaceState({}, '', url.pathname + url.search + url.hash);
    } catch {
      // ignore history errors
    }
  }, []);

  // Keep auth listener synced & check redirect OAuth result on mount
  useEffect(() => {
    let active = true;
    void completeRedirectSignIn()
      .then((res) => {
        if (!active || !res) return;
        if (res.hasFfmpeg !== undefined) setServerHasFfmpeg(Boolean(res.hasFfmpeg));
        bootstrapOwnerLibraries(res.accessToken, res.driveSessionId, {
          email: res.ownerProfile.email || res.user?.email,
          displayName: res.ownerProfile.displayName || res.user?.displayName,
        });
      })
      .catch((err) => {
        if (!active) return;
        const msg = err instanceof Error ? err.message : 'Não foi possível concluir o login Google.';
        setOwnerAuthError(msg);
      });

    const unsubGoogle = initGoogleAuth(
      (user) => {
        setOwnerAuthenticated(true);
        setDriveAuthenticated(true);
        setDriveUserEmail(user.email || user.displayName || null);
      },
      () => {
        setOwnerAuthenticated(false);
        setDriveAuthenticated(false);
        setDriveSessionId(null);
      }
    );

    return () => {
      active = false;
      unsubGoogle();
    };
  }, [bootstrapOwnerLibraries]);

  const handleTelegramConnected = async (
    newToken: string | null,
    meta?: {
      sessionString?: string;
      activeChannel?: { id: string; title: string; username?: string | null } | null;
    }
  ) => {
    setTelegramToken(newToken);
    const status = await fetchTelegramStatus(newToken);
    const ch = meta?.activeChannel || status?.activeChannel || null;
    if (meta?.sessionString || ch) {
      const channelRef = ch ? (ch.username ? `@${ch.username}` : ch.id) : undefined;
      void saveOwnerCloudConfig({
        ...(meta?.sessionString ? { tgSession: meta.sessionString } : {}),
        ...(ch && channelRef ? { tgChannelId: channelRef, tgChannelTitle: ch.title } : {}),
      }).catch(() => {});
    }
    await loadTelegramCatalog(true, newToken);
    setActiveSource('telegram');
    setActiveSection('home');
    setSourcesOpen(false);
  };

  const handleTelegramLogout = async () => {
    const headers = getOwnerAuthHeaders(
      telegramToken ? { Authorization: `Bearer ${telegramToken}` } : undefined
    );
    await fetch('/api/telegram/auth/logout', { method: 'POST', headers });
    setTelegramToken(null);
    setTgMovies([]);
    setTgSeries([]);
    setTgStreamTokens({});
    void saveOwnerCloudConfig({ tgSession: '' }).catch(() => {});
    await fetchTelegramStatus(null);
    if (activeSource === 'telegram') {
      setActiveSource(null);
    }
  };

  const handleSelectChannel = async (channelRefOrId: string) => {
    const cleanRef = channelRefOrId.trim();
    if (!cleanRef) return;
    const headers = getOwnerAuthHeaders({
      'Content-Type': 'application/json',
      ...(telegramToken ? { Authorization: `Bearer ${telegramToken}` } : {}),
    });
    const res = await fetch('/api/telegram/channel', {
      method: 'POST',
      headers,
      body: JSON.stringify({ channelRef: cleanRef, channelId: cleanRef }),
    });
    const data = (await res.json()) as {
      error?: string;
      activeChannel?: { id: string; title: string; username?: string | null; isPublic?: boolean } | null;
    };
    if (!res.ok) {
      throw new Error(data.error || 'Não foi possível localizar esse canal público no Telegram.');
    }
    if (data.activeChannel) {
      const savedRef = data.activeChannel.username
        ? `@${data.activeChannel.username}`
        : data.activeChannel.id;
      void saveOwnerCloudConfig({
        tgChannelId: savedRef,
        tgChannelTitle: data.activeChannel.title,
      }).catch(() => {});
    }
    await fetchTelegramStatus();
    await loadTelegramCatalog(true);
  };

  const handleSyncFixedChannel = async () => {
    setInlineChannelLoading(true);
    setInlineChannelError(null);
    try {
      await handleSelectChannel('@lanoflix');
    } catch (err) {
      setInlineChannelError(
        err instanceof Error ? err.message : 'Não foi possível sincronizar o canal @lanoflix.'
      );
    } finally {
      setInlineChannelLoading(false);
    }
  };

  // ---------------------------------------------------------------------------
  // Active Source Catalog + Separation into Filmes / Séries / Kids
  // ---------------------------------------------------------------------------
  const sourceMovies = useMemo(() => {
    if (activeSource === 'telegram') return tgMovies;
    if (activeSource === 'gdrive') return driveMovies;
    if (activeSource === 'pchd') return pchdMovies;
    if (activeSource === 'local') return localMovies;
    return [];
  }, [activeSource, tgMovies, driveMovies, pchdMovies, localMovies]);

  const sourceSeries = useMemo(() => {
    if (activeSource === 'telegram') return tgSeries;
    if (activeSource === 'gdrive') return driveSeries;
    if (activeSource === 'pchd') return pchdSeries;
    if (activeSource === 'local') return localSeries;
    return [];
  }, [activeSource, tgSeries, driveSeries, pchdSeries, localSeries]);

  const activeStreamTokens = useMemo(() => {
    if (activeSource === 'gdrive') return driveStreamTokens;
    if (activeSource === 'pchd') return pchdStreamTokens;
    return tgStreamTokens;
  }, [activeSource, driveStreamTokens, pchdStreamTokens, tgStreamTokens]);

  const allSourceCatalog: CatalogItem[] = useMemo(
    () => [...sourceMovies, ...sourceSeries],
    [sourceMovies, sourceSeries]
  );

  // Separate Kids (animations, family, /KIDS folders) from general Movies & Series
  const regularMovies = useMemo(() => sourceMovies.filter((m) => !isKidsItem(m)), [sourceMovies]);
  const regularSeries = useMemo(() => sourceSeries.filter((s) => !isKidsItem(s)), [sourceSeries]);
  const kidsMovies = useMemo(() => sourceMovies.filter((m) => isKidsItem(m)), [sourceMovies]);
  const kidsSeries = useMemo(() => sourceSeries.filter((s) => isKidsItem(s)), [sourceSeries]);
  const allKidsItems: CatalogItem[] = useMemo(
    () => [...kidsMovies, ...kidsSeries],
    [kidsMovies, kidsSeries]
  );

  // Search filtering
  const query = searchQuery.trim().toLowerCase();
  const matchesQuery = useCallback(
    (item: CatalogItem) =>
      !query ||
      item.title.toLowerCase().includes(query) ||
      item.folderPath.toLowerCase().includes(query) ||
      item.genres.some((g) => g.toLowerCase().includes(query)),
    [query]
  );

  const filteredMovies = useMemo(() => regularMovies.filter(matchesQuery), [regularMovies, matchesQuery]);
  const filteredSeries = useMemo(() => regularSeries.filter(matchesQuery), [regularSeries, matchesQuery]);
  const filteredKidsMovies = useMemo(() => kidsMovies.filter(matchesQuery), [kidsMovies, matchesQuery]);
  const filteredKidsSeries = useMemo(() => kidsSeries.filter(matchesQuery), [kidsSeries, matchesQuery]);
  const filteredKids = useMemo(() => allKidsItems.filter(matchesQuery), [allKidsItems, matchesQuery]);

  const myListItems = useMemo(
    () => allSourceCatalog.filter((item) => myList.includes(item.id)),
    [allSourceCatalog, myList]
  );

  // Continue watching entries belonging to the active library
  const continueWatching = useMemo(() => {
    const fileMap = new Map<string, { file: MediaFileItem; item: CatalogItem; epLabel?: string }>();
    for (const m of sourceMovies) {
      fileMap.set(m.file.id, { file: m.file, item: m });
    }
    for (const s of sourceSeries) {
      for (const season of s.seasons) {
        for (const ep of season.episodes) {
          fileMap.set(ep.file.id, {
            file: ep.file,
            item: s,
            epLabel: `T${String(ep.seasonNumber).padStart(2, '0')}E${String(ep.episodeNumber).padStart(2, '0')} · ${ep.title}`,
          });
        }
      }
    }

    return Object.values(watchProgress)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((entry) => {
        const match = fileMap.get(entry.mediaId);
        return match ? { entry, ...match } : null;
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x))
      .slice(0, 12);
  }, [sourceMovies, sourceSeries, watchProgress]);

  const topFeaturedItems = useMemo(() => {
    const pool =
      activeSection === 'movies'
        ? regularMovies
        : activeSection === 'series'
          ? regularSeries
          : activeSection === 'kids'
            ? allKidsItems
            : allSourceCatalog;

    if (pool.length === 0) return [];

    return [...pool]
      .sort((a, b) => {
        const ratingDiff = (b.rating ?? 0) - (a.rating ?? 0);
        if (Math.abs(ratingDiff) > 0.05) return ratingDiff;
        const backdropDiff = Number(Boolean(b.backdropUrl)) - Number(Boolean(a.backdropUrl));
        if (backdropDiff !== 0) return backdropDiff;
        const overviewDiff = Number(Boolean(b.overview)) - Number(Boolean(a.overview));
        if (overviewDiff !== 0) return overviewDiff;
        return (b.year ?? 0) - (a.year ?? 0);
      })
      .slice(0, 5);
  }, [activeSection, regularMovies, regularSeries, allKidsItems, allSourceCatalog]);

  const topTenItems = useMemo(() => {
    if (allSourceCatalog.length === 0) return [];
    return [...allSourceCatalog]
      .sort((a, b) => {
        const ratingDiff = (b.rating ?? 0) - (a.rating ?? 0);
        if (Math.abs(ratingDiff) > 0.05) return ratingDiff;
        const posterDiff = Number(Boolean(b.posterUrl)) - Number(Boolean(a.posterUrl));
        if (posterDiff !== 0) return posterDiff;
        return (b.year ?? 0) - (a.year ?? 0);
      })
      .slice(0, 10);
  }, [allSourceCatalog]);

  const genreShelves = useMemo(() => {
    const map = new Map<string, CatalogItem[]>();
    for (const item of allSourceCatalog) {
      if (isKidsItem(item)) continue;
      for (const rawGenre of item.genres) {
        const genre = rawGenre.trim();
        if (!genre) continue;
        const list = map.get(genre) ?? [];
        list.push(item);
        map.set(genre, list);
      }
    }
    return [...map.entries()]
      .filter(([, items]) => items.length >= 3)
      .sort((a, b) => b[1].length - a[1].length)
      .slice(0, 5)
      .map(([genre, items]) => ({ genre, items: items.slice(0, 18) }));
  }, [allSourceCatalog]);

  const handlePlay = (file: MediaFileItem, catalogItem: CatalogItem, episodeLabel?: string) => {
    setSelectedItem(null);
    setPlayback({ file, catalogItem, episodeLabel });
  };

  const nextEpisodeInfo = useMemo(() => {
    if (!playback || playback.catalogItem.kind !== 'series') return null;
    const flatEps = playback.catalogItem.seasons.flatMap((s) => s.episodes);
    const idx = flatEps.findIndex((e) => e.file.id === playback.file.id);
    if (idx < 0 || idx >= flatEps.length - 1) return null;
    const next = flatEps[idx + 1];
    return {
      file: next.file,
      label: `T${String(next.seasonNumber).padStart(2, '0')}E${String(next.episodeNumber).padStart(2, '0')}`,
      fullLabel: `T${String(next.seasonNumber).padStart(2, '0')}E${String(next.episodeNumber).padStart(2, '0')} · ${next.title}`,
    };
  }, [playback]);

  const handleToggleMyList = (catalogId: string) => {
    const next = toggleMyListId(catalogId);
    setMyList(next);
    void saveOwnerCloudConfig({ myList: next }).catch(() => {});
  };

  const handleSetCustomCover = (catalogId: string, dataUrl: string) => {
    setCustomCovers(saveCustomCover(catalogId, dataUrl));
  };

  const renderCard = (item: CatalogItem) => {
    const poster = customCovers[item.id] || item.posterUrl;
    const subtitle =
      item.kind === 'movie'
        ? [item.year, item.quality, item.audioLabel].filter(Boolean).join(' · ')
        : [
            item.year,
            `${item.seasons.length} ${item.seasons.length === 1 ? 'temp.' : 'temps.'}`,
            `${item.totalEpisodes} ep.`,
          ]
            .filter(Boolean)
            .join(' · ');

    return (
      <button
        key={item.id}
        type="button"
        onClick={() => setSelectedItem(item)}
        className="group flex flex-col text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white rounded-xl"
      >
        <div className="relative aspect-[2/3] w-full overflow-hidden rounded-lg border border-white/[0.08] bg-[#14141A] transition-transform duration-200 ease-out group-hover:scale-[1.04] group-hover:border-white/25 group-hover:shadow-[0_12px_32px_rgba(0,0,0,0.65)]">
          <PosterArtwork
            src={poster}
            title={item.title}
            year={item.year}
            kind={item.kind}
            subtitle={item.kind === 'movie' ? item.quality || item.audioLabel : `${item.totalEpisodes} episódios`}
          />
          <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/80 via-transparent to-transparent opacity-0 transition-opacity duration-200 group-hover:opacity-100" />
          <div className="pointer-events-none absolute bottom-3 right-3 flex h-10 w-10 items-center justify-center rounded-full bg-[#E50914] text-white opacity-0 shadow-lg transition-all duration-200 group-hover:opacity-100">
            <Play className="h-4 w-4 fill-current" />
          </div>
        </div>

        <h3 className="mt-2.5 text-sm font-medium text-zinc-100 line-clamp-1 group-hover:text-white">
          {item.title}
        </h3>
        {subtitle ? (
          <p className="mt-0.5 text-xs text-zinc-400 truncate font-mono tabular-nums">
            {subtitle}
          </p>
        ) : null}
      </button>
    );
  };

  const renderTopTenCard = (item: CatalogItem, rank: number) => {
    const poster = customCovers[item.id] || item.posterUrl;
    return (
      <button
        key={item.id}
        type="button"
        onClick={() => setSelectedItem(item)}
        className="group relative flex shrink-0 items-end text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white rounded-xl pl-9 sm:pl-11"
      >
        <span
          aria-hidden="true"
          className="pointer-events-none select-none absolute left-0 bottom-4 z-0 font-display text-[112px] sm:text-[132px] font-black leading-[0.78] tracking-tighter text-[#0D0D12] [-webkit-text-stroke:2.5px_rgba(255,255,255,0.42)] group-hover:[-webkit-text-stroke:2.5px_#E50914] transition-all duration-200"
        >
          {rank}
        </span>
        <div className="relative z-10 w-36 sm:w-40">
          <div className="relative aspect-[2/3] w-full overflow-hidden rounded-lg border border-white/[0.1] bg-[#14141A] shadow-[0_12px_28px_rgba(0,0,0,0.7)] transition-transform duration-200 ease-out group-hover:scale-[1.04] group-hover:border-white/30">
            <PosterArtwork
              src={poster}
              title={item.title}
              year={item.year}
              kind={item.kind}
              subtitle={item.kind === 'movie' ? item.quality || item.audioLabel : `${item.totalEpisodes} ep.`}
            />
            <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/75 via-transparent to-transparent opacity-0 transition-opacity duration-200 group-hover:opacity-100" />
            <div className="pointer-events-none absolute bottom-2.5 right-2.5 flex h-9 w-9 items-center justify-center rounded-full bg-[#E50914] text-white opacity-0 shadow-lg transition-all duration-200 group-hover:opacity-100">
              <Play className="h-3.5 w-3.5 fill-current" />
            </div>
          </div>
          <h3 className="mt-2 text-xs font-medium text-zinc-200 line-clamp-1 group-hover:text-white">
            {item.title}
          </h3>
        </div>
      </button>
    );
  };

  const activeSourceLabel =
    activeSource === 'telegram'
      ? telegramStatus?.activeChannel?.username
        ? `@${telegramStatus.activeChannel.username}`
        : '@lanoflix'
      : activeSource === 'gdrive'
        ? driveSelectedFolderName ||
          driveFolders.find((f) => f.id === driveSelectedFolderId)?.name ||
          'Google Drive'
        : activeSource === 'pchd'
          ? pchdStatus?.folderName || 'HD do PC'
          : localFolderName || 'HD Local';

  const isActiveSourceLoading =
    (activeSource === 'telegram' && isScanningTelegram) ||
    (activeSource === 'gdrive' && isScanningDrive) ||
    (activeSource === 'pchd' && isScanningPcHd) ||
    (activeSource === 'local' && isScanningLocal);

  // Single private owner access gate at entrance
  if (!ownerAuthenticated) {
    return (
      <OwnerGate
        loading={isConnectingDrive}
        error={ownerAuthError}
        pairIdParam={pairIdParam}
        onSignIn={handleUnifiedOwnerSignIn}
        onTvPaired={handleTvPaired}
        onClearPairParam={handleClearPairParam}
      />
    );
  }

  return (
    <div className="min-h-screen bg-[#070709] text-[#F4F4F5] flex flex-col">
      <TopBar
        activeSource={activeSource}
        activeSection={activeSection}
        ownerEmail={driveUserEmail}
        onSelectSection={setActiveSection}
        onReturnToHub={() => {
          setActiveSource(null);
          setSearchQuery('');
        }}
        onOpenSources={() => {
          setSourceModalTab(activeSource || 'telegram');
          setSourcesOpen(true);
        }}
        onOwnerLogout={handleGoogleDriveLogout}
      />

      {/* Hidden webkitdirectory fallback input for browsers without showDirectoryPicker */}
      <input
        ref={fallbackFolderInputRef}
        type="file"
        multiple
        webkitdirectory=""
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            handlePickFallbackLocalFiles(e.target.files);
            e.target.value = '';
          }
        }}
        className="hidden"
      />

      <main className="flex-1">
        {catalogError ? (
          <div className="mx-auto max-w-[1440px] px-6 pt-4 md:px-10">
            <div className="flex items-center justify-between gap-4 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-200">
              <span>{catalogError}</span>
              <button
                type="button"
                onClick={() => setCatalogError(null)}
                aria-label="Dispensar aviso"
                className="text-red-200/70 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>
        ) : null}

        {/* INITIAL SOURCE CHOOSER HUB */}
        {!activeSource ? (
          <SourceHub
            ownerDisplayName={ownerDisplayName}
            ownerEmail={driveUserEmail}
            telegramStatus={telegramStatus}
            tgCount={tgMovies.length + tgSeries.length}
            tgTotalBytes={
              tgMovies.reduce((a, b) => a + b.totalSize, 0) +
              tgSeries.reduce((a, b) => a + b.totalSize, 0)
            }
            isScanningTelegram={isScanningTelegram}
            onEnterTelegram={() => {
              setActiveSource('telegram');
              setActiveSection('home');
              if (tgMovies.length === 0 && tgSeries.length === 0) {
                loadTelegramCatalog(false);
              }
            }}
            onConfigureTelegram={() => {
              setSourceModalTab('telegram');
              setSourcesOpen(true);
            }}
            driveFolders={driveFolders}
            driveSelectedFolderId={driveSelectedFolderId}
            driveSelectedFolderName={driveSelectedFolderName}
            driveCount={driveMovies.length + driveSeries.length}
            driveTotalBytes={driveStats?.totalBytes ?? 0}
            isScanningDrive={isScanningDrive}
            onSelectDriveFolder={(id) => handleSelectDriveFolder(id, { autoEnter: false })}
            onEnterDrive={() => {
              setActiveSource('gdrive');
              setActiveSection('home');
              if (driveMovies.length === 0 && driveSeries.length === 0 && driveSelectedFolderId) {
                void handleSelectDriveFolder(driveSelectedFolderId, { autoEnter: false });
              }
            }}
            pchdStatus={pchdStatus}
            pchdCount={pchdMovies.length + pchdSeries.length}
            pchdTotalBytes={pchdStats?.totalBytes ?? pchdStatus?.totalBytes ?? 0}
            isScanningPcHd={isScanningPcHd}
            onEnterPcHd={() => {
              setActiveSource('pchd');
              setActiveSection('home');
              if (pchdMovies.length === 0 && pchdSeries.length === 0) {
                void loadPcHdCatalog(false, false);
              }
            }}
            onConfigurePcHd={() => {
              setSourceModalTab('pchd');
              setSourcesOpen(true);
            }}
            localFolderName={localFolderName}
            savedLocalFolderName={savedLocalHandle?.name ?? null}
            localCount={localMovies.length + localSeries.length}
            localTotalBytes={localStats?.totalBytes ?? 0}
            isScanningLocal={isScanningLocal}
            onOpenLocalFolder={handleOpenLocalFolder}
            onReconnectSavedLocal={handleReconnectSavedLocal}
            onEnterLocal={() => {
              setActiveSource('local');
              setActiveSection('home');
            }}
          />
        ) : isActiveSourceLoading && allSourceCatalog.length === 0 ? (
          <div className="flex min-h-[70vh] flex-col items-center justify-center gap-4 px-6 text-center">
            <Loader2 className="h-10 w-10 animate-spin text-[#E50914]" />
            <div className="space-y-1">
              <p className="font-display text-lg font-semibold text-white">
                Carregando {activeSourceLabel}...
              </p>
              <p className="text-sm text-zinc-400">
                Organizando filmes, séries, Kids e buscando capas em português.
              </p>
            </div>
          </div>
        ) : allSourceCatalog.length === 0 ? (
          activeSource === 'telegram' && !telegramStatus?.authenticated ? (
            <div className="mx-auto flex min-h-[72vh] max-w-xl flex-col items-center justify-center px-6 text-center">
              <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-[#E50914]/15 text-[#E50914]">
                <Send className="h-7 w-7" />
              </div>
              <h2 className="mt-5 font-display text-2xl sm:text-3xl font-bold text-white [text-wrap:balance]">
                Conecte o Telegram para abrir @lanoflix
              </h2>
              <p className="mt-2.5 text-sm leading-relaxed text-zinc-400">
                O canal público <span className="font-mono text-zinc-100">t.me/lanoflix</span> já
                está fixo na plataforma. Faça login rápido pelo QR Code do Telegram uma única vez
                para carregar seus filmes e séries com capas e transmissão fluida.
              </p>
              <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => {
                    setSourceModalTab('telegram');
                    setSourcesOpen(true);
                  }}
                  className="inline-flex items-center gap-2 rounded-md bg-[#E50914] px-6 py-3 text-sm font-semibold text-white transition-colors hover:bg-[#C11119] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                >
                  <Send className="h-4 w-4" />
                  Conectar Telegram (QR Code)
                </button>
                <button
                  type="button"
                  onClick={() => setActiveSource(null)}
                  className="rounded-md border border-white/15 px-5 py-3 text-sm text-zinc-200 transition-colors hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                >
                  Escolher outra biblioteca
                </button>
              </div>
            </div>
          ) : activeSource === 'telegram' ? (
            <div className="mx-auto flex min-h-[72vh] max-w-xl flex-col items-center justify-center px-6 text-center">
              <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-[#E50914]/15 text-[#E50914]">
                <Send className="h-7 w-7" />
              </div>
              <h2 className="mt-5 font-display text-2xl font-bold text-white [text-wrap:balance]">
                Canal fixo @lanoflix sem vídeos indexados ainda
              </h2>
              <p className="mt-2 text-sm text-zinc-400">
                A plataforma está fixada em{' '}
                <span className="font-mono text-zinc-100">https://t.me/lanoflix</span>. Clique
                abaixo para sincronizar novamente os filmes e séries publicados no canal.
              </p>

              <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={handleSyncFixedChannel}
                  disabled={inlineChannelLoading || isScanningTelegram}
                  className="inline-flex items-center justify-center gap-2 rounded-md bg-[#E50914] px-6 py-3 text-sm font-semibold text-white transition-colors hover:bg-[#C11119] disabled:opacity-50"
                >
                  {inlineChannelLoading || isScanningTelegram ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <RefreshCw className="h-4 w-4" />
                  )}
                  Sincronizar @lanoflix
                </button>
                <button
                  type="button"
                  onClick={() => setActiveSource(null)}
                  className="rounded-md border border-white/15 px-5 py-3 text-sm text-zinc-200 hover:bg-white/10"
                >
                  Escolher outra biblioteca
                </button>
              </div>

              {inlineChannelError ? (
                <p className="mt-3 text-xs text-red-400">{inlineChannelError}</p>
              ) : null}
            </div>
          ) : (
            <div className="flex min-h-[65vh] flex-col items-center justify-center gap-4 px-6 text-center">
              <p className="font-display text-xl font-semibold text-white">
                Nenhum vídeo encontrado em {activeSourceLabel}
              </p>
              <p className="max-w-md text-sm text-zinc-400">
                Verifique se a pasta ou canal escolhido contém arquivos de vídeo (.mkv, .mp4, .avi) ou
                troque de biblioteca.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setActiveSource(null)}
                  className="rounded-md bg-[#E50914] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#C11119]"
                >
                  Escolher outra biblioteca
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSourceModalTab(activeSource);
                    setSourcesOpen(true);
                  }}
                  className="rounded-md border border-white/15 px-5 py-2.5 text-sm text-zinc-200 hover:bg-white/10"
                >
                  Configurar {activeSourceLabel}
                </button>
              </div>
            </div>
          )
        ) : (
          <>
            {/* TOP 5 ROTATING HERO SHOWCASE (Home, Filmes, Séries & Kids when not searching) */}
            {activeSection !== 'mylist' && !query && topFeaturedItems.length > 0 ? (
              <HeroShowcase
                items={topFeaturedItems}
                sourceLabel={activeSourceLabel}
                customCovers={customCovers}
                paused={Boolean(selectedItem || playback || sourcesOpen)}
                onPlay={handlePlay}
                onSelectDetails={setSelectedItem}
              />
            ) : null}

            {/* WORKSPACE TOOLBAR (Search + Library Summary + Refresh) */}
            <section className="mx-auto max-w-[1440px] px-6 pt-6 md:px-10">
              <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="relative w-full sm:max-w-md">
                  <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" />
                  <input
                    type="search"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Buscar filmes, séries, Kids ou gêneros..."
                    className="w-full rounded-lg border border-white/10 bg-[#111116] py-2.5 pl-10 pr-4 text-sm text-white placeholder:text-zinc-500 focus:border-[#E50914] focus:outline-none"
                  />
                </div>

                <div className="flex flex-wrap items-center gap-4 text-xs text-zinc-400">
                  <span className="font-mono tabular-nums">
                    {regularMovies.length} filmes · {regularSeries.length} séries ·{' '}
                    {allKidsItems.length} kids ·{' '}
                    {formatBytes(allSourceCatalog.reduce((acc, c) => acc + c.totalSize, 0))}
                  </span>
                  {activeSource === 'telegram' ? (
                    <div className="flex items-center gap-3">
                      <span className="font-mono text-zinc-300">@lanoflix</span>
                      <button
                        type="button"
                        onClick={() => loadTelegramCatalog(true)}
                        disabled={isScanningTelegram}
                        className="inline-flex items-center gap-1.5 text-zinc-300 hover:text-white transition-colors disabled:opacity-50"
                      >
                        <RefreshCw
                          className={`h-3.5 w-3.5 ${isScanningTelegram ? 'animate-spin' : ''}`}
                        />
                        Atualizar
                      </button>
                    </div>
                  ) : activeSource === 'gdrive' && driveSelectedFolderId ? (
                    <button
                      type="button"
                      onClick={() => handleSelectDriveFolder(driveSelectedFolderId)}
                      disabled={isScanningDrive}
                      className="inline-flex items-center gap-1.5 text-zinc-300 hover:text-white transition-colors disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 ${isScanningDrive ? 'animate-spin' : ''}`}
                      />
                      Atualizar
                    </button>
                  ) : activeSource === 'pchd' ? (
                    <button
                      type="button"
                      onClick={() => loadPcHdCatalog(true, false)}
                      disabled={isScanningPcHd}
                      className="inline-flex items-center gap-1.5 text-zinc-300 hover:text-white transition-colors disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 ${isScanningPcHd ? 'animate-spin' : ''}`}
                      />
                      Atualizar HD
                    </button>
                  ) : activeSource === 'local' && savedLocalHandle ? (
                    <button
                      type="button"
                      onClick={() => runScanLocalHandle(savedLocalHandle, false)}
                      disabled={isScanningLocal}
                      className="inline-flex items-center gap-1.5 text-zinc-300 hover:text-white transition-colors disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 ${isScanningLocal ? 'animate-spin' : ''}`}
                      />
                      Reescanear HD
                    </button>
                  ) : null}
                </div>
              </div>
            </section>

            {/* CATALOG SECTIONS */}
            <div className="mx-auto max-w-[1440px] space-y-11 px-6 py-8 md:px-10">
              {/* NETFLIX-STYLE HORIZONTAL HOME CAROUSELS */}
              {activeSection === 'home' && !query ? (
                <>
                  {/* 1. CONTINUE WATCHING */}
                  {continueWatching.length > 0 ? (
                    <section className="space-y-3.5">
                      <h2 className="font-display text-xl font-semibold text-white">
                        Continuar assistindo
                      </h2>
                      <FluidShelf>
                        {continueWatching.map(({ entry, file, item, epLabel }) => {
                          const pct =
                            entry.duration > 0
                              ? Math.min(100, (entry.currentTime / entry.duration) * 100)
                              : 0;
                          const thumb = item.backdropUrl || customCovers[item.id] || item.posterUrl;
                          return (
                            <button
                              key={entry.mediaId}
                              type="button"
                              onClick={() => handlePlay(file, item, epLabel)}
                              className="group relative w-72 shrink-0 overflow-hidden rounded-lg border border-white/[0.08] bg-[#13131A] text-left transition-transform duration-200 hover:scale-[1.03] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                            >
                              <div className="relative aspect-video w-full overflow-hidden bg-[#0A0A0E]">
                                <PosterArtwork
                                  src={thumb}
                                  title={item.title}
                                  year={item.year}
                                  kind={item.kind}
                                  aspect="backdrop"
                                />
                                <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-transparent to-transparent" />
                                <div className="absolute bottom-2.5 right-2.5 flex h-9 w-9 items-center justify-center rounded-full bg-[#E50914] text-white shadow-lg">
                                  <Play className="h-4 w-4 fill-current" />
                                </div>
                              </div>
                              <div className="h-1 w-full bg-white/15">
                                <div className="h-full bg-[#E50914]" style={{ width: `${pct}%` }} />
                              </div>
                              <div className="p-3.5">
                                <p className="text-sm font-medium text-white truncate">{item.title}</p>
                                <p className="mt-0.5 text-xs text-zinc-400 truncate font-mono tabular-nums">
                                  {epLabel ? `${epLabel} · ` : ''}
                                  {formatDuration(entry.currentTime)}
                                  {entry.duration > 0 ? ` / ${formatDuration(entry.duration)}` : ''}
                                </p>
                              </div>
                            </button>
                          );
                        })}
                      </FluidShelf>
                    </section>
                  ) : null}

                  {/* 2. TOP 10 RANKED ROW */}
                  {topTenItems.length >= 3 ? (
                    <section className="space-y-3.5">
                      <div className="flex items-baseline justify-between gap-4">
                        <h2 className="font-display text-xl font-semibold text-white">
                          Top 10 em {activeSourceLabel}
                        </h2>
                      </div>
                      <FluidShelf className="gap-5 py-2">
                        {topTenItems.map((item, idx) => renderTopTenCard(item, idx + 1))}
                      </FluidShelf>
                    </section>
                  ) : null}

                  {/* 3. MOVIES CAROUSEL */}
                  {regularMovies.length > 0 ? (
                    <section className="space-y-3.5">
                      <div className="flex items-baseline justify-between gap-4">
                        <h2 className="font-display text-xl font-semibold text-white">
                          Filmes em destaque
                        </h2>
                        <button
                          type="button"
                          onClick={() => setActiveSection('movies')}
                          className="text-xs font-medium text-zinc-400 hover:text-white transition-colors"
                        >
                          Ver todos ({regularMovies.length})
                        </button>
                      </div>
                      <FluidShelf>
                        {regularMovies.slice(0, 24).map((movie) => (
                          <div key={movie.id} className="w-40 sm:w-44 shrink-0">
                            {renderCard(movie)}
                          </div>
                        ))}
                      </FluidShelf>
                    </section>
                  ) : null}

                  {/* 4. SERIES CAROUSEL */}
                  {regularSeries.length > 0 ? (
                    <section className="space-y-3.5">
                      <div className="flex items-baseline justify-between gap-4">
                        <h2 className="font-display text-xl font-semibold text-white">
                          Séries para maratonar
                        </h2>
                        <button
                          type="button"
                          onClick={() => setActiveSection('series')}
                          className="text-xs font-medium text-zinc-400 hover:text-white transition-colors"
                        >
                          Ver todas ({regularSeries.length})
                        </button>
                      </div>
                      <FluidShelf>
                        {regularSeries.slice(0, 24).map((s) => (
                          <div key={s.id} className="w-40 sm:w-44 shrink-0">
                            {renderCard(s)}
                          </div>
                        ))}
                      </FluidShelf>
                    </section>
                  ) : null}

                  {/* 5. MY LIST CAROUSEL */}
                  {myListItems.length > 0 ? (
                    <section className="space-y-3.5">
                      <div className="flex items-baseline justify-between gap-4">
                        <h2 className="font-display text-xl font-semibold text-white">Minha Lista</h2>
                        <button
                          type="button"
                          onClick={() => setActiveSection('mylist')}
                          className="text-xs font-medium text-zinc-400 hover:text-white transition-colors"
                        >
                          Ver tudo ({myListItems.length})
                        </button>
                      </div>
                      <FluidShelf>
                        {myListItems.map((item) => (
                          <div key={item.id} className="w-40 sm:w-44 shrink-0">
                            {renderCard(item)}
                          </div>
                        ))}
                      </FluidShelf>
                    </section>
                  ) : null}

                  {/* 6. DYNAMIC TMDB GENRE ROWS */}
                  {genreShelves.map(({ genre, items }) => (
                    <section key={genre} className="space-y-3.5">
                      <h2 className="font-display text-xl font-semibold text-white">{genre}</h2>
                      <FluidShelf>
                        {items.map((item) => (
                          <div key={`${genre}-${item.id}`} className="w-40 sm:w-44 shrink-0">
                            {renderCard(item)}
                          </div>
                        ))}
                      </FluidShelf>
                    </section>
                  ))}

                  {/* 7. KIDS CAROUSEL */}
                  {allKidsItems.length > 0 ? (
                    <section className="space-y-3.5">
                      <div className="flex items-baseline justify-between gap-4">
                        <div className="flex items-center gap-2">
                          <Sparkles className="h-5 w-5 text-amber-400" />
                          <h2 className="font-display text-xl font-semibold text-white">
                            Kids &amp; Animações
                          </h2>
                        </div>
                        <button
                          type="button"
                          onClick={() => setActiveSection('kids')}
                          className="text-xs font-medium text-zinc-400 hover:text-white transition-colors"
                        >
                          Ver todos ({allKidsItems.length})
                        </button>
                      </div>
                      <FluidShelf>
                        {allKidsItems.slice(0, 20).map((item) => (
                          <div key={item.id} className="w-40 sm:w-44 shrink-0">
                            {renderCard(item)}
                          </div>
                        ))}
                      </FluidShelf>
                    </section>
                  ) : null}
                </>
              ) : null}

              {/* FULL GRID VIEWS (Movies tab, Series tab, or active Search on Home) */}
              {(activeSection === 'movies' || (activeSection === 'home' && Boolean(query))) &&
              filteredMovies.length > 0 ? (
                <section className="space-y-4">
                  <div className="flex items-baseline justify-between gap-4">
                    <h2 className="font-display text-xl font-semibold text-white">Filmes</h2>
                    <span className="font-mono text-xs tabular-nums text-zinc-500">
                      {filteredMovies.length} títulos
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
                    {filteredMovies.map((movie) => renderCard(movie))}
                  </div>
                </section>
              ) : null}

              {(activeSection === 'series' || (activeSection === 'home' && Boolean(query))) &&
              filteredSeries.length > 0 ? (
                <section className="space-y-4">
                  <div className="flex items-baseline justify-between gap-4">
                    <h2 className="font-display text-xl font-semibold text-white">Séries</h2>
                    <span className="font-mono text-xs tabular-nums text-zinc-500">
                      {filteredSeries.length} títulos
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
                    {filteredSeries.map((s) => renderCard(s))}
                  </div>
                </section>
              ) : null}

              {activeSection === 'home' && Boolean(query) && filteredKids.length > 0 ? (
                <section className="space-y-4">
                  <div className="flex items-baseline justify-between gap-4">
                    <div className="flex items-center gap-2">
                      <Sparkles className="h-5 w-5 text-amber-400" />
                      <h2 className="font-display text-xl font-semibold text-white">Kids</h2>
                    </div>
                    <span className="font-mono text-xs tabular-nums text-zinc-500">
                      {filteredKids.length} títulos
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
                    {filteredKids.map((item) => renderCard(item))}
                  </div>
                </section>
              ) : null}

              {activeSection === 'kids' ? (
                <div className="space-y-10">
                  <div className="flex items-baseline justify-between gap-4">
                    <div className="flex items-center gap-2.5">
                      <Sparkles className="h-5 w-5 text-amber-400" />
                      <h2 className="font-display text-2xl font-semibold text-white">
                        Kids · Animações &amp; Infantil
                      </h2>
                    </div>
                    <span className="font-mono text-xs tabular-nums text-zinc-500">
                      {filteredKids.length} títulos
                    </span>
                  </div>

                  {filteredKids.length === 0 ? (
                    <p className="py-12 text-sm text-zinc-400">
                      Nenhum filme ou série infantil encontrado nesta biblioteca ainda. Títulos com
                      gênero Animação/Família ou dentro de uma pasta <span className="font-mono text-zinc-200">KIDS</span> aparecem aqui automaticamente.
                    </p>
                  ) : (
                    <>
                      {filteredKidsMovies.length > 0 ? (
                        <section className="space-y-4">
                          <h3 className="font-display text-lg font-medium text-zinc-200">
                            Filmes Infantis e Animações
                          </h3>
                          <div className="grid grid-cols-2 gap-5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
                            {filteredKidsMovies.map((item) => renderCard(item))}
                          </div>
                        </section>
                      ) : null}
                      {filteredKidsSeries.length > 0 ? (
                        <section className="space-y-4">
                          <h3 className="font-display text-lg font-medium text-zinc-200">
                            Séries e Desenhos
                          </h3>
                          <div className="grid grid-cols-2 gap-5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
                            {filteredKidsSeries.map((item) => renderCard(item))}
                          </div>
                        </section>
                      ) : null}
                    </>
                  )}
                </div>
              ) : null}

              {/* EMPTY MOVIES OR SERIES TAB STATE */}
              {activeSection === 'movies' && !query && filteredMovies.length === 0 ? (
                <p className="py-12 text-sm text-zinc-400">
                  Nenhum filme encontrado nesta biblioteca.
                </p>
              ) : null}
              {activeSection === 'series' && !query && filteredSeries.length === 0 ? (
                <p className="py-12 text-sm text-zinc-400">
                  Nenhuma série encontrada nesta biblioteca.
                </p>
              ) : null}

              {/* MY LIST SECTION */}
              {activeSection === 'mylist' ? (
                <section className="space-y-4">
                  <div className="flex items-baseline justify-between gap-4">
                    <h2 className="font-display text-xl font-semibold text-white">Minha Lista</h2>
                    <span className="font-mono text-xs tabular-nums text-zinc-500">
                      {myListItems.length} salvos
                    </span>
                  </div>
                  {myListItems.length > 0 ? (
                    <div className="grid grid-cols-2 gap-5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
                      {myListItems.map((item) => renderCard(item))}
                    </div>
                  ) : (
                    <p className="py-12 text-sm text-zinc-400">
                      Você ainda não adicionou filmes ou séries à sua lista. Abra qualquer título e
                      clique em &ldquo;Minha Lista&rdquo;.
                    </p>
                  )}
                </section>
              ) : null}

              {/* NO SEARCH RESULTS */}
              {query &&
              filteredMovies.length === 0 &&
              filteredSeries.length === 0 &&
              filteredKids.length === 0 ? (
                <div className="py-16 text-center space-y-2">
                  <p className="text-base font-medium text-zinc-200">
                    Nenhum resultado para &ldquo;{searchQuery}&rdquo;
                  </p>
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    className="text-sm text-[#E50914] hover:underline"
                  >
                    Limpar busca
                  </button>
                </div>
              ) : null}
            </div>
          </>
        )}
      </main>

      <footer className="border-t border-white/[0.06] py-6">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-4 px-6 text-xs text-zinc-500 md:px-10">
          <span>LANOFLIX — Catálogo pessoal de mídia</span>
          <button
            type="button"
            onClick={() => setActiveSource(null)}
            className="text-zinc-400 hover:text-white transition-colors"
          >
            Telegram · Google Drive · HD Local
          </button>
        </div>
      </footer>

      {/* MODALS */}
      <SourceModal
        open={sourcesOpen}
        initialTab={sourceModalTab}
        onClose={() => setSourcesOpen(false)}
        telegramStatus={telegramStatus}
        telegramToken={telegramToken}
        onTelegramConnected={handleTelegramConnected}
        onTelegramLogout={handleTelegramLogout}
        onSelectChannel={handleSelectChannel}
        onRefreshTelegram={() => loadTelegramCatalog(true)}
        isScanningTelegram={isScanningTelegram}
        driveAuthenticated={driveAuthenticated}
        driveUserEmail={driveUserEmail}
        driveFolders={driveFolders}
        driveSelectedFolderId={driveSelectedFolderId}
        driveStats={driveStats}
        isConnectingDrive={isConnectingDrive}
        isScanningDrive={isScanningDrive}
        onGoogleDriveSignIn={handleUnifiedOwnerSignIn}
        onGoogleDriveLogout={handleGoogleDriveLogout}
        onRenewDriveSession={handleRenewDriveSession}
        onSelectDriveFolder={(id) => handleSelectDriveFolder(id, { autoEnter: true })}
        onRefreshDrive={() =>
          driveSelectedFolderId
            ? handleSelectDriveFolder(driveSelectedFolderId, { autoEnter: false })
            : Promise.resolve()
        }
        pchdStatus={pchdStatus}
        pchdStats={pchdStats}
        isScanningPcHd={isScanningPcHd}
        onConnectPcHd={handleConnectPcHd}
        onDisconnectPcHd={handleDisconnectPcHd}
        onRefreshPcHd={() => loadPcHdCatalog(true, false)}
        localFolderName={localFolderName}
        savedLocalFolderName={savedLocalHandle?.name ?? null}
        localStats={localStats}
        onOpenLocalFolder={handleOpenLocalFolder}
        onReconnectSavedLocal={handleReconnectSavedLocal}
        onClearLocal={handleClearLocal}
        isScanningLocal={isScanningLocal}
      />

      <DetailModal
        item={selectedItem}
        customCover={selectedItem ? customCovers[selectedItem.id] : null}
        isInMyList={selectedItem ? myList.includes(selectedItem.id) : false}
        watchProgress={watchProgress}
        onClose={() => setSelectedItem(null)}
        onPlay={handlePlay}
        onToggleMyList={handleToggleMyList}
        onSetCustomCover={handleSetCustomCover}
      />

      {playback ? (
        <VideoPlayer
          file={playback.file}
          catalogItem={playback.catalogItem}
          episodeLabel={playback.episodeLabel}
          initialTime={watchProgress[playback.file.id]?.currentTime ?? 0}
          telegramToken={telegramToken}
          googleDriveToken={driveTokenVersion >= 0 ? getGoogleDriveAccessToken() : null}
          googleDriveSessionId={driveSessionId}
          onRenewDriveSession={handleRenewDriveSession}
          streamToken={activeStreamTokens[playback.file.id]}
          auxStreamTokens={activeStreamTokens}
          hasFfmpeg={serverHasFfmpeg || Boolean(telegramStatus?.hasFfmpeg)}
          onClose={() => {
            const pending = latestProgressEntryRef.current;
            if (pending) {
              setWatchProgress(saveWatchProgressEntry(pending));
              void saveCloudWatchProgress(pending).catch(() => {});
              latestProgressEntryRef.current = null;
            }
            setPlayback(null);
          }}
          onProgress={(time, dur) => {
            const now = Date.now();
            const entry: WatchProgressEntry = {
              mediaId: playback.file.id,
              catalogId: playback.catalogItem.id,
              kind: playback.catalogItem.kind,
              source: playback.file.source,
              title: playback.catalogItem.title,
              subtitle: playback.episodeLabel,
              episodeLabel: playback.episodeLabel,
              currentTime: time,
              duration: dur,
              updatedAt: now,
              posterUrl: customCovers[playback.catalogItem.id] || playback.catalogItem.posterUrl,
              backdropUrl: playback.catalogItem.backdropUrl,
            };
            latestProgressEntryRef.current = entry;

            const isFinished = dur > 30 && time / dur >= 0.95;
            const lastLocal = lastLocalProgressSyncRef.current;
            if (
              isFinished ||
              !lastLocal ||
              lastLocal.mediaId !== entry.mediaId ||
              now - lastLocal.savedAt >= 3000
            ) {
              lastLocalProgressSyncRef.current = { mediaId: entry.mediaId, savedAt: now };
              setWatchProgress(saveWatchProgressEntry(entry));
            }

            const lastCloud = lastCloudProgressSyncRef.current;
            if (
              isFinished ||
              !lastCloud ||
              lastCloud.mediaId !== entry.mediaId ||
              now - lastCloud.syncedAt >= 15000
            ) {
              lastCloudProgressSyncRef.current = { mediaId: entry.mediaId, syncedAt: now };
              void saveCloudWatchProgress(entry).catch(() => {});
            }
          }}
          nextEpisode={
            nextEpisodeInfo
              ? { file: nextEpisodeInfo.file, label: nextEpisodeInfo.label }
              : null
          }
          onPlayNextEpisode={
            nextEpisodeInfo
              ? () => {
                  const pending = latestProgressEntryRef.current;
                  if (pending) {
                    setWatchProgress(saveWatchProgressEntry(pending));
                    void saveCloudWatchProgress(pending).catch(() => {});
                    latestProgressEntryRef.current = null;
                  }
                  setPlayback({
                    file: nextEpisodeInfo.file,
                    catalogItem: playback.catalogItem,
                    episodeLabel: nextEpisodeInfo.fullLabel,
                  });
                }
              : undefined
          }
        />
      ) : null}
    </div>
  );
}
