import {
  Check,
  Cloud,
  Copy,
  Download,
  FolderOpen,
  HardDrive,
  KeyRound,
  Loader2,
  LogOut,
  QrCode,
  RefreshCw,
  Send,
  Server,
  Smartphone,
  Tv,
  X,
} from './Icons.tsx';
import { useCallback, useEffect, useState } from 'react';
import type {
  GoogleDriveFolderSummary,
  MediaSource,
  PcHdStatusResponse,
  TelegramStatusResponse,
} from '../types/media.ts';
import { formatBytes } from '../utils/filenameParser.ts';
import { getOwnerAuthHeaders } from '../utils/googleDrive.ts';
import { GoogleSignInButton } from './GoogleSignInButton.tsx';

interface SourceModalProps {
  open: boolean;
  initialTab?: MediaSource;
  onClose: () => void;

  // Telegram
  telegramStatus: TelegramStatusResponse | null;
  telegramToken: string | null;
  onTelegramConnected: (
    token: string | null,
    meta?: { sessionString?: string; activeChannel?: { id: string; title: string } | null }
  ) => Promise<void>;
  onTelegramLogout: () => Promise<void>;
  onSelectChannel: (channelId: string) => Promise<void>;
  onRefreshTelegram: () => Promise<void>;
  isScanningTelegram: boolean;

  // Google Drive
  driveAuthenticated: boolean;
  driveUserEmail: string | null;
  driveFolders: GoogleDriveFolderSummary[];
  driveSelectedFolderId: string;
  driveStats: { count: number; totalBytes: number } | null;
  isConnectingDrive: boolean;
  isScanningDrive: boolean;
  onGoogleDriveSignIn: () => Promise<void>;
  onGoogleDriveLogout: () => Promise<void>;
  onRenewDriveSession?: () => Promise<boolean>;
  onSelectDriveFolder: (folderId: string) => Promise<void>;
  onRefreshDrive: () => Promise<void>;

  // Fixed PC HD Network Server (Smart TV & Web)
  pchdStatus: PcHdStatusResponse | null;
  pchdStats: { count: number; totalBytes: number } | null;
  isScanningPcHd: boolean;
  onConnectPcHd: (url: string, token: string, label?: string) => Promise<void>;
  onDisconnectPcHd: () => Promise<void>;
  onRefreshPcHd: () => Promise<void>;

  // Local HD (browser File System Access fallback)
  localFolderName: string | null;
  savedLocalFolderName: string | null;
  localStats: { count: number; totalBytes: number } | null;
  onOpenLocalFolder: () => Promise<void>;
  onReconnectSavedLocal: () => Promise<void>;
  onClearLocal: () => Promise<void>;
  isScanningLocal: boolean;
}

