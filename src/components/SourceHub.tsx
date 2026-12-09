import { ArrowRight, Cloud, FolderOpen, HardDrive, Loader2, Send, Server } from './Icons.tsx';
import { useState } from 'react';
import type {
  GoogleDriveFolderSummary,
  MediaSource,
  PcHdStatusResponse,
  TelegramStatusResponse,
} from '../types/media.ts';
import { formatBytes } from '../utils/filenameParser.ts';

const HERO_STAGE_IMAGE = '/src/assets/images/cinema_stage_backdrop_1796743180884.jpg';

interface SourceHubProps {
  ownerDisplayName?: string | null;
  ownerEmail?: string | null;

  // Telegram
  telegramStatus: TelegramStatusResponse | null;
  tgCount: number;
  tgTotalBytes: number;
  isScanningTelegram: boolean;
  onEnterTelegram: () => void;
  onConfigureTelegram: () => void;

  // Google Drive (already authenticated via unified entrance login)
  driveFolders: GoogleDriveFolderSummary[];
  driveSelectedFolderId: string;
  driveSelectedFolderName: string | null;
  driveCount: number;
  driveTotalBytes: number;
  isScanningDrive: boolean;
  onSelectDriveFolder: (folderId: string) => Promise<void>;
  onEnterDrive: () => void;

  // Local HD + Fixed PC HD Network Server (for Smart TV)
  pchdStatus: PcHdStatusResponse | null;
  pchdCount: number;
  pchdTotalBytes: number;
  isScanningPcHd: boolean;
  onEnterPcHd: () => void;
  onConfigurePcHd: () => void;

  localFolderName: string | null;
  savedLocalFolderName: string | null;
  localCount: number;
  localTotalBytes: number;
  isScanningLocal: boolean;
  onOpenLocalFolder: () => Promise<void>;
  onReconnectSavedLocal: () => Promise<void>;
  onEnterLocal: () => void;

  onQuickChooseSource?: (source: MediaSource) => void;
}

