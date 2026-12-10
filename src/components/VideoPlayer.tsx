import {
  ArrowLeft,
  Captions,
  FastForward,
  Loader2,
  Maximize,
  Minimize,
  Pause,
  Play,
  Rewind,
  SkipForward,
  Volume2,
  VolumeX,
  AudioLines,
} from './Icons.tsx';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AudioTrackInfo,
  CatalogItem,
  MediaFileItem,
  MediaProbeInfo,
} from '../types/media.ts';
import { formatDuration } from '../utils/filenameParser.ts';
import { Fmp4HlsPlayer, supportsFmp4Mse } from '../utils/fmp4HlsPlayer.ts';
import { getOwnerAuthHeaders } from '../utils/googleDrive.ts';
import { attachPauseResumeGuard, type PauseResumeGuard } from '../utils/pauseResumeGuard.ts';

interface VideoPlayerProps {
  file: MediaFileItem;
  catalogItem: CatalogItem;
  episodeLabel?: string;
  initialTime?: number;
  telegramToken: string | null;
  googleDriveToken?: string | null;
  googleDriveSessionId?: string | null;
  onRenewDriveSession?: () => Promise<boolean>;
  streamToken?: string;
  auxStreamTokens: Record<string, string>;
  hasFfmpeg: boolean;
  onClose: () => void;
  onProgress: (currentTime: number, duration: number) => void;
  nextEpisode?: {
    file: MediaFileItem;
    label: string;
  } | null;
  onPlayNextEpisode?: () => void;
}