export function SourceModal({
  open,
  initialTab = 'telegram',
  onClose,
  telegramStatus,
  onTelegramConnected,
  onTelegramLogout,
  onSelectChannel,
  onRefreshTelegram,
  isScanningTelegram,
  driveAuthenticated,
  driveUserEmail,
  driveFolders,
  driveSelectedFolderId,
  driveStats,
  isConnectingDrive,
  isScanningDrive,
  onGoogleDriveSignIn,
  onGoogleDriveLogout,
  onRenewDriveSession,
  onSelectDriveFolder,
  onRefreshDrive,
  pchdStatus,
  pchdStats,
  isScanningPcHd,
  onConnectPcHd,
  onDisconnectPcHd,
  onRefreshPcHd,
  localFolderName,
  savedLocalFolderName,
  localStats,
  onOpenLocalFolder,
  onReconnectSavedLocal,
  onClearLocal,
  isScanningLocal,
}: SourceModalProps) {
  const [tab, setTab] = useState<'telegram' | 'gdrive' | 'hd'>(
    initialTab === 'local' || initialTab === 'pchd' ? 'hd' : initialTab
  );
  const [hdMode, setHdMode] = useState<'network' | 'browser'>('network');
  const [authMethod, setAuthMethod] = useState<'qr' | 'phone'>('qr');

  // PC HD Network Server form state (in-memory only, never saved to localStorage)
  const [pchdUrl, setPchdUrl] = useState('');
  const [pchdToken, setPchdToken] = useState('');
  const [pchdLabel, setPchdLabel] = useState('');
  const [pchdConnecting, setPchdConnecting] = useState(false);
  const [pchdError, setPchdError] = useState<string | null>(null);
  const [downloadingFile, setDownloadingFile] = useState<'server' | 'bat' | null>(null);

  // QR Code auth state
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [qrLoading, setQrLoading] = useState(false);
  const [qrNeedsPassword, setQrNeedsPassword] = useState(false);
  const [qrPassword, setQrPassword] = useState('');

  // Phone auth state
  const [phone, setPhone] = useState('+55');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [step, setStep] = useState<'phone' | 'code' | 'password'>('phone');
  const [codeViaApp, setCodeViaApp] = useState(true);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [channelBusy, setChannelBusy] = useState(false);
  const [channelSuccess, setChannelSuccess] = useState<string | null>(null);
  const [newSessionString, setNewSessionString] = useState<string | null>(null);
  const [copiedSession, setCopiedSession] = useState(false);
  const [exportingSession, setExportingSession] = useState(false);
  const [renewingDrive, setRenewingDrive] = useState(false);
  const [driveRenewMsg, setDriveRenewMsg] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setTab(initialTab === 'local' || initialTab === 'pchd' ? 'hd' : initialTab);
      if (initialTab === 'local') setHdMode('browser');
      else if (initialTab === 'pchd') setHdMode('network');
      setError(null);
      setChannelSuccess(null);
      setPchdError(null);
    }
  }, [open, initialTab]);

  const startQrLogin = useCallback(async () => {
    setError(null);
    setQrLoading(true);
    setQrNeedsPassword(false);
    setQrPassword('');
    try {
      const res = await fetch('/api/telegram/auth/qr/start', {
        method: 'POST',
        headers: getOwnerAuthHeaders(),
      });
      const data = (await res.json()) as { error?: string; qrDataUrl?: string };
      if (!res.ok) throw new Error(data.error || 'Erro ao gerar QR Code.');
      setQrDataUrl(data.qrDataUrl || null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível gerar o QR Code.');
      setQrDataUrl(null);
    } finally {
      setQrLoading(false);
    }
  }, []);

  useEffect(() => {
    if (
      open &&
      tab === 'telegram' &&
      authMethod === 'qr' &&
      telegramStatus?.configured &&
      !telegramStatus.authenticated &&
      !qrDataUrl &&
      !qrLoading &&
      !qrNeedsPassword
    ) {
      startQrLogin();
    }
  }, [open, tab, authMethod, telegramStatus, qrDataUrl, qrLoading, qrNeedsPassword, startQrLogin]);

  useEffect(() => {
    if (
      !open ||
      tab !== 'telegram' ||
      authMethod !== 'qr' ||
      !telegramStatus?.configured ||
      telegramStatus.authenticated ||
      !qrDataUrl ||
      qrNeedsPassword
    ) {
      return;
    }

    let cancelled = false;
    const timer = window.setInterval(async () => {
      if (cancelled) return;
      try {
        const res = await fetch('/api/telegram/auth/qr/poll', {
          headers: getOwnerAuthHeaders(),
        });
        const data = (await res.json()) as {
          status?: 'pending' | 'needs_password' | 'authenticated' | 'idle';
          qrDataUrl?: string;
          token?: string;
          sessionString?: string;
          activeChannel?: { id: string; title: string } | null;
          error?: string;
        };
        if (cancelled) return;
        if (!res.ok) {
          if (data.error) setError(data.error);
          return;
        }
        if (data.status === 'pending' && data.qrDataUrl) {
          setQrDataUrl(data.qrDataUrl);
        } else if (data.status === 'needs_password') {
          setQrNeedsPassword(true);
        } else if (data.status === 'authenticated') {
          window.clearInterval(timer);
          setQrDataUrl(null);
          if (data.sessionString) setNewSessionString(data.sessionString);
          await onTelegramConnected(data.token ?? null, {
            sessionString: data.sessionString,
            activeChannel: data.activeChannel ?? null,
          });
        }
      } catch {
        // retry on next tick
      }
    }, 2000);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [open, tab, authMethod, telegramStatus, qrDataUrl, qrNeedsPassword, onTelegramConnected]);

  if (!open) return null;

  const handleVerifyQrPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await fetch('/api/telegram/auth/qr/password', {
        method: 'POST',
        headers: getOwnerAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ password: qrPassword }),
      });
      const data = (await res.json()) as {
        error?: string;
        token?: string;
        sessionString?: string;
        activeChannel?: { id: string; title: string } | null;
      };
      if (!res.ok) throw new Error(data.error || 'Senha 2FA incorreta.');
      setQrNeedsPassword(false);
      setQrPassword('');
      setQrDataUrl(null);
      if (data.sessionString) setNewSessionString(data.sessionString);
      await onTelegramConnected(data.token ?? null, {
        sessionString: data.sessionString,
        activeChannel: data.activeChannel ?? null,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao verificar senha 2FA.');
    } finally {
      setBusy(false);
    }
  };

  const handleSendCode = async (e?: React.FormEvent, forceSMS = false) => {
    e?.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await fetch('/api/telegram/auth/send-code', {
        method: 'POST',
        headers: getOwnerAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ phone, forceSMS }),
      });
      const data = (await res.json()) as { error?: string; isCodeViaApp?: boolean };
      if (!res.ok) throw new Error(data.error || 'Erro ao enviar código.');
      setCodeViaApp(data.isCodeViaApp !== false);
      setStep('code');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível enviar o código.');
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const res = await fetch('/api/telegram/auth/verify-code', {
        method: 'POST',
        headers: getOwnerAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          code,
          password: step === 'password' ? password : undefined,
        }),
      });
      const data = (await res.json()) as {
        error?: string;
        needsPassword?: boolean;
        token?: string;
        sessionString?: string;
        activeChannel?: { id: string; title: string } | null;
      };
      if (!res.ok) throw new Error(data.error || 'Erro ao validar código.');

      if (data.needsPassword) {
        setStep('password');
        return;
      }

      if (data.sessionString) {
        setNewSessionString(data.sessionString);
      }
      setStep('phone');
      setCode('');
      setPassword('');
      await onTelegramConnected(data.token ?? null, {
        sessionString: data.sessionString,
        activeChannel: data.activeChannel ?? null,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Falha na autenticação.');
    } finally {
      setBusy(false);
    }
  };

  const handleCopySession = async () => {
    setError(null);
    let sessionToCopy = newSessionString;
    if (!sessionToCopy) {
      setExportingSession(true);
      try {
        const res = await fetch('/api/telegram/export-session', {
          method: 'POST',
          headers: getOwnerAuthHeaders(),
        });
        const data = (await res.json()) as { sessionString?: string; error?: string };
        if (!res.ok || !data.sessionString) {
          throw new Error(data.error || 'Não foi possível copiar a chave de sessão.');
        }
        sessionToCopy = data.sessionString;
        setNewSessionString(sessionToCopy);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Erro ao copiar chave fixa.');
        return;
      } finally {
        setExportingSession(false);
      }
    }
    await navigator.clipboard.writeText(sessionToCopy);
    setCopiedSession(true);
    setTimeout(() => setCopiedSession(false), 2500);
  };

  const handleDownloadPcKitFile = async (which: 'server' | 'bat') => {
    setPchdError(null);
    setDownloadingFile(which);
    try {
      const endpoint =
        which === 'server' ? '/api/pchd/download/server' : '/api/pchd/download/windows-bat';
      const filename =
        which === 'server' ? 'lanoflix-hd-server.mjs' : 'iniciar-lanoflix-hd.bat';
      const res = await fetch(endpoint, { headers: getOwnerAuthHeaders() });
      if (!res.ok) throw new Error('Falha ao baixar o arquivo do servidor.');
      const blob = await res.blob();
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 3000);
    } catch (err) {
      setPchdError(err instanceof Error ? err.message : 'Erro ao baixar arquivo.');
    } finally {
      setDownloadingFile(null);
    }
  };

  const handleSyncFixedChannel = async () => {
    setError(null);
    setChannelSuccess(null);
    setChannelBusy(true);
    try {
      await onSelectChannel('@lanoflix');
      setChannelSuccess('Canal fixo @lanoflix sincronizado e catálogo atualizado!');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Não foi possível sincronizar o canal @lanoflix.');
    } finally {
      setChannelBusy(false);
    }
  };

  const handleSubmitPcHd = async (e: React.FormEvent) => {
    e.preventDefault();
    setPchdError(null);
    setPchdConnecting(true);
    try {
      await onConnectPcHd(pchdUrl, pchdToken, pchdLabel || undefined);
      setPchdToken('');
    } catch (err) {
      setPchdError(
        err instanceof Error ? err.message : 'Não foi possível conectar ao servidor do seu PC.'
      );
    } finally {
      setPchdConnecting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sources-modal-title"
    >
      <div className="w-full max-w-2xl overflow-hidden rounded-2xl border border-white/10 bg-[#111116] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-white/[0.08] px-6 py-5">
          <div>
            <h2 id="sources-modal-title" className="font-display text-xl font-semibold text-white">
              Fontes da Biblioteca
            </h2>
            <p className="mt-0.5 text-sm text-zinc-400">
              Conecte o canal fixo @lanoflix (Telegram), Google Drive ou o HD do seu PC.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar"
            className="flex h-10 w-10 items-center justify-center rounded-lg text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* 3-Tab Segmented Control */}
        <div className="px-6 pt-5">
          <div className="grid grid-cols-3 gap-1 rounded-xl bg-[#09090C] p-1 border border-white/[0.06]">
            <button
              type="button"
              onClick={() => setTab('telegram')}
              className={`flex items-center justify-center gap-2 rounded-lg px-3 py-2.5 text-xs sm:text-sm font-medium transition-colors whitespace-nowrap ${
                tab === 'telegram'
                  ? 'bg-[#1D1D26] text-white'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <Send className="h-4 w-4 shrink-0" />
              Telegram
            </button>
            <button
              type="button"
              onClick={() => setTab('gdrive')}
              className={`flex items-center justify-center gap-2 rounded-lg px-3 py-2.5 text-xs sm:text-sm font-medium transition-colors whitespace-nowrap ${
                tab === 'gdrive'
                  ? 'bg-[#1D1D26] text-white'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <Cloud className="h-4 w-4 shrink-0" />
              Google Drive
            </button>
            <button
              type="button"
              onClick={() => setTab('hd')}
              className={`flex items-center justify-center gap-2 rounded-lg px-3 py-2.5 text-xs sm:text-sm font-medium transition-colors whitespace-nowrap ${
                tab === 'hd'
                  ? 'bg-[#1D1D26] text-white'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <HardDrive className="h-4 w-4 shrink-0" />
              HD do PC
            </button>
          </div>
        </div>

        {/* Tab Content */}
        <div className="p-6 max-h-[72vh] overflow-y-auto cinema-scroll">
          {tab === 'telegram' ? (
            <div className="space-y-5">
              {!telegramStatus?.configured ? (
                <div className="space-y-4">
                  <div className="rounded-xl border border-[#E50914]/30 bg-[#17171F] p-4 flex items-center justify-between gap-3">
                    <div>
                      <p className="text-sm font-semibold text-white">
                        Canal Público Fixo · <span className="font-mono text-[#E50914]">@lanoflix</span>
                      </p>
                      <p className="mt-0.5 text-xs text-zinc-400">
                        <span className="font-mono text-zinc-300">https://t.me/lanoflix</span> já está vinculado à plataforma.
                      </p>
                    </div>
                  </div>

                  <div className="rounded-xl border border-white/10 bg-[#17171F] p-5 space-y-3">
                    <div className="flex items-center gap-2.5 text-white font-medium">
                      <KeyRound className="h-4 w-4 text-[#E50914]" />
                      <span>Ative o QR Code do Telegram (configuração única e gratuita)</span>
                    </div>
                    <p className="text-xs leading-relaxed text-zinc-400">
                      O Telegram exige suas chaves gratuitas de API nos Secrets do AI Studio para liberar o login por QR Code e transmitir filmes e séries completos (acima de 20 MB) direto do canal <span className="font-mono text-zinc-200">@lanoflix</span>:
                    </p>
                    <ol className="space-y-2 text-sm text-zinc-300 list-decimal list-inside">
                      <li>
                        Acesse <span className="font-mono text-white">my.telegram.org</span>, entre com seu número e abra <span className="text-white font-medium">API development tools</span>.
                      </li>
                      <li>
                        Copie seu <span className="font-mono text-white">App api_id</span> e <span className="font-mono text-white">App api_hash</span>.
                      </li>
                      <li>
                        Nos <span className="text-white font-medium">Secrets</span> deste app no AI Studio, adicione <span className="font-mono text-white">TELEGRAM_API_ID</span> e <span className="font-mono text-white">TELEGRAM_API_HASH</span> e recarregue — o QR Code aparecerá aqui na hora.
                      </li>
                    </ol>
                  </div>
                </div>
              ) : telegramStatus.authenticated ? (
                <div className="space-y-5">
                  <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-white/10 bg-[#17171F] p-5">
                    <div>
                      <div className="flex items-center gap-2">
                        <p className="text-sm font-semibold text-white">
                          Conectado como {telegramStatus.user?.firstName}{' '}
                          {telegramStatus.user?.lastName || ''}
                        </p>
                        {telegramStatus.fixedViaEnv ? (
                          <span className="text-xs font-medium text-emerald-400">
                            Fixo nos Secrets
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-1 text-xs text-zinc-400 font-mono tabular-nums">
                        {telegramStatus.activeChannel?.title || 'Canal do Telegram'}
                        {telegramStatus.activeChannel?.username
                          ? ` (@${telegramStatus.activeChannel.username})`
                          : ''}{' '}
                        · {telegramStatus.indexedCount ?? 0} vídeos ·{' '}
                        {formatBytes(telegramStatus.totalBytes ?? 0)}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={onRefreshTelegram}
                        disabled={isScanningTelegram}
                        className="inline-flex items-center gap-2 rounded-lg bg-white/10 px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-white/15 disabled:opacity-50"
                      >
                        <RefreshCw
                          className={`h-3.5 w-3.5 ${isScanningTelegram ? 'animate-spin' : ''}`}
                        />
                        {isScanningTelegram ? 'Escaneando...' : 'Atualizar'}
                      </button>
                      <button
                        type="button"
                        onClick={onTelegramLogout}
                        className="inline-flex items-center gap-2 rounded-lg border border-white/10 px-3.5 py-2 text-xs font-medium text-zinc-300 transition-colors hover:bg-white/[0.06] hover:text-white"
                      >
                        <LogOut className="h-3.5 w-3.5" />
                        Sair
                      </button>
                    </div>
                  </div>

                  {/* Fixed Official Public Channel Card (@lanoflix) */}
                  <div className="rounded-xl border border-[#E50914]/30 bg-[#17171F] p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <p className="text-sm font-semibold text-white">
                          Canal Público Fixo · <span className="font-mono text-[#E50914]">@lanoflix</span>
                        </p>
                        <p className="mt-0.5 text-xs text-zinc-400">
                          <span className="font-mono text-zinc-300">https://t.me/lanoflix</span> está fixado permanentemente na Web, celular e Smart TV.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={handleSyncFixedChannel}
                        disabled={channelBusy || isScanningTelegram}
                        className="inline-flex items-center justify-center gap-2 rounded-lg bg-[#E50914] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#B80710] disabled:opacity-50 whitespace-nowrap shrink-0"
                      >
                        {channelBusy || isScanningTelegram ? (
                          <>
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            Sincronizando...
                          </>
                        ) : (
                          <>
                            <RefreshCw className="h-3.5 w-3.5" />
                            Sincronizar @lanoflix
                          </>
                        )}
                      </button>
                    </div>
                    {channelSuccess ? (
                      <p className="text-xs text-emerald-400">{channelSuccess}</p>
                    ) : null}
                    {error ? (
                      <p className="text-xs text-red-300">{error}</p>
                    ) : null}
                  </div>

                  {!telegramStatus.fixedViaEnv || newSessionString ? (
                    <div className="rounded-xl border border-white/10 bg-[#17171F] p-4 space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <p className="text-xs font-medium text-zinc-200">
                          Para manter fixo em qualquer aparelho sem reconectar, salve como{' '}
                          <span className="font-mono text-white">TELEGRAM_SESSION</span> nos Secrets
                        </p>
                        <button
                          type="button"
                          onClick={handleCopySession}
                          disabled={exportingSession}
                          className="inline-flex items-center gap-1.5 rounded-md bg-white/10 px-3 py-1.5 text-xs font-medium text-white hover:bg-white/15 disabled:opacity-50 shrink-0"
                        >
                          {copiedSession ? (
                            <>
                              <Check className="h-3.5 w-3.5" /> Copiado
                            </>
                          ) : exportingSession ? (
                            <>
                              <Loader2 className="h-3.5 w-3.5 animate-spin" /> Copiando...
                            </>
                          ) : (
                            <>
                              <Copy className="h-3.5 w-3.5" /> Copiar chave fixa
                            </>
                          )}
                        </button>
                      </div>
                      {newSessionString ? (
                        <p className="font-mono text-[11px] text-zinc-400 truncate">
                          {newSessionString}
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : (
                <div className="space-y-5">
                  <div className="flex items-center gap-2 border-b border-white/[0.08] pb-3">
                    <button
                      type="button"
                      onClick={() => {
                        setAuthMethod('qr');
                        setError(null);
                      }}
                      className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors whitespace-nowrap ${
                        authMethod === 'qr'
                          ? 'bg-[#E11D48] text-white'
                          : 'bg-white/[0.05] text-zinc-300 hover:bg-white/10'
                      }`}
                    >
                      <QrCode className="h-3.5 w-3.5" />
                      QR Code (Recomendado)
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setAuthMethod('phone');
                        setError(null);
                      }}
                      className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors whitespace-nowrap ${
                        authMethod === 'phone'
                          ? 'bg-[#E11D48] text-white'
                          : 'bg-white/[0.05] text-zinc-300 hover:bg-white/10'
                      }`}
                    >
                      <Smartphone className="h-3.5 w-3.5" />
                      Telefone e código
                    </button>
                  </div>

                  {error ? (
                    <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-200">
                      {error}
                    </div>
                  ) : null}

                  {authMethod === 'qr' ? (
                    qrNeedsPassword ? (
                      <form onSubmit={handleVerifyQrPassword} className="space-y-4">
                        <p className="text-sm text-zinc-200">
                          Digite sua senha de verificação em duas etapas (2FA) do Telegram:
                        </p>
                        <input
                          type="password"
                          required
                          value={qrPassword}
                          onChange={(e) => setQrPassword(e.target.value)}
                          placeholder="Sua senha 2FA"
                          className="w-full rounded-lg border border-white/10 bg-[#09090C] px-4 py-2.5 text-sm text-white placeholder:text-zinc-500 focus:border-[#E11D48] focus:outline-none"
                        />
                        <button
                          type="submit"
                          disabled={busy}
                          className="inline-flex items-center gap-2 rounded-lg bg-[#E11D48] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#BE123C] disabled:opacity-50"
                        >
                          {busy ? 'Entrando...' : 'Confirmar'}
                        </button>
                      </form>
                    ) : (
                      <div className="flex flex-col sm:flex-row items-center gap-6 rounded-xl border border-white/10 bg-[#17171F] p-5">
                        <div className="flex h-52 w-52 shrink-0 items-center justify-center rounded-xl bg-white p-3">
                          {qrLoading ? (
                            <Loader2 className="h-8 w-8 animate-spin text-zinc-800" />
                          ) : qrDataUrl ? (
                            <img
                              src={qrDataUrl}
                              alt="QR Code Telegram"
                              className="h-full w-full object-contain"
                            />
                          ) : (
                            <button
                              type="button"
                              onClick={startQrLogin}
                              className="text-xs font-medium text-zinc-800 underline"
                            >
                              Gerar QR Code
                            </button>
                          )}
                        </div>
                        <div className="space-y-2.5 text-sm text-zinc-300">
                          <p className="font-semibold text-white">Entre pelo celular em segundos</p>
                          <ol className="list-decimal space-y-1.5 pl-4 text-xs sm:text-sm leading-relaxed">
                            <li>Abra o <strong>Telegram</strong> no celular.</li>
                            <li>Toque em <strong>Configurações → Dispositivos → Conectar Desktop</strong>.</li>
                            <li>Aponte a câmera para o QR Code.</li>
                          </ol>
                          <button
                            type="button"
                            onClick={startQrLogin}
                            disabled={qrLoading}
                            className="inline-flex items-center gap-1.5 text-xs text-zinc-400 hover:text-white pt-1"
                          >
                            <RefreshCw className={`h-3.5 w-3.5 ${qrLoading ? 'animate-spin' : ''}`} />
                            Gerar novo QR Code
                          </button>
                        </div>
                      </div>
                    )
                  ) : step === 'phone' ? (
                    <form onSubmit={(e) => handleSendCode(e, false)} className="space-y-4">
                      <div>
                        <label
                          htmlFor="tg-phone"
                          className="block text-sm font-medium text-zinc-200 mb-1.5"
                        >
                          Número do Telegram (com DDI)
                        </label>
                        <input
                          id="tg-phone"
                          type="tel"
                          required
                          value={phone}
                          onChange={(e) => setPhone(e.target.value)}
                          placeholder="+5511999999999"
                          className="w-full rounded-lg border border-white/10 bg-[#09090C] px-4 py-2.5 text-sm text-white font-mono placeholder:text-zinc-500 focus:border-[#E11D48] focus:outline-none"
                        />
                      </div>
                      <button
                        type="submit"
                        disabled={busy}
                        className="inline-flex items-center gap-2 rounded-lg bg-[#E11D48] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#BE123C] disabled:opacity-50"
                      >
                        {busy ? 'Enviando...' : 'Enviar código'}
                      </button>
                    </form>
                  ) : (
                    <form onSubmit={handleVerifyCode} className="space-y-4">
                      {step === 'code' ? (
                        <div className="space-y-2">
                          <label htmlFor="tg-code" className="block text-sm font-medium text-zinc-200">
                            Código de verificação
                          </label>
                          <p className="text-xs text-zinc-400">
                            {codeViaApp
                              ? 'Confira o chat oficial do Telegram no seu celular ou PC.'
                              : 'Código enviado via SMS.'}
                          </p>
                          <input
                            id="tg-code"
                            type="text"
                            inputMode="numeric"
                            required
                            value={code}
                            onChange={(e) => setCode(e.target.value)}
                            placeholder="12345"
                            className="w-full rounded-lg border border-white/10 bg-[#09090C] px-4 py-2.5 text-sm text-white font-mono tracking-widest focus:border-[#E11D48] focus:outline-none"
                          />
                        </div>
                      ) : (
                        <div>
                          <label htmlFor="tg-2fa" className="block text-sm font-medium text-zinc-200 mb-1.5">
                            Senha 2FA do Telegram
                          </label>
                          <input
                            id="tg-2fa"
                            type="password"
                            required
                            value={password}
                            onChange={(e) => setPassword(e.target.value)}
                            className="w-full rounded-lg border border-white/10 bg-[#09090C] px-4 py-2.5 text-sm text-white focus:border-[#E11D48] focus:outline-none"
                          />
                        </div>
                      )}
                      <div className="flex flex-wrap items-center gap-3">
                        <button
                          type="submit"
                          disabled={busy}
                          className="rounded-lg bg-[#E11D48] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#BE123C] disabled:opacity-50"
                        >
                          {busy ? 'Verificando...' : 'Conectar'}
                        </button>
                        {step === 'code' ? (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => handleSendCode(undefined, true)}
                            className="rounded-lg border border-white/10 px-3.5 py-2.5 text-xs text-zinc-300 hover:bg-white/[0.06]"
                          >
                            Tentar por SMS
                          </button>
                        ) : null}
                      </div>
                    </form>
                  )}
                </div>
              )}
            </div>
          ) : tab === 'gdrive' ? (
            <div className="space-y-5">
              {!driveAuthenticated ? (
                <div className="rounded-xl border border-white/10 bg-[#17171F] p-5 space-y-4">
                  <p className="text-sm font-semibold text-white">
                    Conecte seu Google Drive ao LANOFLIX
                  </p>
                  <p className="text-sm leading-relaxed text-zinc-300">
                    Crie ou escolha uma pasta no seu Google Drive com subpastas como{' '}
                    <span className="font-mono text-zinc-100">MOVIES</span>,{' '}
                    <span className="font-mono text-zinc-100">SÉRIES</span> e{' '}
                    <span className="font-mono text-zinc-100">KIDS</span>. O LANOFLIX lê tudo com
                    capas automáticas do TMDB e converte áudio 5.1 MKV ao vivo.
                  </p>
                  <div className="pt-1">
                    <GoogleSignInButton
                      onClick={onGoogleDriveSignIn}
                      loading={isConnectingDrive}
                    />
                  </div>
                </div>
              ) : (
                <div className="space-y-5">
                  <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-white/10 bg-[#17171F] p-5">
                    <div>
                      <div className="flex items-center gap-2">
                        <p className="text-sm font-semibold text-white">
                          Google Drive conectado
                        </p>
                        <span className="text-xs font-medium text-emerald-400">
                          Conexão direta ativa
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-zinc-400">
                        {driveUserEmail || 'Conta Google'}
                        {driveStats && driveStats.count > 0
                          ? ` · ${driveStats.count} vídeos · ${formatBytes(driveStats.totalBytes)}`
                          : ''}
                      </p>
                      {driveRenewMsg ? (
                        <p className="mt-1 text-xs text-emerald-400">{driveRenewMsg}</p>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {onRenewDriveSession ? (
                        <button
                          type="button"
                          onClick={async () => {
                            setRenewingDrive(true);
                            setDriveRenewMsg(null);
                            try {
                              await onRenewDriveSession();
                              setDriveRenewMsg('Acesso renovado por mais 1 hora sem perder o catálogo.');
                            } catch (err) {
                              setDriveRenewMsg(
                                err instanceof Error ? err.message : 'Não foi possível renovar o acesso.'
                              );
                            } finally {
                              setRenewingDrive(false);
                            }
                          }}
                          disabled={renewingDrive}
                          className="inline-flex items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2 text-xs font-medium text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50"
                        >
                          <RefreshCw className={`h-3.5 w-3.5 ${renewingDrive ? 'animate-spin' : ''}`} />
                          {renewingDrive ? 'Renovando...' : 'Renovar acesso'}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        onClick={onRefreshDrive}
                        disabled={isScanningDrive || !driveSelectedFolderId}
                        className="inline-flex items-center gap-2 rounded-lg bg-white/10 px-3.5 py-2 text-xs font-medium text-white hover:bg-white/15 disabled:opacity-50"
                      >
                        <RefreshCw
                          className={`h-3.5 w-3.5 ${isScanningDrive ? 'animate-spin' : ''}`}
                        />
                        {isScanningDrive ? 'Lendo...' : 'Atualizar'}
                      </button>
                      <button
                        type="button"
                        onClick={onGoogleDriveLogout}
                        className="inline-flex items-center gap-2 rounded-lg border border-white/10 px-3.5 py-2 text-xs font-medium text-zinc-300 hover:bg-white/[0.06] hover:text-white"
                      >
                        <LogOut className="h-3.5 w-3.5" />
                        Sair
                      </button>
                    </div>
                  </div>

                  <div className="space-y-2">
                    <label
                      htmlFor="modal-drive-folder"
                      className="block text-sm font-medium text-zinc-200"
                    >
                      Pasta no Google Drive
                    </label>
                    <select
                      id="modal-drive-folder"
                      value={driveSelectedFolderId}
                      onChange={(e) => onSelectDriveFolder(e.target.value)}
                      disabled={isScanningDrive}
                      className="w-full rounded-lg border border-white/10 bg-[#09090C] px-3.5 py-2.5 text-sm text-white focus:border-[#E11D48] focus:outline-none"
                    >
                      <option value="">Escolha uma pasta...</option>
                      <option value="all">Todos os vídeos do Meu Drive</option>
                      {driveFolders.map((f) => (
                        <option key={f.id} value={f.id}>
                          {f.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-5">
              {/* Mode selector: Fixed PC Network Server (TV) vs Local Browser Folder */}
              <div className="flex items-center gap-2 border-b border-white/[0.08] pb-3">
                <button
                  type="button"
                  onClick={() => {
                    setHdMode('network');
                    setPchdError(null);
                  }}
                  className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors whitespace-nowrap ${
                    hdMode === 'network'
                      ? 'bg-[#E11D48] text-white'
                      : 'bg-white/[0.05] text-zinc-300 hover:bg-white/10'
                  }`}
                >
                  <Tv className="h-3.5 w-3.5" />
                  Servidor Fixo (Smart TV e Rede)
                </button>
                <button
                  type="button"
                  onClick={() => setHdMode('browser')}
                  className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-medium transition-colors whitespace-nowrap ${
                    hdMode === 'browser'
                      ? 'bg-[#E11D48] text-white'
                      : 'bg-white/[0.05] text-zinc-300 hover:bg-white/10'
                  }`}
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  Pasta Local (este PC)
                </button>
              </div>

              {hdMode === 'network' ? (
                <div className="space-y-5">
                  {pchdStatus?.connected ? (
                    <div className="space-y-4">
                      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-white/10 bg-[#17171F] p-5">
                        <div>
                          <div className="flex items-center gap-2">
                            <p className="text-sm font-semibold text-white">
                              {pchdStatus.folderName || 'HD do PC'} conectado
                            </p>
                            <span className="text-xs font-medium text-emerald-400">
                              {pchdStatus.fixedViaEnv ? 'Fixo nos Secrets' : 'Sessão ativa'}
                            </span>
                          </div>
                          <p className="mt-1 text-xs text-zinc-400 font-mono tabular-nums">
                            {pchdStatus.originHost ? `${pchdStatus.originHost} · ` : ''}
                            {pchdStats?.count ?? pchdStatus.indexedCount ?? 0} vídeos ·{' '}
                            {formatBytes(pchdStats?.totalBytes ?? pchdStatus.totalBytes ?? 0)}
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={onRefreshPcHd}
                            disabled={isScanningPcHd}
                            className="inline-flex items-center gap-2 rounded-lg bg-white/10 px-3.5 py-2 text-xs font-medium text-white hover:bg-white/15 disabled:opacity-50"
                          >
                            <RefreshCw
                              className={`h-3.5 w-3.5 ${isScanningPcHd ? 'animate-spin' : ''}`}
                            />
                            {isScanningPcHd ? 'Lendo...' : 'Atualizar'}
                          </button>
                          {!pchdStatus.fixedViaEnv ? (
                            <button
                              type="button"
                              onClick={onDisconnectPcHd}
                              className="inline-flex items-center gap-2 rounded-lg border border-white/10 px-3.5 py-2 text-xs font-medium text-zinc-300 hover:bg-white/[0.06] hover:text-white"
                            >
                              <LogOut className="h-3.5 w-3.5" />
                              Desconectar
                            </button>
                          ) : null}
                        </div>
                      </div>

                      {!pchdStatus.fixedViaEnv ? (
                        <div className="rounded-xl border border-white/10 bg-[#17171F] p-4 space-y-1.5">
                          <p className="text-xs font-semibold text-white">
                            Quer deixar 100% automático na Smart TV sem precisar colar de novo?
                          </p>
                          <p className="text-xs leading-relaxed text-zinc-400">
                            Salve <span className="font-mono text-zinc-200">PC_HD_URL</span> e{' '}
                            <span className="font-mono text-zinc-200">PC_HD_TOKEN</span> nos Secrets
                            do aplicativo. Assim, ao abrir o LANOFLIX na TV, seu HD já aparece pronto
                            e fixado automaticamente.
                          </p>
                        </div>
                      ) : null}
                    </div>
                  ) : null}

                  {pchdStatus?.configured && !pchdStatus.connected && pchdStatus.error ? (
                    <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-200 leading-relaxed">
                      {pchdStatus.error}
                    </div>
                  ) : null}

                  {pchdError ? (
                    <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-200">
                      {pchdError}
                    </div>
                  ) : null}

                  {/* Step 1 & 2: Download and run on PC */}
                  <div className="rounded-xl border border-white/10 bg-[#17171F] p-5 space-y-4">
                    <div className="flex items-start gap-3">
                      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-amber-500/15 text-amber-400">
                        <Server className="h-4 w-4" />
                      </div>
                      <div className="space-y-1">
                        <p className="text-sm font-semibold text-white">
                          1. Baixe e rode o servidor fixo no seu computador
                        </p>
                        <p className="text-xs leading-relaxed text-zinc-400">
                          Coloque os dois arquivos na mesma pasta do PC e abra o{' '}
                          <span className="font-mono text-zinc-200">iniciar-lanoflix-hd.bat</span>.
                          Na primeira vez você informa o caminho fixo do seu HD (ex:{' '}
                          <span className="font-mono text-zinc-200">D:\Filmes</span>) e ele gera o
                          link <span className="font-mono text-zinc-200">https://</span> e o token
                          privado (somente leitura).
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2.5">
                      <button
                        type="button"
                        disabled={downloadingFile !== null}
                        onClick={() => handleDownloadPcKitFile('server')}
                        className="inline-flex items-center gap-2 rounded-lg border border-white/15 bg-white/[0.06] px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-white/10 disabled:opacity-50"
                      >
                        {downloadingFile === 'server' ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Download className="h-3.5 w-3.5" />
                        )}
                        Baixar lanoflix-hd-server.mjs
                      </button>

                      <button
                        type="button"
                        disabled={downloadingFile !== null}
                        onClick={() => handleDownloadPcKitFile('bat')}
                        className="inline-flex items-center gap-2 rounded-lg border border-white/15 bg-white/[0.06] px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-white/10 disabled:opacity-50"
                      >
                        {downloadingFile === 'bat' ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Download className="h-3.5 w-3.5" />
                        )}
                        Baixar iniciar-lanoflix-hd.bat (Windows)
                      </button>
                    </div>
                  </div>

                  {/* Step 3: Connect form */}
                  <form onSubmit={handleSubmitPcHd} className="space-y-4">
                    <p className="text-sm font-semibold text-white">
                      2. Conecte o endereço do seu PC ao LANOFLIX
                    </p>

                    <div className="space-y-3">
                      <div>
                        <label
                          htmlFor="pchd-url"
                          className="block text-xs font-medium text-zinc-300 mb-1.5"
                        >
                          Endereço HTTPS do servidor (link do túnel Cloudflare)
                        </label>
                        <input
                          id="pchd-url"
                          type="url"
                          required
                          value={pchdUrl}
                          onChange={(e) => setPchdUrl(e.target.value)}
                          placeholder="https://exemplo-hd.trycloudflare.com"
                          className="w-full rounded-lg border border-white/10 bg-[#09090C] px-3.5 py-2.5 text-sm text-white font-mono placeholder:text-zinc-500 focus:border-[#E11D48] focus:outline-none"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor="pchd-token"
                          className="block text-xs font-medium text-zinc-300 mb-1.5"
                        >
                          Token de acesso (exibido na janela do servidor)
                        </label>
                        <input
                          id="pchd-token"
                          type="password"
                          required
                          minLength={16}
                          value={pchdToken}
                          onChange={(e) => setPchdToken(e.target.value)}
                          placeholder="Cole o token gerado pelo lanoflix-hd-server.mjs"
                          className="w-full rounded-lg border border-white/10 bg-[#09090C] px-3.5 py-2.5 text-sm text-white font-mono placeholder:text-zinc-500 focus:border-[#E11D48] focus:outline-none"
                        />
                      </div>

                      <div>
                        <label
                          htmlFor="pchd-label"
                          className="block text-xs font-medium text-zinc-300 mb-1.5"
                        >
                          Nome da biblioteca (opcional)
                        </label>
                        <input
                          id="pchd-label"
                          type="text"
                          maxLength={60}
                          value={pchdLabel}
                          onChange={(e) => setPchdLabel(e.target.value)}
                          placeholder="Ex: HD 4TB Filmes"
                          className="w-full rounded-lg border border-white/10 bg-[#09090C] px-3.5 py-2.5 text-sm text-white placeholder:text-zinc-500 focus:border-[#E11D48] focus:outline-none"
                        />
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                      <button
                        type="submit"
                        disabled={pchdConnecting}
                        className="inline-flex items-center gap-2 rounded-lg bg-[#E11D48] px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#BE123C] disabled:opacity-50"
                      >
                        {pchdConnecting ? (
                          <>
                            <Loader2 className="h-4 w-4 animate-spin" />
                            Conectando...
                          </>
                        ) : (
                          'Conectar HD do PC'
                        )}
                      </button>

                      <p className="text-[11px] text-zinc-400">
                        Para fixar permanentemente na TV, salve{' '}
                        <span className="font-mono text-zinc-200">PC_HD_URL</span> e{' '}
                        <span className="font-mono text-zinc-200">PC_HD_TOKEN</span> nos Secrets.
                      </p>
                    </div>
                  </form>
                </div>
              ) : (
                <div className="space-y-5">
                  <div className="rounded-xl border border-white/10 bg-[#17171F] p-5 space-y-3">
                    <p className="text-sm font-semibold text-white">
                      Leitura direta neste computador (sem servidor e sem upload)
                    </p>
                    <p className="text-sm leading-relaxed text-zinc-300">
                      Selecione a pasta principal do seu HD contendo{' '}
                      <span className="font-mono text-zinc-100">MOVIES</span>,{' '}
                      <span className="font-mono text-zinc-100">SÉRIES</span> ou{' '}
                      <span className="font-mono text-zinc-100">KIDS</span>. Ideal quando você está
                      assistindo diretamente neste mesmo PC (ex: ligado na TV via HDMI).
                    </p>

                    <div className="flex flex-wrap items-center gap-3 pt-2">
                      <button
                        type="button"
                        disabled={isScanningLocal}
                        onClick={onOpenLocalFolder}
                        className="inline-flex items-center gap-2 rounded-lg bg-[#E11D48] px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#BE123C] disabled:opacity-50"
                      >
                        <FolderOpen className="h-4 w-4" />
                        {isScanningLocal
                          ? 'Lendo pasta do HD...'
                          : localStats && localStats.count > 0
                            ? 'Trocar pasta do HD'
                            : 'Escolher pasta deste PC'}
                      </button>

                      {savedLocalFolderName && (!localStats || localStats.count === 0) ? (
                        <button
                          type="button"
                          disabled={isScanningLocal}
                          onClick={onReconnectSavedLocal}
                          className="inline-flex items-center gap-2 rounded-lg border border-white/15 bg-white/[0.06] px-4 py-2.5 text-sm font-medium text-white hover:bg-white/10 disabled:opacity-50"
                        >
                          Reconectar &ldquo;{savedLocalFolderName}&rdquo;
                        </button>
                      ) : null}

                      {(localStats && localStats.count > 0) || savedLocalFolderName ? (
                        <button
                          type="button"
                          onClick={onClearLocal}
                          className="rounded-lg border border-white/10 px-4 py-2.5 text-sm text-zinc-300 transition-colors hover:bg-white/[0.06] hover:text-white"
                        >
                          Desalocar HD
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {localStats && localStats.count > 0 ? (
                    <p className="text-xs text-zinc-400 font-mono tabular-nums">
                      Pasta alocada:{' '}
                      <span className="text-zinc-200">{localFolderName || 'HD Local'}</span> ·{' '}
                      {localStats.count} vídeos · {formatBytes(localStats.totalBytes)}
                    </p>
                  ) : null}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
