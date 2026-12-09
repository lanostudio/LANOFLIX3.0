import { Info, Play, Star } from './Icons.tsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CatalogItem, MediaFileItem } from '../types/media.ts';
import { PosterArtwork } from './PosterArtwork.tsx';

interface HeroShowcaseProps {
  items: CatalogItem[];
  sourceLabel: string;
  customCovers: Record<string, string>;
  paused?: boolean;
  onPlay: (file: MediaFileItem, catalogItem: CatalogItem, episodeLabel?: string) => void;
  onSelectDetails: (item: CatalogItem) => void;
}

const SLIDE_DURATION_MS = 12000;
const FADE_IN_MS = 1200;
const FADE_OUT_MS = 1000;
const MANUAL_FADE_OUT_MS = 550;

function smoothstep(t: number): number {
  const x = Math.max(0, Math.min(1, t));
  return x * x * (3 - 2 * x);
}

export function HeroShowcase({
  items,
  sourceLabel,
  customCovers,
  paused = false,
  onPlay,
  onSelectDetails,
}: HeroShowcaseProps) {
  const [activeIndex, setActiveIndex] = useState(0);

  // Direct DOM refs for 60fps GPU-composited opacity dissolve & progress bar fill (0 React re-renders)
  const backdropLayerRef = useRef<HTMLDivElement>(null);
  const contentLayerRef = useRef<HTMLDivElement>(null);
  const progressFillRef = useRef<HTMLSpanElement>(null);

  // Manual transition state stored in ref to avoid jitter
  const manualTargetRef = useRef<{ targetIndex: number; startedAt: number; startOpacity: number } | null>(
    null
  );
  const currentOpacityRef = useRef(1);

  const itemsKey = items.map((i) => i.id).join('|');

  useEffect(() => {
    setActiveIndex(0);
    manualTargetRef.current = null;
  }, [itemsKey]);

  const handleSelectSlide = useCallback(
    (targetIdx: number) => {
      if (targetIdx === activeIndex || targetIdx < 0 || targetIdx >= items.length) return;
      manualTargetRef.current = {
        targetIndex: targetIdx,
        startedAt: performance.now(),
        startOpacity: currentOpacityRef.current,
      };
    },
    [activeIndex, items.length]
  );

  // 60fps cinema dissolve + 12-second synchronized red progress bar
  useEffect(() => {
    if (items.length === 0) return;

    const applyVisuals = (opacity: number, progress: number) => {
      currentOpacityRef.current = opacity;
      if (backdropLayerRef.current) {
        backdropLayerRef.current.style.opacity = opacity.toFixed(4);
      }
      if (contentLayerRef.current) {
        contentLayerRef.current.style.opacity = opacity.toFixed(4);
        const shiftPx = (1 - opacity) * 8;
        contentLayerRef.current.style.transform = `translate3d(0, ${shiftPx.toFixed(2)}px, 0)`;
      }
      if (progressFillRef.current) {
        progressFillRef.current.style.transform = `scaleX(${Math.max(0, Math.min(1, progress)).toFixed(4)})`;
      }
    };

    if (items.length === 1 || paused) {
      applyVisuals(1, paused ? 0 : 1);
      return;
    }

    let rafId = 0;
    const startedAt = performance.now();

    const tick = (now: number) => {
      // Handle smooth manual click dissolve if user picked another bar
      const manual = manualTargetRef.current;
      if (manual) {
        const dt = now - manual.startedAt;
        const t = Math.min(1, dt / MANUAL_FADE_OUT_MS);
        const opacity = manual.startOpacity * (1 - smoothstep(t));
        applyVisuals(opacity, 0);
        if (t >= 1) {
          const nextIdx = manual.targetIndex;
          manualTargetRef.current = null;
          setActiveIndex(nextIdx);
          return;
        }
        rafId = window.requestAnimationFrame(tick);
        return;
      }

      const elapsed = now - startedAt;
      const progress = Math.min(1, elapsed / SLIDE_DURATION_MS);

      let opacity = 1;
      if (elapsed < FADE_IN_MS) {
        // Gentle cinema reveal from darkness
        opacity = smoothstep(elapsed / FADE_IN_MS);
      } else if (elapsed > SLIDE_DURATION_MS - FADE_OUT_MS) {
        // Gentle cinema darken into black before switching to the next Top 5 title
        const outElapsed = elapsed - (SLIDE_DURATION_MS - FADE_OUT_MS);
        opacity = 1 - smoothstep(outElapsed / FADE_OUT_MS);
      }

      applyVisuals(opacity, progress);

      if (elapsed >= SLIDE_DURATION_MS) {
        setActiveIndex((prev) => (prev + 1) % items.length);
        return;
      }

      rafId = window.requestAnimationFrame(tick);
    };

    // Start from soft darkness and smoothly reveal the new slide
    applyVisuals(0, 0);
    rafId = window.requestAnimationFrame(tick);

    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [activeIndex, items.length, paused]);

  if (items.length === 0) return null;

  const safeIndex = activeIndex < items.length ? activeIndex : 0;
  const activeItem = items[safeIndex];

  const handlePrimaryPlay = () => {
    if (activeItem.kind === 'movie') {
      onPlay(activeItem.file, activeItem);
      return;
    }
    const ep = activeItem.seasons[0]?.episodes[0];
    if (ep) {
      onPlay(
        ep.file,
        activeItem,
        `T${String(ep.seasonNumber).padStart(2, '0')}E${String(ep.episodeNumber).padStart(2, '0')} · ${ep.title}`
      );
    }
  };

  return (
    <section
      className="relative -mt-[73px] h-[72vh] min-h-[500px] max-h-[720px] w-full overflow-hidden bg-[#070709]"
      aria-label="Destaques mais bem avaliados"
    >
      {/* Hidden preloader so all 5 backdrops stay decoded in browser memory */}
      <div className="sr-only" aria-hidden="true">
        {items.map((item) => {
          const src = item.backdropUrl || customCovers[item.id] || item.posterUrl;
          return src ? <img key={item.id} src={src} alt="" referrerPolicy="no-referrer" /> : null;
        })}
      </div>

      {/* Full-bleed backdrop layer smoothly dissolved via 60fps rAF opacity */}
      <div ref={backdropLayerRef} className="absolute inset-0 will-change-[opacity]">
        <PosterArtwork
          key={activeItem.id}
          src={activeItem.backdropUrl || customCovers[activeItem.id] || activeItem.posterUrl}
          title={activeItem.title}
          year={activeItem.year}
          kind={activeItem.kind}
          aspect="backdrop"
          eager
          className="object-center"
        />
      </div>

      {/* Netflix-grade cinematic vignette for crisp WCAG AA legibility and seamless blend into shelves */}
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-r from-[#070709] via-[#070709]/70 to-transparent" />
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#070709] via-[#070709]/25 to-[#070709]/45" />

      {/* Foreground Hero Metadata & Actions */}
      <div className="relative z-10 mx-auto flex h-full max-w-[1440px] flex-col justify-end px-6 pb-12 sm:pb-16 md:px-10">
        <div className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between">
          <div
            ref={contentLayerRef}
            className="max-w-2xl space-y-3.5 will-change-[opacity,transform]"
          >
            {/* Quiet unboxed Netflix-style kicker */}
            <p className="text-xs font-medium tracking-wider uppercase text-zinc-300">
              {items.length > 1 ? (
                <>
                  <span className="text-[#E50914] font-bold">
                    Top {safeIndex + 1} em destaque
                  </span>
                  <span className="mx-2 text-zinc-500" aria-hidden="true">
                    ·
                  </span>
                </>
              ) : null}
              <span>{sourceLabel}</span>
              <span className="mx-2 text-zinc-500" aria-hidden="true">
                ·
              </span>
              <span>{activeItem.kind === 'movie' ? 'Filme' : 'Série'}</span>
              {activeItem.genres.length > 0 ? (
                <>
                  <span className="mx-2 text-zinc-500" aria-hidden="true">
                    ·
                  </span>
                  <span>{activeItem.genres.slice(0, 3).join(' · ')}</span>
                </>
              ) : null}
            </p>

            {/* Primary Display Title */}
            <h1 className="font-display text-4xl sm:text-5xl lg:text-6xl font-extrabold tracking-tight text-white [text-wrap:balance] drop-shadow-md">
              {activeItem.title}
            </h1>

            {/* Clean unboxed metadata row */}
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm text-zinc-200">
              {activeItem.rating ? (
                <span className="inline-flex items-center gap-1 font-mono font-semibold tabular-nums text-emerald-400">
                  <Star className="h-3.5 w-3.5 fill-emerald-400 text-emerald-400" />
                  {Math.round(activeItem.rating * 10)}% relevante
                </span>
              ) : null}

              {activeItem.year ? (
                <>
                  {activeItem.rating ? (
                    <span className="text-zinc-500" aria-hidden="true">
                      ·
                    </span>
                  ) : null}
                  <span className="font-mono tabular-nums">{activeItem.year}</span>
                </>
              ) : null}

              {activeItem.kind === 'movie' && activeItem.quality ? (
                <>
                  <span className="text-zinc-500" aria-hidden="true">
                    ·
                  </span>
                  <span className="font-medium text-white">{activeItem.quality}</span>
                </>
              ) : null}

              {activeItem.kind === 'movie' && activeItem.audioLabel ? (
                <>
                  <span className="text-zinc-500" aria-hidden="true">
                    ·
                  </span>
                  <span>{activeItem.audioLabel}</span>
                </>
              ) : null}

              {activeItem.kind === 'series' ? (
                <>
                  <span className="text-zinc-500" aria-hidden="true">
                    ·
                  </span>
                  <span>
                    {activeItem.seasons.length}{' '}
                    {activeItem.seasons.length === 1 ? 'temporada' : 'temporadas'} ·{' '}
                    {activeItem.totalEpisodes} episódios
                  </span>
                </>
              ) : null}
            </div>

            {/* Synopsis */}
            {activeItem.overview ? (
              <p className="line-clamp-3 max-w-xl text-sm sm:text-base leading-relaxed text-zinc-200/95 drop-shadow-sm">
                {activeItem.overview}
              </p>
            ) : null}

            {/* Primary White Play & Secondary Translucent Info Actions (Netflix signature) */}
            <div className="flex flex-wrap items-center gap-3 pt-2">
              <button
                type="button"
                onClick={handlePrimaryPlay}
                className="inline-flex items-center gap-2.5 rounded-md bg-white px-7 py-3 text-sm sm:text-base font-bold text-black transition-colors hover:bg-white/85 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E50914]"
              >
                <Play className="h-5 w-5 fill-current" />
                Assistir
              </button>

              <button
                type="button"
                onClick={() => onSelectDetails(activeItem)}
                className="inline-flex items-center gap-2.5 rounded-md bg-zinc-600/60 px-6 py-3 text-sm sm:text-base font-semibold text-white backdrop-blur-sm transition-colors hover:bg-zinc-600/80 whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              >
                <Info className="h-5 w-5" />
                Mais informações
              </button>
            </div>
          </div>

          {/* Minimal Top 5 slide switcher with live 60fps filling red progress bar */}
          {items.length > 1 ? (
            <div
              className="flex items-center gap-2 self-start lg:self-end"
              role="tablist"
              aria-label="Selecionar destaque do Top 5"
            >
              {items.map((item, idx) => {
                const isCurrent = idx === safeIndex;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={isCurrent}
                    aria-label={`Top ${idx + 1}: ${item.title}`}
                    title={`#${idx + 1} · ${item.title}${item.rating ? ` (${item.rating.toFixed(1)})` : ''}`}
                    onClick={() => handleSelectSlide(idx)}
                    className="group py-2.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E11D48] rounded"
                  >
                    <span
                      className={`relative block h-1.5 overflow-hidden rounded-full transition-all duration-300 ${
                        isCurrent
                          ? 'w-14 bg-white/25'
                          : 'w-5 bg-white/25 group-hover:bg-white/55'
                      }`}
                    >
                      {isCurrent ? (
                        <span
                          ref={progressFillRef}
                          className="absolute inset-0 origin-left rounded-full bg-[#E50914] will-change-transform"
                        />
                      ) : null}
                    </span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}
