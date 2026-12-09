import { Bookmark, Check, ImagePlus, Play, X } from './Icons.tsx';
import { useEffect, useRef, useState } from 'react';
import type {
  CatalogItem,
  MediaFileItem,
  WatchProgressEntry,
} from '../types/media.ts';
import { formatBytes, formatDuration } from '../utils/filenameParser.ts';
import { PosterArtwork } from './PosterArtwork.tsx';

interface DetailModalProps {
  item: CatalogItem | null;
  customCover?: string | null;
  isInMyList: boolean;
  watchProgress: Record<string, WatchProgressEntry>;
  onClose: () => void;
  onPlay: (file: MediaFileItem, catalogItem: CatalogItem, label?: string) => void;
  onToggleMyList: (catalogId: string) => void;
  onSetCustomCover: (catalogId: string, dataUrl: string) => void;
}

export function DetailModal({
  item,
  customCover,
  isInMyList,
  watchProgress,
  onClose,
  onPlay,
  onToggleMyList,
  onSetCustomCover,
}: DetailModalProps) {
  const [selectedSeason, setSelectedSeason] = useState<number>(1);
  const coverInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (item?.kind === 'series' && item.seasons.length > 0) {
      setSelectedSeason(item.seasons[0].seasonNumber);
    }
  }, [item]);

  useEffect(() => {
    if (!item) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [item, onClose]);

  if (!item) return null;

  const poster = customCover || item.posterUrl;
  const backdrop = item.backdropUrl || poster;

  const handleCoverUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        onSetCustomCover(item.id, reader.result);
      }
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const movieProgress = item.kind === 'movie' ? watchProgress[item.file.id] : undefined;

  const activeSeason =
    item.kind === 'series'
      ? item.seasons.find((s) => s.seasonNumber === selectedSeason) ?? item.seasons[0]
      : null;

  const primaryPlayAction = () => {
    if (item.kind === 'movie') {
      onPlay(item.file, item);
      return;
    }
    const firstEp = activeSeason?.episodes[0] ?? item.seasons[0]?.episodes[0];
    if (firstEp) {
      onPlay(
        firstEp.file,
        item,
        `T${String(firstEp.seasonNumber).padStart(2, '0')}E${String(firstEp.episodeNumber).padStart(2, '0')} · ${firstEp.title}`
      );
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={item.title}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="relative w-full max-w-4xl max-h-[90vh] overflow-y-auto cinema-scroll rounded-2xl border border-white/10 bg-[#0E0E13] shadow-2xl">
        {/* Close Button */}
        <button
          type="button"
          onClick={onClose}
          aria-label="Fechar detalhes"
          className="absolute right-4 top-4 z-20 flex h-10 w-10 items-center justify-center rounded-full bg-black/65 text-zinc-200 transition-colors hover:bg-black hover:text-white"
        >
          <X className="h-5 w-5" />
        </button>

        {/* Hero Backdrop */}
        <div className="relative h-72 sm:h-80 w-full overflow-hidden bg-[#09090C]">
          <PosterArtwork
            src={backdrop}
            title={item.title}
            year={item.year}
            kind={item.kind}
            aspect="backdrop"
          />
          <div className="absolute inset-0 bg-gradient-to-t from-[#0E0E13] via-[#0E0E13]/50 to-transparent" />

          <div className="absolute inset-x-0 bottom-0 p-6 sm:p-8">
            <h2 className="font-display text-3xl sm:text-4xl font-bold tracking-tight text-white [text-wrap:balance]">
              {item.title}
            </h2>

            {/* Clean unboxed metadata */}
            <div className="mt-2 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm text-zinc-300">
              {item.year ? <span className="font-mono tabular-nums">{item.year}</span> : null}
              {item.rating ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-semibold text-emerald-400">
                    {Math.min(99, Math.round(item.rating * 10))}% relevante
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums text-amber-400">
                    ★ {item.rating.toFixed(1)}
                  </span>
                </>
              ) : null}
              {item.kind === 'movie' && item.quality ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{item.quality}</span>
                </>
              ) : null}
              {item.kind === 'movie' && item.audioLabel ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{item.audioLabel}</span>
                </>
              ) : null}
              {item.kind === 'series' ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>
                    {item.seasons.length}{' '}
                    {item.seasons.length === 1 ? 'temporada' : 'temporadas'}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{item.totalEpisodes} episódios</span>
                </>
              ) : null}
              <span aria-hidden="true">·</span>
              <span className="font-mono text-xs tabular-nums text-zinc-400">
                {formatBytes(item.totalSize)}
              </span>
              {item.kind === 'movie' && item.partsCount > 1 ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-xs text-zinc-400">
                    {item.partsCount} partes no TeleDrive
                  </span>
                </>
              ) : null}
            </div>

            {/* Action Bar */}
            <div className="mt-5 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={primaryPlayAction}
                className="inline-flex items-center gap-2 rounded-md bg-white px-6 py-2.5 text-sm font-bold text-[#070709] transition-colors hover:bg-zinc-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white whitespace-nowrap"
              >
                <Play className="h-4 w-4 fill-current" />
                {movieProgress
                  ? `Continuar de ${formatDuration(movieProgress.currentTime)}`
                  : item.kind === 'series'
                    ? 'Assistir episódio 1'
                    : 'Assistir agora'}
              </button>

              <button
                type="button"
                onClick={() => onToggleMyList(item.id)}
                className="inline-flex items-center gap-2 rounded-md border border-white/15 bg-white/[0.08] px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-white/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white whitespace-nowrap"
              >
                {isInMyList ? <Check className="h-4 w-4 text-[#E50914]" /> : <Bookmark className="h-4 w-4" />}
                {isInMyList ? 'Na Minha Lista' : 'Minha Lista'}
              </button>

              <input
                ref={coverInputRef}
                type="file"
                accept="image/*"
                onChange={handleCoverUpload}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => coverInputRef.current?.click()}
                className="inline-flex items-center gap-2 rounded-md border border-white/10 px-4 py-2.5 text-sm font-medium text-zinc-300 transition-colors hover:bg-white/[0.06] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white whitespace-nowrap"
              >
                <ImagePlus className="h-4 w-4" />
                Alterar capa
              </button>
            </div>
          </div>
        </div>

        {/* Details Body */}
        <div className="space-y-6 p-6 sm:p-8 pt-4">
          {item.overview ? (
            <p className="max-w-3xl text-sm sm:text-[15px] leading-relaxed text-zinc-300">
              {item.overview}
            </p>
          ) : (
            <p className="text-sm text-zinc-400">
              Arquivo localizado em <span className="font-mono text-zinc-300">{item.folderPath}</span>.
              {item.kind === 'movie'
                ? ` Formato ${item.extension.replace('.', '').toUpperCase() || 'vídeo'}.`
                : ''}
            </p>
          )}

          {item.genres.length > 0 ? (
            <p className="text-xs text-zinc-400">
              Gêneros: <span className="text-zinc-200">{item.genres.join(' · ')}</span>
            </p>
          ) : null}

          {/* Series Seasons & Episodes */}
          {item.kind === 'series' ? (
            <div className="space-y-4 border-t border-white/[0.08] pt-6">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <h3 className="font-display text-lg font-semibold text-white">Episódios</h3>
                {item.seasons.length > 1 ? (
                  <div className="flex items-center gap-1 rounded-lg bg-[#09090C] p-1 border border-white/[0.06] overflow-x-auto">
                    {item.seasons.map((season) => (
                      <button
                        key={season.seasonNumber}
                        type="button"
                        onClick={() => setSelectedSeason(season.seasonNumber)}
                        className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                          activeSeason?.seasonNumber === season.seasonNumber
                            ? 'bg-[#1F1F29] text-white'
                            : 'text-zinc-400 hover:text-zinc-200'
                        }`}
                      >
                        {season.label}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>

              <div className="divide-y divide-white/[0.06] rounded-xl border border-white/[0.08] bg-[#13131A]">
                {activeSeason?.episodes.map((ep) => {
                  const epProg = watchProgress[ep.file.id];
                  const pct =
                    epProg && epProg.duration > 0
                      ? Math.min(100, (epProg.currentTime / epProg.duration) * 100)
                      : 0;

                  return (
                    <button
                      key={ep.id}
                      type="button"
                      onClick={() =>
                        onPlay(
                          ep.file,
                          item,
                          `T${String(ep.seasonNumber).padStart(2, '0')}E${String(ep.episodeNumber).padStart(2, '0')} · ${ep.title}`
                        )
                      }
                      className="group flex w-full items-center gap-4 p-4 text-left transition-colors hover:bg-white/[0.04] focus-visible:outline-none focus-visible:bg-white/[0.08]"
                    >
                      <span className="w-8 text-center font-mono text-sm tabular-nums text-zinc-500 group-hover:text-[#E50914]">
                        {String(ep.episodeNumber).padStart(2, '0')}
                      </span>

                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-zinc-100 truncate group-hover:text-white">
                          {ep.title}
                        </p>
                        <p className="mt-0.5 text-xs text-zinc-400 truncate">
                          {ep.file.fileName}
                        </p>
                        <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-zinc-500 font-mono tabular-nums">
                          {ep.quality ? <span>{ep.quality}</span> : null}
                          {ep.audioLabel ? (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="font-sans">{ep.audioLabel}</span>
                            </>
                          ) : null}
                          <span aria-hidden="true">·</span>
                          <span>{formatBytes(ep.totalSize)}</span>
                          {ep.partsCount > 1 ? (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="font-sans">{ep.partsCount} partes</span>
                            </>
                          ) : null}
                        </div>
                        {pct > 0 ? (
                          <div className="mt-2 h-1 w-40 overflow-hidden rounded-full bg-white/10">
                            <div
                              className="h-full bg-[#E50914]"
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        ) : null}
                      </div>

                      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-white/15 text-zinc-300 transition-colors group-hover:border-white group-hover:bg-white group-hover:text-[#070709]">
                        <Play className="h-4 w-4 fill-current" />
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
