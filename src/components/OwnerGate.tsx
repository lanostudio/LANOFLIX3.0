import { ArrowLeft, CheckCircle2, Cloud, HardDrive, Loader2, Lock, RefreshCw, Send, Tv } from './Icons.tsx';
import QRCode from 'qrcode';
import { useCallback, useEffect, useState } from 'react';
import type { OwnerCloudConfig } from '../utils/firebaseSync.ts';
import {
  authorizeTvPairing,
  pollTvPairing,
  startTvPairing,
} from '../utils/googleDrive.ts';
import { GoogleSignInButton } from './GoogleSignInButton.tsx';
import { LanoflixLogo } from './TopBar.tsx';

const HERO_STAGE_IMAGE = '/src/assets/images/cinema_stage_backdrop_1796743180884.jpg';

export interface TvPairedPayload {
  ownerToken: string;
  driveSessionId: string;
  accessToken: string;
  hasFfmpeg?: boolean;
  pinnedConfig?: OwnerCloudConfig;
  user: { email: string; displayName: string; photoLink: string | null };
}

interface OwnerGateProps {
  loading: boolean;
  error: string | null;
  pairIdParam?: string | null;
  onSignIn: () => Promise<void>;
  onTvPaired: (payload: TvPairedPayload) => void;
  onClearPairParam?: () => void;
}