export function SourceHub({
  ownerDisplayName,
  ownerEmail,
  telegramStatus,
  tgCount,
  tgTotalBytes,
  isScanningTelegram,
  onEnterTelegram,
  onConfigureTelegram,
  driveFolders,
  driveSelectedFolderId,
  driveSelectedFolderName,
  driveCount,
  driveTotalBytes,
  isScanningDrive,
  onSelectDriveFolder,
  onEnterDrive,
  pchdStatus,
  pchdCount,
  pchdTotalBytes,
  isScanningPcHd,
  onEnterPcHd,
  onConfigurePcHd,
  localFolderName,
  savedLocalFolderName,
  localCount,
  localTotalBytes,
  isScanningLocal,
  onOpenLocalFolder,
  onReconnectSavedLocal,
  onEnterLocal,
}: SourceHubProps) {
  const tgReady = Boolean(telegramStatus?.authenticated);
  const pchdReady = Boolean(pchdStatus?.connected);
  const [changingDriveFolder, setChangingDriveFolder] = useState(false);

  const hasFixedDriveFolder = Boolean(driveSelectedFolderId);
  const showDrivePicker = !hasFixedDriveFolder || changingDriveFolder;
  const resolvedDriveName =
    driveSelectedFolderName ||
    (driveSelectedFolderId === 'all'
      ? 'Meu Drive'
      : driveFolders.find((f) => f.id === driveSelectedFolderId)?.name || 'Google Drive');

  return (
    <section className="relative min-h-[calc(100vh-73px)] w-full overflow-hidden flex items-center">
      <img
        src={HERO_STAGE_IMAGE}
        alt="Sala de cinema particular escura"
        className="absolute inset-0 h-full w-full object-cover object-center opacity-50"
      />
      <div className="absolute inset-0 bg-gradient-to-b from-[#070709]/80 via-[#070709]/85 to-[#070709]" />

      <div className="relative z-10 mx-auto w-full max-w-[1320px] px-6 py-14 md:px-10">
        <div className="max-w-2xl space-y-3 mb-10">
          <p className="text-xs font-medium tracking-widest uppercase text-[#E11D48]">
            {ownerDisplayName
              ? `Bem-vindo, ${ownerDisplayName}`
              : ownerEmail
                ? ownerEmail
                : 'Suas bibliotecas pessoais'}
          </p>
          <h1 className="font-display text-3xl sm:text-4xl lg:text-5xl font-bold tracking-tight text-white [text-wrap:balance]">
            Onde você quer assistir hoje?
          </h1>
          <p className="text-sm sm:text-base text-zinc-300 leading-relaxed">
            Suas fontes estão conectadas com os caminhos salvos. Escolha entre Telegram, Google
            Drive ou seu HD Local.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
          {/* CARD 1: TELEGRAM PUBLIC CHANNEL */}
          <div className="group flex flex-col justify-between rounded-2xl border border-[#E50914]/35 bg-[#111116]/90 p-6 backdrop-blur-md transition-all duration-200 hover:border-[#E50914]/70 hover:bg-[#15151C]/95">
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-[#E50914]/15 text-[#E50914]">
                  <Send className="h-6 w-6" />
                </div>
                {tgReady ? (
                  <span className="font-mono text-xs font-medium text-emerald-400">
                    @lanoflix · Fixo
                  </span>
                ) : (
                  <span className="font-mono text-xs text-zinc-400">@lanoflix · Fixo</span>
                )}
              </div>

              <div>
                <h2 className="font-display text-xl font-semibold text-white">
                  Telegram · @lanoflix
                </h2>
                <p className="mt-1.5 text-sm leading-relaxed text-zinc-400">
                  {tgReady ? (
                    <>
                      Transmitindo direto de{' '}
                      <span className="font-mono text-zinc-200">t.me/lanoflix</span> com streaming
                      fluido multi-conexão e compatibilidade automática para TV e celular.
                    </>
                  ) : (
                    'O canal público t.me/lanoflix já está fixo na plataforma. Conecte sua conta Telegram via QR Code para abrir o catálogo.'
                  )}
                </p>
              </div>

              {tgReady && (tgCount > 0 || isScanningTelegram) ? (
                <p className="font-mono text-xs tabular-nums text-zinc-400">
                  {isScanningTelegram
                    ? 'Sincronizando @lanoflix...'
                    : `${tgCount} títulos · ${formatBytes(tgTotalBytes)}`}
                </p>
              ) : null}
            </div>

            <div className="mt-6 pt-5 border-t border-white/[0.06] space-y-2.5">
              {tgReady ? (
                <>
                  <button
                    type="button"
                    onClick={onEnterTelegram}
                    disabled={isScanningTelegram && tgCount === 0}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#E50914] px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-[#B80710] disabled:opacity-60"
                  >
                    {isScanningTelegram && tgCount === 0 ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        Carregando @lanoflix...
                      </>
                    ) : (
                      <>
                        Entrar em @lanoflix
                        <ArrowRight className="h-4 w-4" />
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={onConfigureTelegram}
                    className="w-full text-center text-xs text-zinc-400 hover:text-white transition-colors py-1"
                  >
                    Gerenciar conexão Telegram
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={onConfigureTelegram}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#E50914] px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-[#B80710]"
                >
                  Conectar Telegram (QR Code)
                  <ArrowRight className="h-4 w-4" />
                </button>
              )}
            </div>
          </div>

          {/* CARD 2: GOOGLE DRIVE (Fixed folder, already authenticated via entrance login) */}
          <div className="group flex flex-col justify-between rounded-2xl border border-white/10 bg-[#111116]/90 p-6 backdrop-blur-md transition-all duration-200 hover:border-[#E11D48]/60 hover:bg-[#15151C]/95">
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-sky-500/15 text-sky-400">
                  <Cloud className="h-6 w-6" />
                </div>
                {hasFixedDriveFolder ? (
                  <span className="text-xs font-medium text-emerald-400">Fixado</span>
                ) : (
                  <span className="text-xs text-sky-400">Conectado</span>
                )}
              </div>

              <div>
                <h2 className="font-display text-xl font-semibold text-white">Google Drive</h2>
                <p className="mt-1.5 text-sm leading-relaxed text-zinc-400">
                  {hasFixedDriveFolder ? (
                    <>
                      Pasta fixa <span className="text-zinc-200">{resolvedDriveName}</span> com
                      capas automáticas e reprodução direta de MKV/Dual Áudio.
                    </>
                  ) : (
                    'Escolha uma única vez a pasta dos seus filmes e séries no Drive para deixá-la salva.'
                  )}
                </p>
              </div>

              {showDrivePicker ? (
                <div className="space-y-2">
                  <label htmlFor="hub-drive-folder" className="block text-xs text-zinc-400">
                    {hasFixedDriveFolder ? 'Trocar pasta fixa no Drive' : 'Fixar pasta do Google Drive'}
                  </label>
                  <select
                    id="hub-drive-folder"
                    value={driveSelectedFolderId}
                    onChange={async (e) => {
                      const val = e.target.value;
                      if (!val) return;
                      setChangingDriveFolder(false);
                      await onSelectDriveFolder(val);
                    }}
                    disabled={isScanningDrive}
                    className="w-full rounded-lg border border-white/10 bg-[#09090C] px-3 py-2 text-xs text-white focus:border-[#E11D48] focus:outline-none"
                  >
                    <option value="">Selecione uma pasta...</option>
                    <option value="all">Todos os vídeos do Meu Drive</option>
                    {driveFolders.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.name}
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <p className="font-mono text-xs tabular-nums text-zinc-400">
                  {isScanningDrive
                    ? 'Sincronizando pasta do Drive...'
                    : driveCount > 0
                      ? `${driveCount} títulos · ${formatBytes(driveTotalBytes)}`
                      : `Pasta: ${resolvedDriveName}`}
                </p>
              )}
            </div>

            <div className="mt-6 pt-5 border-t border-white/[0.06] space-y-2.5">
              <button
                type="button"
                onClick={onEnterDrive}
                disabled={isScanningDrive || !hasFixedDriveFolder}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#E11D48] px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-[#BE123C] disabled:opacity-50"
              >
                {isScanningDrive ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" />
                    Carregando Google Drive...
                  </>
                ) : (
                  <>
                    Abrir Google Drive
                    <ArrowRight className="h-4 w-4" />
                  </>
                )}
              </button>

              {hasFixedDriveFolder ? (
                <button
                  type="button"
                  onClick={() => setChangingDriveFolder((v) => !v)}
                  disabled={isScanningDrive}
                  className="w-full text-center text-xs text-zinc-400 hover:text-white transition-colors py-1"
                >
                  {changingDriveFolder ? 'Cancelar troca' : 'Trocar pasta fixa'}
                </button>
              ) : null}
            </div>
          </div>

          {/* CARD 3: FIXED PC HD NETWORK SERVER (TV & WEB) + LOCAL FOLDER FALLBACK */}
          <div className="group flex flex-col justify-between rounded-2xl border border-white/10 bg-[#111116]/90 p-6 backdrop-blur-md transition-all duration-200 hover:border-[#E11D48]/60 hover:bg-[#15151C]/95">
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-amber-500/15 text-amber-400">
                  <HardDrive className="h-6 w-6" />
                </div>
                {pchdReady ? (
                  <span className="text-xs font-medium text-emerald-400">
                    {pchdStatus?.fixedViaEnv ? 'Fixado · TV' : 'Conectado · TV'}
                  </span>
                ) : pchdStatus?.configured ? (
                  <span className="text-xs font-medium text-amber-400">PC offline</span>
                ) : localCount > 0 || savedLocalFolderName ? (
                  <span className="text-xs font-medium text-emerald-400">Pasta local</span>
                ) : (
                  <span className="text-xs text-zinc-500">TV &amp; PC</span>
                )}
              </div>

              <div>
                <h2 className="font-display text-xl font-semibold text-white">
                  HD do PC / Servidor Fixo
                </h2>
                <p className="mt-1.5 text-sm leading-relaxed text-zinc-400">
                  {pchdReady ? (
                    <>
                      Pasta fixa{' '}
                      <span className="text-zinc-200">{pchdStatus?.folderName || 'HD do PC'}</span>{' '}
                      ativa pela rede — assista na sua Smart TV sem sincronizar manualmente.
                    </>
                  ) : pchdStatus?.configured ? (
                    <>
                      Servidor fixo configurado (
                      <span className="text-zinc-200">{pchdStatus.folderName || 'HD do PC'}</span>
                      ), mas o computador está offline no momento.
                    </>
                  ) : savedLocalFolderName || localFolderName ? (
                    <>
                      Pasta local{' '}
                      <span className="text-zinc-200">{localFolderName || savedLocalFolderName}</span>{' '}
                      neste computador, ou fixe o servidor do PC para assistir na Smart TV.
                    </>
                  ) : (
                    'Fixe o HD do seu computador via servidor local para assistir direto na Smart TV sem precisar escolher pasta toda vez.'
                  )}
                </p>
              </div>

              {pchdReady && (pchdCount > 0 || isScanningPcHd) ? (
                <p className="font-mono text-xs tabular-nums text-zinc-400">
                  {isScanningPcHd
                    ? 'Sincronizando HD do PC...'
                    : `${pchdCount} títulos · ${formatBytes(pchdTotalBytes)}`}
                </p>
              ) : localCount > 0 ? (
                <p className="font-mono text-xs tabular-nums text-zinc-400">
                  {localCount} títulos · {formatBytes(localTotalBytes)}
                </p>
              ) : savedLocalFolderName ? (
                <p className="font-mono text-xs text-zinc-400">
                  Pasta local: <span className="text-zinc-200">{savedLocalFolderName}</span>
                </p>
              ) : null}
            </div>

            <div className="mt-6 pt-5 border-t border-white/[0.06] space-y-2.5">
              {pchdReady ? (
                <>
                  <button
                    type="button"
                    onClick={onEnterPcHd}
                    disabled={isScanningPcHd && pchdCount === 0}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#E11D48] px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-[#BE123C] disabled:opacity-60"
                  >
                    {isScanningPcHd && pchdCount === 0 ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        Carregando HD do PC...
                      </>
                    ) : (
                      <>
                        Abrir {pchdStatus?.folderName || 'HD do PC'}
                        <ArrowRight className="h-4 w-4" />
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={onConfigurePcHd}
                    className="w-full text-center text-xs text-zinc-400 hover:text-white transition-colors py-1"
                  >
                    Configurar servidor ou pasta local
                  </button>
                </>
              ) : localCount > 0 ? (
                <>
                  <button
                    type="button"
                    onClick={onEnterLocal}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#E11D48] px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-[#BE123C]"
                  >
                    Abrir {localFolderName || 'HD Local'}
                    <ArrowRight className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={onConfigurePcHd}
                    className="w-full text-center text-xs text-zinc-400 hover:text-white transition-colors py-1"
                  >
                    Fixar servidor para Smart TV
                  </button>
                </>
              ) : savedLocalFolderName ? (
                <>
                  <button
                    type="button"
                    onClick={onReconnectSavedLocal}
                    disabled={isScanningLocal}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[#E11D48] px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-[#BE123C] disabled:opacity-60"
                  >
                    {isScanningLocal ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" />
                        Lendo HD...
                      </>
                    ) : (
                      <>
                        Abrir {savedLocalFolderName}
                        <ArrowRight className="h-4 w-4" />
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={onConfigurePcHd}
                    className="w-full text-center text-xs text-zinc-400 hover:text-white transition-colors py-1"
                  >
                    Fixar servidor para Smart TV
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={onConfigurePcHd}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-white/15 bg-white/[0.06] px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-white/10"
                  >
                    <Server className="h-4 w-4" />
                    {pchdStatus?.configured ? 'Reconectar servidor do HD' : 'Configurar HD fixo (TV)'}
                  </button>
                  <button
                    type="button"
                    onClick={onOpenLocalFolder}
                    disabled={isScanningLocal}
                    className="w-full text-center text-xs text-zinc-400 hover:text-white transition-colors py-1 inline-flex items-center justify-center gap-1.5"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    {isScanningLocal ? 'Lendo pasta...' : 'Ou abrir pasta deste computador'}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
