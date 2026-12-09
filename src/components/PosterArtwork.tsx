import { Film, Tv } from './Icons.tsx';
import { useState } from 'react';
import type { MediaKind } from '../types/media.ts';

interface PosterArtworkProps {
  src?: string | null;
  title: string;
  year?: number | null;
  kind: MediaKind;
  subtitle?: string | null;
  aspect?: 'poster' | 'backdrop';
  eager?: boolean;
  className?: string;
}

const PALETTES = [
  'from-[#1E1419] via-[#131117] to-[#09090C]',
  'from-[#131922] via-[#10131A] to-[#09090C]',
  'from-[#1C1712] via-[#13110E] to-[#09090C]',
  'from-[#141C19] via-[#0F1413] to-[#09090C]',
  'from-[#191421] via-[#110F17] to-[#09090C]',
];

function pickPalette(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  return PALETTES[Math.abs(hash) % PALETTES.length];
}

export function PosterArtwork({
  src,
  title,
  year,
  kind,
  subtitle,
  aspect = 'poster',
  eager = false,
  className = '',
}: PosterArtworkProps) {
  const [failed, setFailed] = useState(false);

  if (src && !failed) {
    return (
      <img
        src={src}
        alt={title}
        referrerPolicy="no-referrer"
        loading={eager ? 'eager' : 'lazy'}
        onError={() => setFailed(true)}
        className={`h-full w-full object-cover ${className}`}
      />
    );
  }

  const palette = pickPalette(title);

  return (
    <div
      className={`relative flex h-full w-full flex-col justify-between overflow-hidden bg-gradient-to-br ${palette} p-5 ${className}`}
    >
      <div
        className="pointer-events-none absolute inset-0 opacity-20"
        style={{
          backgroundImage:
            'radial-gradient(circle at 80% 15%, rgba(225, 29, 72, 0.35), transparent 55%)',
        }}
      />
      <div className="relative z-10 flex items-center justify-between text-zinc-500">
        {kind === 'movie' ? <Film className="h-4 w-4" /> : <Tv className="h-4 w-4" />}
        {year ? (
          <span className="font-mono text-xs tabular-nums text-zinc-400">{year}</span>
        ) : null}
      </div>

      <div className="relative z-10">
        <p
          className={`font-display font-semibold tracking-tight text-zinc-100 leading-snug ${
            aspect === 'backdrop' ? 'text-2xl max-w-md' : 'text-lg line-clamp-3'
          }`}
        >
          {title}
        </p>
        {subtitle ? (
          <p className="mt-1.5 text-xs text-zinc-400 truncate">{subtitle}</p>
        ) : null}
      </div>
    </div>
  );
}