export function OwnerGate({
  loading,
  error,
  pairIdParam,
  onSignIn,
  onTvPaired,
  onClearPairParam,
}: OwnerGateProps) {
  // TV waiting for phone authorization
  const [tvMode, setTvMode] = useState(false);
  const [tvQrDataUrl, setTvQrDataUrl] = useState<string | null>(null);
  const [tvShortCode, setTvShortCode] = useState<string | null>(null);
  const [tvPairSession, setTvPairSession] = useState<{ pairId: string; tvSecret: string } | null>(null);
  const [tvLoading, setTvLoading] = useState(false);
  const [tvError, setTvError] = useState<string | null>(null);

  // Phone authorizing TV via ?pair=... or manual code
  const [authorizeBusy, setAuthorizeBusy] = useState(false);
  const [authorizeDone, setAuthorizeDone] = useState(false);
  const [authorizeError, setAuthorizeError] = useState<string | null>(null);
  const [manualCode, setManualCode] = useState('');

  const beginTvPairing = useCallback(async () => {
    setTvLoading(true);
    setTvError(null);
    try {
      const { pairId, tvSecret, shortCode } = await startTvPairing();
      const targetUrl = `${window.location.origin}/?pair=${encodeURIComponent(pairId)}`;
      const dataUrl = await QRCode.toDataURL(targetUrl, {
        width: 240,
        margin: 2,
        color: { dark: '#09090C', light: '#FFFFFF' },
      });
      setTvQrDataUrl(dataUrl);
      setTvShortCode(shortCode);
      setTvPairSession({ pairId, tvSecret });
    } catch (err) {
      setTvError(err instanceof Error ? err.message : 'Não foi possível gerar o QR Code da TV.');
      setTvPairSession(null);
    } finally {
      setTvLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!tvMode || !tvPairSession) return;

    let cancelled = false;
    const timer = window.setInterval(async () => {
      if (cancelled) return;
      try {
        const res = await pollTvPairing(tvPairSession.pairId, tvPairSession.tvSecret);
        if (cancelled) return;
        if (res.status === 'authorized') {
          window.clearInterval(timer);
          onTvPaired({
            ownerToken: res.ownerToken,
            driveSessionId: res.driveSessionId,
            accessToken: res.accessToken,
            hasFfmpeg: res.hasFfmpeg,
            pinnedConfig: res.pinnedConfig,
            user: res.user,
          });
        } else if (res.status === 'expired') {
          window.clearInterval(timer);
          setTvPairSession(null);
          setTvError('Código expirado. Gere um novo QR Code para conectar a TV.');
        }
      } catch {
        // retry on next interval
      }
    }, 2000);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [tvMode, tvPairSession, onTvPaired]);

  const handleAuthorizeTv = async () => {
    setAuthorizeError(null);
    setAuthorizeBusy(true);
    try {
      const target = pairIdParam ? { pairId: pairIdParam } : { code: manualCode };
      await authorizeTvPairing(target);
      setAuthorizeDone(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Não foi possível liberar a Smart TV.';
      if (!msg.includes('popup-closed-by-user')) {
        setAuthorizeError(msg);
      }
    } finally {
      setAuthorizeBusy(false);
    }
  };

  // Phone-side authorization screen when opened via ?pair=...
  if (pairIdParam) {
    return (
      <div className="relative min-h-screen w-full overflow-hidden bg-[#070709] text-[#F4F4F5] flex flex-col items-center justify-center px-6 py-12">
        <img
          src={HERO_STAGE_IMAGE}
          alt="Sala de cinema particular escura"
          className="absolute inset-0 h-full w-full object-cover object-center opacity-45"
        />
        <div className="absolute inset-0 bg-gradient-to-b from-[#070709]/80 via-[#070709]/85 to-[#070709]" />

        <div className="relative z-10 w-full max-w-md rounded-2xl border border-white/10 bg-[#111116]/90 p-8 sm:p-10 backdrop-blur-xl shadow-2xl">
          <div className="flex flex-col items-center text-center">
            <div className="mb-6">
              <LanoflixLogo className="h-11 sm:h-12 w-auto" />
            </div>

            {authorizeDone ? (
              <div className="space-y-4">
                <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-400">
                  <CheckCircle2 className="h-8 w-8" />
                </div>
                <h1 className="font-display text-2xl font-bold text-white">
                  Smart TV liberada!
                </h1>
                <p className="text-sm leading-relaxed text-zinc-400">
                  Sua TV entrará automaticamente em poucos segundos. Você já pode fechar esta tela
                  ou continuar neste aparelho.
                </p>
                {onClearPairParam ? (
                  <button
                    type="button"
                    onClick={onClearPairParam}
                    className="mt-2 inline-flex items-center justify-center rounded-xl border border-white/15 bg-white/[0.06] px-5 py-2.5 text-sm font-medium text-white hover:bg-white/10"
                  >
                    Entrar também neste aparelho
                  </button>
                ) : null}
              </div>
            ) : (
              <>
                <div className="inline-flex items-center gap-1.5 text-xs font-medium tracking-widest uppercase text-zinc-400">
                  <Tv className="h-3.5 w-3.5 text-[#E11D48]" />
                  <span>Autorizar Smart TV</span>
                </div>

                <h1 className="mt-3 font-display text-2xl font-bold tracking-tight text-white [text-wrap:balance]">
                  Liberar LANOFLIX na sua TV
                </h1>

                <p className="mt-3 text-sm leading-relaxed text-zinc-400">
                  Entre com sua conta Google autorizada neste celular para liberar o acesso na sua
                  Smart TV sem precisar digitar senha no controle remoto.
                </p>

                {authorizeError ? (
                  <div className="mt-6 w-full rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-left text-xs sm:text-sm text-red-200">
                    {authorizeError}
                  </div>
                ) : null}

                <div className="mt-7 w-full">
                  <GoogleSignInButton
                    onClick={handleAuthorizeTv}
                    loading={authorizeBusy}
                    label="Entrar e liberar TV"
                    fullWidth
                  />
                </div>

                {onClearPairParam ? (
                  <button
                    type="button"
                    onClick={onClearPairParam}
                    className="mt-5 text-xs text-zinc-400 hover:text-white transition-colors"
                  >
                    Cancelar e entrar normalmente
                  </button>
                ) : null}
              </>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="relative min-h-screen w-full overflow-hidden bg-[#070709] text-[#F4F4F5] flex flex-col items-center justify-center px-6 py-12">
      <img
        src={HERO_STAGE_IMAGE}
        alt="Sala de cinema particular escura"
        className="absolute inset-0 h-full w-full object-cover object-center opacity-45"
      />
      <div className="absolute inset-0 bg-gradient-to-b from-[#070709]/80 via-[#070709]/85 to-[#070709]" />

      <div className="relative z-10 w-full max-w-md rounded-2xl border border-white/10 bg-[#111116]/90 p-8 sm:p-10 backdrop-blur-xl shadow-2xl">
        <div className="flex flex-col items-center text-center">
          <div className="mb-6">
            <LanoflixLogo className="h-11 sm:h-12 w-auto" />
          </div>

          {tvMode ? (
            <div className="w-full space-y-5">
              <div className="inline-flex items-center gap-1.5 text-xs font-medium tracking-widest uppercase text-zinc-400">
                <Tv className="h-3.5 w-3.5 text-[#E11D48]" />
                <span>Conectar Smart TV</span>
              </div>

              <h1 className="font-display text-2xl font-bold tracking-tight text-white [text-wrap:balance]">
                Escaneie com a câmera do celular
              </h1>

              <p className="text-sm leading-relaxed text-zinc-400">
                Aponte a câmera do celular para o QR Code abaixo e confirme sua conta Google para
                entrar na TV instantaneamente.
              </p>

              <div className="mx-auto flex h-52 w-52 items-center justify-center rounded-2xl bg-white p-3 shadow-lg">
                {tvLoading ? (
                  <Loader2 className="h-8 w-8 animate-spin text-zinc-800" />
                ) : tvQrDataUrl ? (
                  <img
                    src={tvQrDataUrl}
                    alt="QR Code para conectar Smart TV"
                    className="h-full w-full object-contain"
                  />
                ) : (
                  <button
                    type="button"
                    onClick={beginTvPairing}
                    className="text-xs font-medium text-zinc-800 underline"
                  >
                    Gerar QR Code
                  </button>
                )}
              </div>

              {tvShortCode ? (
                <div className="space-y-1">
                  <p className="text-xs text-zinc-500">Código da sessão</p>
                  <p className="font-mono text-xl font-semibold tracking-[0.28em] text-white">
                    {tvShortCode}
                  </p>
                </div>
              ) : null}

              {tvError ? (
                <div className="w-full rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-xs text-red-200">
                  {tvError}
                </div>
              ) : null}

              <div className="flex items-center justify-center gap-4 pt-1">
                <button
                  type="button"
                  onClick={beginTvPairing}
                  disabled={tvLoading}
                  className="inline-flex items-center gap-1.5 text-xs text-zinc-300 hover:text-white transition-colors"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${tvLoading ? 'animate-spin' : ''}`} />
                  Novo código
                </button>
                <span className="text-zinc-600">·</span>
                <button
                  type="button"
                  onClick={() => {
                    setTvMode(false);
                    setTvPairSession(null);
                    setTvError(null);
                  }}
                  className="inline-flex items-center gap-1.5 text-xs text-zinc-400 hover:text-white transition-colors"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  Voltar
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="inline-flex items-center gap-1.5 text-xs font-medium tracking-widest uppercase text-zinc-400">
                <Lock className="h-3.5 w-3.5 text-[#E50914]" />
                <span>Acesso privado</span>
              </div>

              <h1 className="mt-3 font-display text-2xl sm:text-3xl font-bold tracking-tight text-white [text-wrap:balance]">
                Seu cinema particular em qualquer tela
              </h1>

              <p className="mt-3 text-sm leading-relaxed text-zinc-400">
                Entre com sua conta Google autorizada ou conecte sua Smart TV pelo QR Code para
                assistir aos filmes e séries do seu canal público do Telegram.
              </p>

              {error ? (
                <div className="mt-6 w-full rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-left text-xs sm:text-sm text-red-200">
                  {error}
                </div>
              ) : null}

              <div className="mt-7 w-full space-y-3">
                <GoogleSignInButton onClick={onSignIn} loading={loading} fullWidth />

                <button
                  type="button"
                  onClick={() => {
                    setTvMode(true);
                    void beginTvPairing();
                  }}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-white/15 bg-white/[0.04] px-4 py-2.5 text-xs sm:text-sm font-medium text-zinc-200 transition-colors hover:bg-white/[0.08] hover:text-white"
                >
                  <Tv className="h-4 w-4 text-[#E50914]" />
                  Conectar Smart TV pelo celular (QR Code)
                </button>
              </div>

              {/* Optional manual code entry when authorizing a TV from another phone/browser */}
              <details className="mt-5 w-full text-left">
                <summary className="cursor-pointer list-none text-center text-xs text-zinc-500 hover:text-zinc-300 transition-colors">
                  Tenho um código de 6 dígitos da minha TV
                </summary>
                <div className="mt-3 flex items-center gap-2">
                  <input
                    type="text"
                    maxLength={6}
                    value={manualCode}
                    onChange={(e) => setManualCode(e.target.value.toUpperCase())}
                    placeholder="ABC123"
                    aria-label="Código da TV"
                    className="w-full rounded-lg border border-white/10 bg-[#09090C] px-3 py-2 text-center font-mono text-sm tracking-widest text-white uppercase placeholder:text-zinc-600 focus:border-[#E50914] focus:outline-none"
                  />
                  <button
                    type="button"
                    disabled={authorizeBusy || manualCode.trim().length < 6}
                    onClick={handleAuthorizeTv}
                    className="shrink-0 rounded-lg bg-[#E50914] px-4 py-2 text-xs font-semibold text-white hover:bg-[#B80710] disabled:opacity-50"
                  >
                    {authorizeBusy ? 'Liberando...' : 'Liberar TV'}
                  </button>
                </div>
                {authorizeError ? (
                  <p className="mt-2 text-xs text-red-300">{authorizeError}</p>
                ) : null}
                {authorizeDone ? (
                  <p className="mt-2 text-xs text-emerald-400">TV liberada com sucesso!</p>
                ) : null}
              </details>

              <div className="mt-7 w-full border-t border-white/[0.08] pt-5 flex items-center justify-center gap-6 text-xs text-zinc-400">
                <span className="inline-flex items-center gap-1.5 text-zinc-200 font-medium">
                  <Send className="h-3.5 w-3.5 text-[#E50914]" />
                  Canal Telegram
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <Cloud className="h-3.5 w-3.5 text-sky-400" />
                  Google Drive
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <HardDrive className="h-3.5 w-3.5 text-amber-400" />
                  HD do PC
                </span>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