export function VideoPlayer({
  file,
  catalogItem,
  episodeLabel,
  initialTime = 0,
  telegramToken,
  googleDriveToken,
  googleDriveSessionId,
  onRenewDriveSession,
  streamToken,
  auxStreamTokens,
  hasFfmpeg,
  onClose,
  onProgress,
  nextEpisode,
  onPlayNextEpisode,
}: VideoPlayerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const hideControlsTimer = useRef<number | null>(null);
  const probedFileIdRef = useRef<string | null>(null);

  const isCloudStream =
    file.source === 'telegram' || file.source === 'gdrive' || file.source === 'pchd';

  const [probe, setProbe] = useState<MediaProbeInfo | null>(null);
  const [probing, setProbing] = useState(isCloudStream);
  const [audioTrackIdx, setAudioTrackIdx] = useState(0);
  const [streamMode, setStreamMode] = useState<'remux' | 'direct'>(
    isCloudStream && (file.needsRemux || hasFfmpeg) ? 'remux' : 'direct'
  );
  const [seekOffset, setSeekOffset] = useState<number>(
    isCloudStream && initialTime > 5 ? Math.floor(initialTime) : 0
  );

  const [isPlaying, setIsPlaying] = useState(true);
  const [renewingDrive, setRenewingDrive] = useState(false);
  const [isBuffering, setIsBuffering] = useState(true);
  const [isMuted, setIsMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showControls, setShowControls] = useState(true);
  const [currentTime, setCurrentTime] = useState(initialTime);
  const [duration, setDuration] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [autoTriedRemux, setAutoTriedRemux] = useState(false);
  const [slowBuffering, setSlowBuffering] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [reconnectingNote, setReconnectingNote] = useState(false);
  const [forceTranscode, setForceTranscode] = useState(false);
  const [mseFallback, setMseFallback] = useState(false);
  const [activeSubId, setActiveSubId] = useState<string>('off');
  const [showAudioMenu, setShowAudioMenu] = useState(false);
  const [showSubMenu, setShowSubMenu] = useState(false);
  const [showQualityMenu, setShowQualityMenu] = useState(false);
  const [bufferedPct, setBufferedPct] = useState(0);
  const [localUrl, setLocalUrl] = useState<string | null>(null);

  const lastKnownTimeRef = useRef<number>(initialTime);
  const lastAdvanceAtRef = useRef<number>(Date.now());
  const stablePlayStartRef = useRef<number>(initialTime);
  const autoRetryCountRef = useRef<number>(0);
  const retryTimestampsRef = useRef<number[]>([]);
  const resumeDirectTimeRef = useRef<number | null>(null);
  const autoRetryTimerRef = useRef<number | null>(null);
  const bufferingDelayTimerRef = useRef<number | null>(null);
  const msePlayerRef = useRef<Fmp4HlsPlayer | null>(null);
  const pauseGuardRef = useRef<PauseResumeGuard | null>(null);

  const isRemuxActive = isCloudStream && streamMode === 'remux' && hasFfmpeg;
  const isContainerRemuxRequired =
    file.needsRemux || /\.(mkv|avi|wmv|flv|ts|m2ts|vob|mpg|mpeg)$/i.test(file.fileName);

  const scheduleBufferingIndicator = useCallback((immediate = false) => {
    if (bufferingDelayTimerRef.current) {
      window.clearTimeout(bufferingDelayTimerRef.current);
      bufferingDelayTimerRef.current = null;
    }
    if (immediate) {
      setIsBuffering(true);
      return;
    }
    bufferingDelayTimerRef.current = window.setTimeout(() => {
      bufferingDelayTimerRef.current = null;
      const v = videoRef.current;
      if (v && !v.paused && v.readyState < 3) {
        setIsBuffering(true);
      }
    }, 800);
  }, []);

  const clearBufferingIndicator = useCallback(() => {
    if (bufferingDelayTimerRef.current) {
      window.clearTimeout(bufferingDelayTimerRef.current);
      bufferingDelayTimerRef.current = null;
    }
    setIsBuffering(false);
  }, []);

  useEffect(() => {
    setAutoTriedRemux(false);
    setSessionExpired(false);
    setSlowBuffering(false);
    setRetryNonce(0);
    setReconnectingNote(false);
    setForceTranscode(false);
    setMseFallback(false);
    probedFileIdRef.current = null;
    lastKnownTimeRef.current = initialTime;
    lastAdvanceAtRef.current = Date.now();
    stablePlayStartRef.current = initialTime;
    autoRetryCountRef.current = 0;
    retryTimestampsRef.current = [];
    resumeDirectTimeRef.current = null;
    if (autoRetryTimerRef.current) {
      window.clearTimeout(autoRetryTimerRef.current);
      autoRetryTimerRef.current = null;
    }
    if (bufferingDelayTimerRef.current) {
      window.clearTimeout(bufferingDelayTimerRef.current);
      bufferingDelayTimerRef.current = null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.id, file.source]);

  useEffect(() => {
    return () => {
      if (autoRetryTimerRef.current) {
        window.clearTimeout(autoRetryTimerRef.current);
      }
      if (bufferingDelayTimerRef.current) {
        window.clearTimeout(bufferingDelayTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!isBuffering || probing || errorMsg) {
      setSlowBuffering(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setSlowBuffering(true);
    }, 18_000);
    return () => window.clearTimeout(timer);
  }, [isBuffering, probing, errorMsg, streamMode]);

  // Create/revoke object URL for local HD files
  useEffect(() => {
    if (file.source !== 'local' || !file.localFile) {
      setLocalUrl(null);
      return;
    }
    const url = URL.createObjectURL(file.localFile);
    setLocalUrl(url);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [file]);

  // Probe cloud media (Telegram or Google Drive) for exact duration & Dual Audio tracks
  useEffect(() => {
    if (!isCloudStream) {
      setProbing(false);
      return;
    }

    if (probedFileIdRef.current === file.id && !sessionExpired) {
      setProbing(false);
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    const probeTimeoutId = window.setTimeout(() => controller.abort(), 25_000);
    setProbing(true);
    setErrorMsg(null);

    const headers: Record<string, string> = getOwnerAuthHeaders();
    let probeUrl = '';
    if (file.source === 'telegram') {
      if (telegramToken) headers.Authorization = `Bearer ${telegramToken}`;
      probeUrl = `/api/telegram/probe/${encodeURIComponent(file.id)}`;
    } else if (file.source === 'gdrive') {
      if (googleDriveToken) headers.Authorization = `Bearer ${googleDriveToken}`;
      if (googleDriveSessionId) headers['X-Drive-Session'] = googleDriveSessionId;
      probeUrl = `/api/gdrive/probe/${encodeURIComponent(file.id)}`;
    } else if (file.source === 'pchd') {
      probeUrl = `/api/pchd/probe/${encodeURIComponent(file.id)}`;
    }

    fetch(probeUrl, { headers, signal: controller.signal })
      .then(async (res) => {
        if (res.status === 401 || res.status === 404) {
          const authErr = new Error('SESSION_EXPIRED');
          throw authErr;
        }
        if (!res.ok) throw new Error('Falha ao ler informações do vídeo.');
        return (await res.json()) as MediaProbeInfo;
      })
      .then((info) => {
        if (cancelled) return;
        probedFileIdRef.current = file.id;
        setProbe(info);
        if (info.duration > 0) setDuration(info.duration);
        // Prefer Portuguese audio track automatically if present
        const ptIdx = info.audioTracks.findIndex((t) =>
          /por|pt|bra|dub/i.test(`${t.language} ${t.title}`)
        );
        const preferredIdx = ptIdx >= 0 ? ptIdx : 0;
        setAudioTrackIdx(preferredIdx);
        // Smart routing:
        // - Verified 100% compatible single-track H.264 8-bit <=L4.2 + stereo AAC MP4 -> Instant Direct Range Play (0 CPU, instant seek)
        // - MKV, Dual Audio, 5.1 AC3/DTS, HEVC, 10-bit, High@L5.1, or multi-part -> Buffered HLS fMP4 with auto-copy or universal H.264 transcode
        if (info.canDirectPlay && preferredIdx === 0 && file.partsCount <= 1) {
          setStreamMode('direct');
        } else if (hasFfmpeg) {
          setStreamMode('remux');
        } else if (info.canDirectPlay) {
          setStreamMode('direct');
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        if (err instanceof Error && err.message === 'SESSION_EXPIRED') {
          setSessionExpired(true);
          setIsBuffering(false);
          setErrorMsg(
            file.source === 'gdrive'
              ? 'O acesso temporário do Google Drive expirou (limite de 1 hora do Google). Clique abaixo para renovar e continuar do ponto exato.'
              : 'Sua sessão de reprodução expirou ou o servidor foi reiniciado. Volte, atualize a biblioteca ou entre novamente com sua conta Google.'
          );
          return;
        }
        setProbe(null);
        if ((file.source === 'telegram' || file.source === 'gdrive') && hasFfmpeg) {
          setStreamMode('remux');
        } else if (!isContainerRemuxRequired && /\.(mp4|m4v|webm)$/i.test(file.fileName)) {
          setStreamMode('direct');
        } else if (hasFfmpeg) {
          setStreamMode('remux');
        }
      })
      .finally(() => {
        window.clearTimeout(probeTimeoutId);
        if (!cancelled) setProbing(false);
      });

    return () => {
      cancelled = true;
      window.clearTimeout(probeTimeoutId);
      controller.abort();
    };
  }, [
    file.id,
    file.source,
    file.fileName,
    isContainerRemuxRequired,
    isCloudStream,
    telegramToken,
    googleDriveToken,
    googleDriveSessionId,
    hasFfmpeg,
  ]);

  useEffect(() => {
    if (!probing && isCloudStream && !streamToken && !errorMsg) {
      setIsBuffering(false);
      setSessionExpired(true);
      setErrorMsg(
        'Link de reprodução indisponível para este vídeo. Atualize a biblioteca ou entre novamente com sua conta Google.'
      );
    }
  }, [probing, isCloudStream, streamToken, errorMsg]);

  const useNativeHls = useMemo(() => {
    if (typeof document === 'undefined') return false;
    const probeVideo = document.createElement('video');
    return probeVideo.canPlayType('application/vnd.apple.mpegurl') !== '';
  }, []);

  const canUseMseHls = useMemo(() => !useNativeHls && supportsFmp4Mse(), [useNativeHls]);
  const useMseHls = isRemuxActive && canUseMseHls && !mseFallback;

  const hlsPlaylistUrl = useMemo(() => {
    if (!isRemuxActive || !streamToken) return '';
    const rtQuery = retryNonce > 0 ? `?rt=${retryNonce}` : '';
    const tx = forceTranscode ? 1 : 0;
    if (file.source === 'gdrive') {
      if (!googleDriveSessionId) return '';
      return `/api/gdrive/hls/${encodeURIComponent(file.id)}/${encodeURIComponent(googleDriveSessionId)}/${encodeURIComponent(streamToken)}/${audioTrackIdx}/${seekOffset}/${tx}/index.m3u8${rtQuery}`;
    }
    if (file.source === 'pchd') {
      return `/api/pchd/hls/${encodeURIComponent(file.id)}/${encodeURIComponent(streamToken)}/${audioTrackIdx}/${seekOffset}/${tx}/index.m3u8${rtQuery}`;
    }
    return `/api/telegram/hls/${encodeURIComponent(file.id)}/${encodeURIComponent(streamToken)}/${audioTrackIdx}/${seekOffset}/${tx}/index.m3u8${rtQuery}`;
  }, [
    isRemuxActive,
    streamToken,
    retryNonce,
    forceTranscode,
    file.source,
    file.id,
    googleDriveSessionId,
    audioTrackIdx,
    seekOffset,
  ]);

  const videoSrc = useMemo(() => {
    if (file.source === 'local') return localUrl || '';
    if (!streamToken) return '';

    if (isRemuxActive && (useNativeHls || useMseHls)) {
      return hlsPlaylistUrl;
    }

    const params = new URLSearchParams({
      st: streamToken,
      mode: isRemuxActive ? 'remux' : 'direct',
    });
    if (file.source === 'gdrive' && googleDriveSessionId) {
      params.set('sid', googleDriveSessionId);
    }
    if (isRemuxActive) {
      params.set('audio', String(audioTrackIdx));
      if (seekOffset > 0) params.set('start', String(seekOffset));
      if (forceTranscode) params.set('transcode', '1');
    }
    if (retryNonce > 0) {
      params.set('rt', String(retryNonce));
    }

    const base =
      file.source === 'gdrive'
        ? `/api/gdrive/stream/${encodeURIComponent(file.id)}`
        : file.source === 'pchd'
          ? `/api/pchd/stream/${encodeURIComponent(file.id)}`
          : `/api/telegram/stream/${encodeURIComponent(file.id)}`;
    return `${base}?${params.toString()}`;
  }, [
    file.id,
    file.source,
    localUrl,
    streamToken,
    googleDriveSessionId,
    isRemuxActive,
    useNativeHls,
    useMseHls,
    hlsPlaylistUrl,
    audioTrackIdx,
    seekOffset,
    retryNonce,
    forceTranscode,
  ]);

  // Keep local/direct initial or auto-recovered resume position
  useEffect(() => {
    const v = videoRef.current;
    const targetResume = resumeDirectTimeRef.current ?? (!isRemuxActive && initialTime > 5 ? initialTime : 0);
    if (!v || isRemuxActive || targetResume <= 5) return;

    const onLoaded = () => {
      if (Number.isFinite(v.duration) && targetResume < v.duration - 10) {
        v.currentTime = targetResume;
      }
      resumeDirectTimeRef.current = null;
    };
    v.addEventListener('loadedmetadata', onLoaded, { once: true });
    return () => v.removeEventListener('loadedmetadata', onLoaded);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoSrc, isRemuxActive]);

  const scheduleHideControls = useCallback(() => {
    setShowControls(true);
    if (hideControlsTimer.current) {
      window.clearTimeout(hideControlsTimer.current);
    }
    hideControlsTimer.current = window.setTimeout(() => {
      if (!showAudioMenu && !showSubMenu && !showQualityMenu) {
        setShowControls(false);
      }
    }, 3200);
  }, [showAudioMenu, showSubMenu, showQualityMenu]);

  useEffect(() => {
    scheduleHideControls();
    return () => {
      if (hideControlsTimer.current) window.clearTimeout(hideControlsTimer.current);
    };
  }, [scheduleHideControls]);

  // Pausou -> ao retomar continua exatamente de onde parou (sem "pular" o tempo parado).
  useEffect(() => {
    if (probing || sessionExpired || !videoSrc) return;
    const v = videoRef.current;
    if (!v) return;
    const guard = attachPauseResumeGuard(v);
    pauseGuardRef.current = guard;
    return () => {
      guard.destroy();
      if (pauseGuardRef.current === guard) pauseGuardRef.current = null;
    };
  }, [probing, sessionExpired, videoSrc]);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      v.play().catch(() => {});
    } else {
      v.pause();
    }
  }, []);

  const seekTo = useCallback(
    (targetSeconds: number) => {
      pauseGuardRef.current?.cancel();
      const clamped = Math.max(0, duration > 0 ? Math.min(duration - 1, targetSeconds) : targetSeconds);
      if (isRemuxActive) {
        const localTarget = clamped - seekOffset;
        if (useMseHls && msePlayerRef.current && localTarget >= 0) {
          if (msePlayerRef.current.seekLocal(localTarget)) {
            lastAdvanceAtRef.current = Date.now();
            lastKnownTimeRef.current = clamped;
            setCurrentTime(clamped);
            return;
          }
        }
        const v = videoRef.current;
        if (v && v.buffered && v.buffered.length > 0 && localTarget >= 0) {
          for (let i = 0; i < v.buffered.length; i++) {
            if (localTarget >= v.buffered.start(i) && localTarget <= v.buffered.end(i) - 0.25) {
              v.currentTime = localTarget;
              lastAdvanceAtRef.current = Date.now();
              lastKnownTimeRef.current = clamped;
              setCurrentTime(clamped);
              return;
            }
          }
        }
        const nextOffset = Math.floor(clamped);
        lastAdvanceAtRef.current = Date.now();
        scheduleBufferingIndicator(true);
        setCurrentTime(clamped);
        if (nextOffset === seekOffset) {
          setRetryNonce((n) => n + 1);
        } else {
          setSeekOffset(nextOffset);
        }
      } else if (videoRef.current) {
        videoRef.current.currentTime = clamped;
        lastAdvanceAtRef.current = Date.now();
        lastKnownTimeRef.current = clamped;
        setCurrentTime(clamped);
      }
    },
    [duration, isRemuxActive, seekOffset, useMseHls, scheduleBufferingIndicator]
  );

  const toggleFullscreen = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const iosVideo = videoRef.current as
      | (HTMLVideoElement & { webkitEnterFullscreen?: () => void })
      | null;
    if (!document.fullscreenElement) {
      if (typeof el.requestFullscreen === 'function') {
        el.requestFullscreen().catch(() => {
          iosVideo?.webkitEnterFullscreen?.();
        });
      } else {
        iosVideo?.webkitEnterFullscreen?.();
      }
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  }, []);

  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  // Keyboard & Smart TV remote shortcuts
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      scheduleHideControls();
      if (e.key === 'Escape' || e.key === 'GoBack' || e.key === 'XF86Back') {
        if (!document.fullscreenElement) onClose();
      } else if (e.key === ' ' || e.key === 'k' || e.key === 'MediaPlayPause') {
        e.preventDefault();
        togglePlay();
      } else if (e.key === 'MediaPlay') {
        e.preventDefault();
        videoRef.current?.play().catch(() => {});
      } else if (e.key === 'MediaPause') {
        e.preventDefault();
        videoRef.current?.pause();
      } else if (e.key === 'ArrowRight' || e.key === 'MediaFastForward') {
        e.preventDefault();
        seekTo(currentTime + 15);
      } else if (e.key === 'ArrowLeft' || e.key === 'MediaRewind') {
        e.preventDefault();
        seekTo(currentTime - 15);
      } else if (e.key === 'f') {
        e.preventDefault();
        toggleFullscreen();
      } else if (e.key === 'm') {
        e.preventDefault();
        setIsMuted((prev) => {
          if (videoRef.current) videoRef.current.muted = !prev;
          return !prev;
        });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [currentTime, onClose, scheduleHideControls, seekTo, toggleFullscreen, togglePlay]);

  // Sync HTML5 text tracks when user chooses subtitle
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const tracks = v.textTracks;
    for (let i = 0; i < tracks.length; i++) {
      const sub = file.subtitles[i];
      tracks[i].mode = sub && sub.id === activeSubId ? 'showing' : 'disabled';
    }
  }, [activeSubId, file.subtitles]);

  const handleSelectAudioTrack = (track: AudioTrackInfo) => {
    setShowAudioMenu(false);
    if (track.index === audioTrackIdx && isRemuxActive) return;
    setMseFallback(false);
    scheduleBufferingIndicator(true);
    setStreamMode('remux');
    setSeekOffset(Math.floor(currentTime));
    setAudioTrackIdx(track.index);
  };

  const attemptMidStreamReconnect = useCallback(
    (allowTranscodeFallback = false) => {
      if (!isCloudStream || sessionExpired) {
        return false;
      }
      if (autoRetryTimerRef.current) {
        return true;
      }

      const now = Date.now();
      retryTimestampsRef.current = retryTimestampsRef.current.filter((t) => now - t < 60_000);
      const tooFrequent = retryTimestampsRef.current.length >= 3;
      const exhaustedRetries = autoRetryCountRef.current >= 5;
      const resumeAt = Math.max(0, Math.floor(lastKnownTimeRef.current));

      if (tooFrequent || exhaustedRetries) {
        // Only switch to software libx264 transcode on actual codec decode error (never on transient network stalls)
        if (allowTranscodeFallback && isRemuxActive && !forceTranscode) {
          retryTimestampsRef.current = [];
          autoRetryCountRef.current = 0;
          stablePlayStartRef.current = resumeAt;
          setReconnectingNote(true);
          scheduleBufferingIndicator(true);
          setErrorMsg(null);
          autoRetryTimerRef.current = window.setTimeout(() => {
            autoRetryTimerRef.current = null;
            setForceTranscode(true);
            setSeekOffset(resumeAt);
            setCurrentTime(resumeAt);
            setRetryNonce((n) => n + 1);
          }, 700);
          return true;
        }
        return false;
      }

      retryTimestampsRef.current.push(now);
      autoRetryCountRef.current += 1;
      stablePlayStartRef.current = resumeAt;
      setReconnectingNote(true);
      scheduleBufferingIndicator(true);
      setErrorMsg(null);

      autoRetryTimerRef.current = window.setTimeout(() => {
        autoRetryTimerRef.current = null;
        if (isRemuxActive) {
          setSeekOffset(resumeAt);
          setCurrentTime(resumeAt);
        } else {
          resumeDirectTimeRef.current = lastKnownTimeRef.current;
        }
        setRetryNonce((n) => n + 1);
      }, 900);

      return true;
    },
    [isCloudStream, sessionExpired, isRemuxActive, forceTranscode, scheduleBufferingIndicator]
  );

  // Attach zero-dependency MSE fMP4 HLS engine on Chrome/Edge/Firefox/Android/Smart TV
  useEffect(() => {
    if (probing || sessionExpired || !useMseHls || !hlsPlaylistUrl) {
      msePlayerRef.current?.destroy();
      msePlayerRef.current = null;
      return;
    }
    const v = videoRef.current;
    if (!v) return;

    const player = new Fmp4HlsPlayer({
      video: v,
      playlistUrl: hlsPlaylistUrl,
      onFatalError: (reason) => {
        if (reason === 'CODEC_UNSUPPORTED' || (reason === 'HTTP_502' && !forceTranscode)) {
          // Incompatible codec/profile or stream-copy mux failure -> seamlessly upgrade to universal H.264 High@L4.1 transcode inside HLS
          const resumeAt = Math.max(0, Math.floor(lastKnownTimeRef.current));
          retryTimestampsRef.current = [];
          autoRetryCountRef.current = 0;
          setErrorMsg(null);
          setReconnectingNote(true);
          scheduleBufferingIndicator(true);
          setMseFallback(false);
          setForceTranscode(true);
          setSeekOffset(resumeAt);
          setCurrentTime(resumeAt);
          setRetryNonce((n) => n + 1);
          return;
        }
        if (reason === 'MSE_UNSUPPORTED') {
          setMseFallback(true);
          return;
        }
        if (
          reason === 'AUTH_401' ||
          reason === 'AUTH_403' ||
          (reason === 'HTTP_404' && file.source === 'gdrive')
        ) {
          setSessionExpired(true);
          clearBufferingIndicator();
          setErrorMsg(
            file.source === 'gdrive'
              ? 'O acesso temporário do Google Drive expirou ou foi reiniciado. Clique abaixo para renovar e continuar exatamente de onde parou.'
              : 'Sua sessão de reprodução expirou. Volte ao catálogo e entre novamente para continuar.'
          );
          return;
        }
        if (!attemptMidStreamReconnect(!forceTranscode)) {
          clearBufferingIndicator();
          setReconnectingNote(false);
          setErrorMsg(
            file.source === 'gdrive'
              ? 'Não foi possível manter o carregamento no Google Drive. Tente novamente ou ative o Modo Compatível.'
              : file.source === 'pchd'
                ? 'Não foi possível manter o carregamento do HD do seu PC. Verifique se o computador continua ligado.'
                : 'Não foi possível manter o carregamento no Telegram. Tente novamente ou ative o Modo Compatível.'
          );
        }
      },
    });
    msePlayerRef.current = player;

    return () => {
      player.destroy();
      if (msePlayerRef.current === player) {
        msePlayerRef.current = null;
      }
    };
  }, [
    probing,
    sessionExpired,
    useMseHls,
    hlsPlaylistUrl,
    file.source,
    forceTranscode,
    attemptMidStreamReconnect,
    clearBufferingIndicator,
    scheduleBufferingIndicator,
  ]);

  const handleManualRecover = useCallback(
    (action: 'transcode' | 'remux' | 'direct' | 'retry') => {
      if (autoRetryTimerRef.current) {
        window.clearTimeout(autoRetryTimerRef.current);
        autoRetryTimerRef.current = null;
      }
      const resumeAt = Math.max(0, Math.floor(lastKnownTimeRef.current));
      retryTimestampsRef.current = [];
      autoRetryCountRef.current = 0;
      stablePlayStartRef.current = resumeAt;
      setSlowBuffering(false);
      setErrorMsg(null);
      setReconnectingNote(true);
      scheduleBufferingIndicator(true);

      if (action === 'transcode') {
        setMseFallback(false);
        setStreamMode('remux');
        setForceTranscode(true);
        setSeekOffset(resumeAt);
        setCurrentTime(resumeAt);
      } else if (action === 'remux') {
        setMseFallback(false);
        setStreamMode('remux');
        setSeekOffset(resumeAt);
        setCurrentTime(resumeAt);
      } else if (action === 'direct') {
        setForceTranscode(false);
        setStreamMode('direct');
        resumeDirectTimeRef.current = lastKnownTimeRef.current;
      } else {
        setMseFallback(false);
        if (isRemuxActive) {
          setSeekOffset(resumeAt);
          setCurrentTime(resumeAt);
        } else {
          resumeDirectTimeRef.current = lastKnownTimeRef.current;
        }
      }
      setRetryNonce((n) => n + 1);
    },
    [isRemuxActive, scheduleBufferingIndicator]
  );

  // Active buffering stall watchdog: patient 55s window for MSE HLS (which retries silently internally), 35s otherwise
  useEffect(() => {
    if (!isBuffering || probing || errorMsg || !isCloudStream || sessionExpired || !isPlaying) {
      return;
    }

    const bufferingStartedAt = Date.now();
    const stallLimitMs = useMseHls ? 55_000 : 35_000;
    const watchdog = window.setInterval(() => {
      const v = videoRef.current;
      if (!v || v.paused || v.readyState >= 3) return;
      const idleSince = Math.max(bufferingStartedAt, lastAdvanceAtRef.current);
      if (Date.now() - idleSince < stallLimitMs) return;

      const triggered = attemptMidStreamReconnect(!forceTranscode);
      if (!triggered) {
        clearBufferingIndicator();
        setReconnectingNote(false);
        setErrorMsg(
          file.source === 'gdrive'
            ? 'O vídeo travou durante o carregamento no Google Drive. Tente usar o Modo Compatível ou verificar sua conexão.'
            : file.source === 'pchd'
              ? 'O vídeo travou ao carregar do HD do seu PC. Verifique sua conexão local ou tente o Modo Compatível.'
              : 'O vídeo travou durante o carregamento no Telegram. Tente usar o Modo Compatível para continuar sem bloqueios.'
        );
      }
    }, 3_000);

    return () => window.clearInterval(watchdog);
  }, [
    isBuffering,
    probing,
    errorMsg,
    isCloudStream,
    sessionExpired,
    isPlaying,
    useMseHls,
    forceTranscode,
    file.source,
    attemptMidStreamReconnect,
    clearBufferingIndicator,
    retryNonce,
  ]);

  const handleTimeUpdate = () => {
    const v = videoRef.current;
    if (!v) return;
    const effectiveTime = isRemuxActive ? seekOffset + v.currentTime : v.currentTime;
    const effectiveDuration =
      probe?.duration && probe.duration > 0
        ? probe.duration
        : Number.isFinite(v.duration) && v.duration > 0
          ? v.duration
          : duration;

    const timeAdvanced = Math.abs(effectiveTime - lastKnownTimeRef.current) > 0.05;
    lastKnownTimeRef.current = effectiveTime;
    if (timeAdvanced) {
      lastAdvanceAtRef.current = Date.now();
    }
    if (!v.paused && (v.readyState >= 3 || timeAdvanced) && (isBuffering || reconnectingNote)) {
      clearBufferingIndicator();
      setReconnectingNote(false);
    }
    if (autoRetryCountRef.current > 0 && effectiveTime - stablePlayStartRef.current >= 45) {
      autoRetryCountRef.current = 0;
      retryTimestampsRef.current = [];
      setReconnectingNote(false);
    }

    setCurrentTime(effectiveTime);
    if (effectiveDuration > 0 && effectiveDuration !== duration) {
      setDuration(effectiveDuration);
    }
    if (v.buffered && v.buffered.length > 0 && effectiveDuration > 0) {
      const bEnd = v.buffered.end(v.buffered.length - 1);
      const effectiveBuffered = isRemuxActive ? seekOffset + bEnd : bEnd;
      setBufferedPct(Math.min(100, (effectiveBuffered / effectiveDuration) * 100));
    }
    onProgress(effectiveTime, effectiveDuration);
  };

  const progressPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;

  return (
    <div
      ref={containerRef}
      onMouseMove={scheduleHideControls}
      onTouchStart={scheduleHideControls}
      onClick={() => {
        setShowAudioMenu(false);
        setShowSubMenu(false);
        setShowQualityMenu(false);
      }}
      className="fixed inset-0 z-50 flex flex-col bg-black select-none"
    >
      {/* Video Element */}
      {!probing && !sessionExpired && videoSrc ? (
        <video
          ref={videoRef}
          key={videoSrc}
          src={useMseHls ? undefined : videoSrc}
          autoPlay
          playsInline
          onClick={(e) => {
            e.stopPropagation();
            togglePlay();
            scheduleHideControls();
          }}
          onPlay={() => {
            lastAdvanceAtRef.current = Date.now();
            setIsPlaying(true);
            clearBufferingIndicator();
          }}
          onPlaying={() => {
            lastAdvanceAtRef.current = Date.now();
            setIsPlaying(true);
            clearBufferingIndicator();
            setReconnectingNote(false);
            setErrorMsg(null);
          }}
          onPause={() => {
            setIsPlaying(false);
            clearBufferingIndicator();
          }}
          onWaiting={(e) => {
            if (!e.currentTarget.paused) scheduleBufferingIndicator(false);
          }}
          onStalled={(e) => {
            const v = e.currentTarget;
            if (v.paused || v.readyState >= 3) return;
            if (v.buffered && v.buffered.length > 0) {
              const bufferedEnd = v.buffered.end(v.buffered.length - 1);
              if (bufferedEnd - v.currentTime >= 1.5) return;
            }
            scheduleBufferingIndicator(false);
          }}
          onLoadedData={(e) => {
            lastAdvanceAtRef.current = Date.now();
            clearBufferingIndicator();
            setReconnectingNote(false);
            setErrorMsg(null);
            setIsPlaying(!e.currentTarget.paused);
          }}
          onCanPlay={(e) => {
            lastAdvanceAtRef.current = Date.now();
            clearBufferingIndicator();
            setReconnectingNote(false);
            setErrorMsg(null);
            setIsPlaying(!e.currentTarget.paused);
          }}
          onTimeUpdate={handleTimeUpdate}
          onEnded={() => {
            if (
              isCloudStream &&
              duration > 60 &&
              lastKnownTimeRef.current > 5 &&
              lastKnownTimeRef.current < duration - 20
            ) {
              console.info('[VideoPlayer] stream ended prematurely, reconnecting', {
                time: lastKnownTimeRef.current,
                duration,
                mode: streamMode,
              });
              if (attemptMidStreamReconnect(false)) return;
            }
            setIsPlaying(false);
          }}
          onError={(e) => {
            const mediaErrCode = e.currentTarget.error?.code;
            console.info('[VideoPlayer] playback recovery triggered', {
              code: mediaErrCode,
              message: e.currentTarget.error?.message,
              time: lastKnownTimeRef.current,
              mode: streamMode,
              forceTranscode,
              useMseHls,
            });
            // 1. Direct Play failed (network drop, codec, or container) -> seamlessly upgrade to Buffered HLS
            if (isCloudStream && streamMode === 'direct' && hasFfmpeg && !autoTriedRemux) {
              setAutoTriedRemux(true);
              setMseFallback(false);
              setReconnectingNote(true);
              scheduleBufferingIndicator(true);
              setStreamMode('remux');
              setSeekOffset(Math.max(0, Math.floor(lastKnownTimeRef.current)));
              return;
            }
            // 2. Any decode or format error (code 3 or 4) while not yet transcoding -> auto-switch to Universal H.264 Transcode inside Buffered HLS
            if (
              isCloudStream &&
              isRemuxActive &&
              !forceTranscode &&
              (mediaErrCode === 3 || mediaErrCode === 4)
            ) {
              const resumeAt = Math.max(0, Math.floor(lastKnownTimeRef.current));
              retryTimestampsRef.current = [];
              autoRetryCountRef.current = 0;
              setErrorMsg(null);
              setReconnectingNote(true);
              scheduleBufferingIndicator(true);
              setMseFallback(false);
              setForceTranscode(true);
              setSeekOffset(resumeAt);
              setCurrentTime(resumeAt);
              setRetryNonce((n) => n + 1);
              return;
            }
            // 3. Only fall back from MSE to piped stream if universal transcode was already active
            if (useMseHls && forceTranscode && (mediaErrCode === 3 || mediaErrCode === 4)) {
              setMseFallback(true);
              return;
            }
            // 4. Mid-stream network recovery with transcode escalation if needed
            if (
              isCloudStream &&
              (lastKnownTimeRef.current > 5 || autoRetryCountRef.current < 3) &&
              attemptMidStreamReconnect(!forceTranscode)
            ) {
              return;
            }
            clearBufferingIndicator();
            setReconnectingNote(false);
            setErrorMsg(
              file.source === 'local'
                ? 'O navegador não conseguiu decodificar o formato deste arquivo local (.mkv com áudio 5.1 pode exigir MP4 no modo local).'
                : file.source === 'gdrive'
                  ? 'Não foi possível carregar o vídeo do Google Drive. Verifique sua conexão ou tente o Modo Compatível.'
                  : file.source === 'pchd'
                    ? 'Não foi possível carregar o vídeo do HD do seu PC. Verifique se o computador e o servidor local continuam ligados.'
                    : 'Não foi possível carregar o vídeo do Telegram. Verifique sua conexão ou tente o Modo Compatível.'
            );
          }}
          className="h-full w-full object-contain bg-black"
        >
          {file.subtitles.map((sub) => {
            const subUrl =
              sub.source === 'local'
                ? sub.objectUrl
                : sub.source === 'gdrive'
                  ? auxStreamTokens[sub.id] && googleDriveSessionId
                    ? `/api/gdrive/aux/${encodeURIComponent(sub.id)}?sid=${encodeURIComponent(googleDriveSessionId)}&st=${encodeURIComponent(auxStreamTokens[sub.id])}`
                    : undefined
                  : sub.source === 'pchd'
                    ? auxStreamTokens[sub.id]
                      ? `/api/pchd/aux/${encodeURIComponent(sub.id)}?st=${encodeURIComponent(auxStreamTokens[sub.id])}`
                      : undefined
                    : auxStreamTokens[sub.id]
                      ? `/api/telegram/aux/${encodeURIComponent(sub.id)}?st=${encodeURIComponent(auxStreamTokens[sub.id])}`
                      : undefined;
            if (!subUrl) return null;
            return (
              <track
                key={sub.id}
                kind="subtitles"
                src={subUrl}
                srcLang={sub.language}
                label={sub.label}
              />
            );
          })}
        </video>
      ) : null}

      {/* Buffering / Probing Spinner */}
      {(probing || isBuffering) && !errorMsg ? (
        <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-black/45 px-6 text-center pointer-events-none">
          <Loader2 className="h-11 w-11 animate-spin text-[#E50914]" />
          <p className="text-sm font-medium text-zinc-200">
            {probing
              ? 'Verificando codec, áudio e duração do vídeo...'
              : reconnectingNote && forceTranscode
                ? 'Ajustando compatibilidade de vídeo e áudio...'
                : reconnectingNote
                  ? 'Reconectando vídeo no ponto exato...'
                  : file.source === 'gdrive'
                    ? 'Carregando vídeo do Google Drive...'
                    : file.source === 'pchd'
                      ? 'Carregando vídeo do HD do seu PC...'
                      : 'Carregando transmissão do Telegram...'}
          </p>
          {slowBuffering && !probing ? (
            <div className="pointer-events-auto mt-2 flex flex-col items-center gap-3 rounded-xl border border-white/10 bg-[#14141A]/90 px-5 py-4 backdrop-blur">
              <p className="max-w-xs text-xs text-zinc-400">
                Demorando mais que o normal. Você pode ativar o Modo Compatível ou tentar novamente neste ponto.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2.5">
                {isCloudStream && hasFfmpeg ? (
                  isRemuxActive && !forceTranscode ? (
                    <>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleManualRecover('retry');
                        }}
                        className="rounded-lg bg-[#E11D48] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-[#BE123C]"
                      >
                        Tentar novamente
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleManualRecover('transcode');
                        }}
                        className="rounded-lg border border-white/15 px-3.5 py-1.5 text-xs font-semibold text-zinc-100 hover:bg-white/10"
                      >
                        Modo Compatível (Transcode)
                      </button>
                    </>
                  ) : streamMode === 'direct' ? (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleManualRecover('remux');
                      }}
                      className="rounded-lg bg-[#E11D48] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-[#BE123C]"
                    >
                      Tentar modo Remux MKV
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleManualRecover('retry');
                      }}
                      className="rounded-lg bg-[#E11D48] px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-[#BE123C]"
                    >
                      Tentar novamente
                    </button>
                  )
                ) : null}
                {isCloudStream && isRemuxActive && !isContainerRemuxRequired ? (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleManualRecover('direct');
                    }}
                    className="rounded-lg border border-white/15 px-3.5 py-1.5 text-xs text-zinc-200 hover:bg-white/10"
                  >
                    Tentar modo Direto
                  </button>
                ) : null}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onClose();
                  }}
                  className="rounded-lg border border-white/15 px-3.5 py-1.5 text-xs text-zinc-200 hover:bg-white/10"
                >
                  Voltar ao catálogo
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Error State */}
      {errorMsg ? (
        <div className="absolute inset-0 flex items-center justify-center bg-black/80 p-6">
          <div className="max-w-md rounded-xl border border-white/10 bg-[#14141A] p-6 text-center space-y-4">
            <p className="text-sm text-zinc-200 leading-relaxed">{errorMsg}</p>
            <div className="flex flex-wrap items-center justify-center gap-3">
              {sessionExpired && file.source === 'gdrive' && onRenewDriveSession ? (
                <button
                  type="button"
                  disabled={renewingDrive}
                  onClick={async () => {
                    setRenewingDrive(true);
                    try {
                      await onRenewDriveSession();
                      const resumeAt = Math.max(0, Math.floor(lastKnownTimeRef.current));
                      setSessionExpired(false);
                      setErrorMsg(null);
                      setMseFallback(false);
                      setReconnectingNote(true);
                      scheduleBufferingIndicator(true);
                      if (isRemuxActive) {
                        setSeekOffset(resumeAt);
                        setCurrentTime(resumeAt);
                      } else {
                        resumeDirectTimeRef.current = lastKnownTimeRef.current;
                      }
                      setRetryNonce((n) => n + 1);
                    } catch (err) {
                      setErrorMsg(
                        err instanceof Error
                          ? err.message
                          : 'Não foi possível renovar o acesso ao Google Drive.'
                      );
                    } finally {
                      setRenewingDrive(false);
                    }
                  }}
                  className="rounded-lg bg-[#E11D48] px-4 py-2 text-sm font-semibold text-white hover:bg-[#BE123C] disabled:opacity-50"
                >
                  {renewingDrive ? 'Renovando acesso...' : 'Renovar acesso Google Drive'}
                </button>
              ) : null}
              {isCloudStream && hasFfmpeg && !sessionExpired ? (
                isRemuxActive && !forceTranscode ? (
                  <button
                    type="button"
                    onClick={() => handleManualRecover('transcode')}
                    className="rounded-lg bg-[#E11D48] px-4 py-2 text-sm font-semibold text-white hover:bg-[#BE123C]"
                  >
                    Modo Compatível (Transcode)
                  </button>
                ) : streamMode === 'direct' ? (
                  <button
                    type="button"
                    onClick={() => handleManualRecover('remux')}
                    className="rounded-lg bg-[#E11D48] px-4 py-2 text-sm font-semibold text-white hover:bg-[#BE123C]"
                  >
                    Tentar modo Remux MKV
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => handleManualRecover('retry')}
                    className="rounded-lg bg-[#E11D48] px-4 py-2 text-sm font-semibold text-white hover:bg-[#BE123C]"
                  >
                    Tentar novamente
                  </button>
                )
              ) : null}
              {isCloudStream && !sessionExpired && isRemuxActive && !isContainerRemuxRequired ? (
                <button
                  type="button"
                  onClick={() => handleManualRecover('direct')}
                  className="rounded-lg border border-white/15 px-4 py-2 text-sm text-zinc-200 hover:bg-white/10"
                >
                  Tentar modo Direto
                </button>
              ) : null}
              <button
                type="button"
                onClick={onClose}
                className="rounded-lg border border-white/15 px-4 py-2 text-sm text-zinc-200 hover:bg-white/10"
              >
                Voltar ao catálogo
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Top Overlay Bar */}
      <div
        className={`absolute inset-x-0 top-0 z-20 flex items-center justify-between gap-4 bg-gradient-to-b from-black/85 via-black/40 to-transparent px-6 py-5 transition-opacity duration-200 ${
          showControls ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
      >
        <div className="flex items-center gap-4 min-w-0">
          <button
            type="button"
            onClick={onClose}
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white/10 text-white transition-colors hover:bg-white/20"
            aria-label="Voltar"
          >
            <ArrowLeft className="h-5 w-5" />
          </button>
          <div className="min-w-0">
            <h2 className="font-display text-lg font-semibold text-white truncate">
              {catalogItem.title}
            </h2>
            <p className="text-xs text-zinc-300 truncate">
              {episodeLabel || file.fileName}
              {file.partsCount > 1 ? ` · ${file.partsCount} partes unificadas` : ''}
            </p>
          </div>
        </div>

        {nextEpisode && onPlayNextEpisode ? (
          <button
            type="button"
            onClick={onPlayNextEpisode}
            className="inline-flex items-center gap-2 rounded-lg border border-white/20 bg-black/50 px-4 py-2 text-xs font-medium text-white backdrop-blur hover:bg-white/15 whitespace-nowrap shrink-0"
          >
            <SkipForward className="h-4 w-4" />
            Próximo: {nextEpisode.label}
          </button>
        ) : null}
      </div>

      {/* Bottom Controls Bar */}
      <div
        onClick={(e) => e.stopPropagation()}
        className={`absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black/90 via-black/60 to-transparent px-6 pb-6 pt-12 transition-opacity duration-200 ${
          showControls ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
      >
        {/* Netflix-style Scrubber with Buffered Preview */}
        <div className="mb-4 flex items-center gap-3">
          <span className="w-14 font-mono text-xs tabular-nums text-zinc-200">
            {formatDuration(currentTime)}
          </span>
          <div
            role="slider"
            tabIndex={0}
            aria-label="Linha do tempo"
            aria-valuemin={0}
            aria-valuemax={Math.floor(duration)}
            aria-valuenow={Math.floor(currentTime)}
            onClick={(e) => {
              if (duration <= 0) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
              seekTo(ratio * duration);
            }}
            className="group relative h-1.5 hover:h-2.5 transition-all flex-1 cursor-pointer rounded-full bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            <div
              className="absolute inset-y-0 left-0 rounded-full bg-white/30 transition-[width] duration-300"
              style={{ width: `${Math.max(progressPct, bufferedPct)}%` }}
            />
            <div
              className="relative h-full rounded-full bg-[#E50914] transition-[width] duration-100"
              style={{ width: `${progressPct}%` }}
            >
              <span className="absolute right-0 top-1/2 h-3.5 w-3.5 -translate-y-1/2 translate-x-1/2 rounded-full bg-[#E50914] opacity-0 shadow-md transition-opacity group-hover:opacity-100" />
            </div>
          </div>
          <span className="w-14 text-right font-mono text-xs tabular-nums text-zinc-400">
            {duration > 0 ? formatDuration(duration) : '--:--'}
          </span>
        </div>

        {/* Control Buttons */}
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={togglePlay}
              aria-label={isPlaying ? 'Pausar' : 'Reproduzir'}
              className="flex h-11 w-11 items-center justify-center rounded-full bg-white text-black transition-transform hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E50914]"
            >
              {isPlaying ? <Pause className="h-5 w-5 fill-current" /> : <Play className="h-5 w-5 fill-current" />}
            </button>

            <button
              type="button"
              onClick={() => seekTo(currentTime - 15)}
              aria-label="Voltar 15 segundos"
              className="flex h-10 w-10 items-center justify-center rounded-full text-zinc-200 hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
            >
              <Rewind className="h-5 w-5" />
            </button>

            <button
              type="button"
              onClick={() => seekTo(currentTime + 15)}
              aria-label="Avançar 15 segundos"
              className="flex h-10 w-10 items-center justify-center rounded-full text-zinc-200 hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
            >
              <FastForward className="h-5 w-5" />
            </button>

            <div className="ml-2 flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  const next = !isMuted;
                  setIsMuted(next);
                  if (videoRef.current) videoRef.current.muted = next;
                }}
                aria-label={isMuted ? 'Ativar som' : 'Silenciar'}
                className="flex h-9 w-9 items-center justify-center rounded-full text-zinc-200 hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              >
                {isMuted || volume === 0 ? <VolumeX className="h-5 w-5" /> : <Volume2 className="h-5 w-5" />}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={isMuted ? 0 : volume}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  setVolume(val);
                  setIsMuted(val === 0);
                  if (videoRef.current) {
                    videoRef.current.volume = val;
                    videoRef.current.muted = val === 0;
                  }
                }}
                aria-label="Volume"
                className="w-20 accent-[#E50914] cursor-pointer"
              />
            </div>
          </div>

          <div className="flex items-center gap-2">
            {/* Streaming / Compatibility Mode Switcher */}
            {isCloudStream && hasFfmpeg ? (
              <div className="relative">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setShowQualityMenu((v) => !v);
                    setShowAudioMenu(false);
                    setShowSubMenu(false);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/10 px-3 py-2 text-xs font-medium text-white hover:bg-white/15 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                >
                  {forceTranscode ? 'Compatível' : streamMode === 'direct' ? 'Direto' : 'HLS Fluido'}
                </button>

                {showQualityMenu ? (
                  <div className="absolute bottom-12 right-0 w-64 rounded-xl border border-white/15 bg-[#121218] p-2 shadow-2xl">
                    <p className="px-3 py-1.5 text-xs font-semibold text-zinc-400">
                      Modo de Transmissão
                    </p>
                    {!isContainerRemuxRequired ? (
                      <button
                        type="button"
                        onClick={() => {
                          setShowQualityMenu(false);
                          handleManualRecover('direct');
                        }}
                        className={`flex w-full flex-col rounded-lg px-3 py-2 text-left text-xs transition-colors ${
                          streamMode === 'direct' && !forceTranscode
                            ? 'bg-[#E50914] text-white font-medium'
                            : 'text-zinc-200 hover:bg-white/10'
                        }`}
                      >
                        <span>Direto (MP4 nativo)</span>
                        <span className="text-[11px] opacity-75">Início instantâneo, sem conversão</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => {
                        setShowQualityMenu(false);
                        setForceTranscode(false);
                        handleManualRecover('remux');
                      }}
                      className={`mt-1 flex w-full flex-col rounded-lg px-3 py-2 text-left text-xs transition-colors ${
                        streamMode === 'remux' && !forceTranscode
                          ? 'bg-[#E50914] text-white font-medium'
                          : 'text-zinc-200 hover:bg-white/10'
                      }`}
                    >
                      <span>HLS Fluido (Recomendado)</span>
                      <span className="text-[11px] opacity-75">Buffer inteligente e áudio estéreo</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setShowQualityMenu(false);
                        handleManualRecover('transcode');
                      }}
                      className={`mt-1 flex w-full flex-col rounded-lg px-3 py-2 text-left text-xs transition-colors ${
                        forceTranscode
                          ? 'bg-[#E50914] text-white font-medium'
                          : 'text-zinc-200 hover:bg-white/10'
                      }`}
                    >
                      <span>Compatibilidade Máxima</span>
                      <span className="text-[11px] opacity-75">Converte HEVC / 10-bit / TV antiga</span>
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Dual Audio Track Selector (for MKV DUAL 5.1 files) */}
            {probe && probe.audioTracks.length > 0 ? (
              <div className="relative">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setShowAudioMenu((v) => !v);
                    setShowSubMenu(false);
                    setShowQualityMenu(false);
                  }}
                  className="inline-flex items-center gap-2 rounded-lg border border-white/15 bg-white/10 px-3 py-2 text-xs font-medium text-white hover:bg-white/15 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                >
                  <AudioLines className="h-4 w-4" />
                  Áudio
                </button>

                {showAudioMenu ? (
                  <div className="absolute bottom-12 right-0 w-72 rounded-xl border border-white/15 bg-[#121218] p-2 shadow-2xl">
                    <p className="px-3 py-1.5 text-xs font-semibold text-zinc-400">
                      Faixas de Áudio
                    </p>
                    {probe.audioTracks.map((track) => (
                      <button
                        key={track.index}
                        type="button"
                        onClick={() => handleSelectAudioTrack(track)}
                        className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-xs transition-colors ${
                          audioTrackIdx === track.index
                            ? 'bg-[#E50914] text-white font-medium'
                            : 'text-zinc-200 hover:bg-white/10'
                        }`}
                      >
                        <span className="truncate">{track.label}</span>
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* Subtitle Track Selector */}
            {file.subtitles.length > 0 ? (
              <div className="relative">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setShowSubMenu((v) => !v);
                    setShowAudioMenu(false);
                    setShowQualityMenu(false);
                  }}
                  className="inline-flex items-center gap-2 rounded-lg border border-white/15 bg-white/10 px-3 py-2 text-xs font-medium text-white hover:bg-white/15 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                >
                  <Captions className="h-4 w-4" />
                  Legendas
                </button>

                {showSubMenu ? (
                  <div className="absolute bottom-12 right-0 w-60 rounded-xl border border-white/15 bg-[#121218] p-2 shadow-2xl">
                    <button
                      type="button"
                      onClick={() => {
                        setActiveSubId('off');
                        setShowSubMenu(false);
                      }}
                      className={`w-full rounded-lg px-3 py-2 text-left text-xs ${
                        activeSubId === 'off'
                          ? 'bg-[#E50914] text-white font-medium'
                          : 'text-zinc-200 hover:bg-white/10'
                      }`}
                    >
                      Desativadas
                    </button>
                    {file.subtitles.map((sub) => (
                      <button
                        key={sub.id}
                        type="button"
                        onClick={() => {
                          setActiveSubId(sub.id);
                          setShowSubMenu(false);
                        }}
                        className={`w-full truncate rounded-lg px-3 py-2 text-left text-xs ${
                          activeSubId === sub.id
                            ? 'bg-[#E50914] text-white font-medium'
                            : 'text-zinc-200 hover:bg-white/10'
                        }`}
                      >
                        {sub.label}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            <button
              type="button"
              onClick={toggleFullscreen}
              aria-label={isFullscreen ? 'Sair da tela cheia' : 'Tela cheia'}
              className="flex h-10 w-10 items-center justify-center rounded-full text-zinc-200 hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
            >
              {isFullscreen ? <Minimize className="h-5 w-5" /> : <Maximize className="h-5 w-5" />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
