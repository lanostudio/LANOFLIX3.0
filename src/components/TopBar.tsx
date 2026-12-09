import { Cloud, FolderSync, HardDrive, LogOut, Send } from './Icons.tsx';
import { useEffect, useState } from 'react';
import type { MediaSource } from '../types/media.ts';

export type NavSection = 'home' | 'movies' | 'series' | 'kids' | 'mylist';

interface TopBarProps {
  activeSource: MediaSource | null;
  activeSection: NavSection;
  ownerEmail?: string | null;
  onSelectSection: (section: NavSection) => void;
  onReturnToHub: () => void;
  onOpenSources: () => void;
  onOwnerLogout?: () => void;
}

const NAV_ITEMS: Array<{ id: NavSection; label: string }> = [
  { id: 'home', label: 'Início' },
  { id: 'movies', label: 'Filmes' },
  { id: 'series', label: 'Séries' },
  { id: 'kids', label: 'Kids' },
  { id: 'mylist', label: 'Minha Lista' },
];

const SOURCE_META: Record<MediaSource, { label: string; Icon: typeof Send }> = {
  telegram: { label: 'Canal Telegram', Icon: Send },
  gdrive: { label: 'Google Drive', Icon: Cloud },
  local: { label: 'HD Local', Icon: HardDrive },
  pchd: { label: 'HD do PC', Icon: HardDrive },
};

export function LanoflixLogo({ className = 'h-7 sm:h-8 w-auto' }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 313.84 79.48"
      className={`${className} block select-none`}
      role="img"
      aria-label="LANOFLIX"
    >
      <g fill="#E50914">
        <path d="M12.78,59.66c7.06-.83,10.6-1.22,17.67-1.95,0,6.88-.01,10.32-.02,17.21-10.16,1.42-20.29,2.94-30.43,4.56V1.56c5.12-.02,7.69-.02,12.81-.04-.01,19.38-.02,38.76-.03,58.14Z" />
        <path d="M49.02,1.43c5.15-.01,7.73-.02,12.89-.03,5.36,22.81,10.8,45.59,16.33,68.34-5.33.44-8,.68-13.33,1.2-.85-4.09-1.28-6.14-2.13-10.25-5.89.5-8.84.77-14.73,1.35-.86,4.36-1.3,6.55-2.16,10.94-5.36.63-8.03.96-13.39,1.66,5.39-24.45,10.9-48.85,16.53-73.22ZM60.13,46.71c-.97-4.74-1.45-7.11-2.42-11.88-.88-4.57-1.69-9.47-2.27-15.09-.6,5.66-1.35,10.63-2.25,15.33-1.01,4.9-1.52,7.37-2.54,12.31,3.79-.28,5.69-.41,9.48-.66Z" />
        <path d="M83.16,1.36c4.65,0,6.98-.01,11.63-.02,5.04,12.53,10.14,25.03,15.28,37.5-.73-5.57-1.17-11.25-1.16-17.32.01-8.08.02-12.12.03-20.2,5.1,0,7.64,0,12.74-.01-.02,21.94-.04,43.88-.06,65.82-4.63.17-6.94.27-11.57.5-5.17-12.34-10.29-24.71-15.37-37.12.81,5.64,1.24,11.27,1.23,17.51-.01,8.17-.02,12.25-.03,20.42-5.13.33-7.69.51-12.82.91.04-22.66.07-45.33.11-67.99Z" />
        <path d="M128.68,34.11c.02-15.26,5.89-34.39,20.99-34.11,15.17.29,20.96,17.77,20.97,33.94,0,16.23-5.87,33.46-20.99,33.87-15.05.41-20.99-18.45-20.97-33.71ZM157.36,33.9c0-12.1-2.37-17.97-7.71-17.96-5.26,0-7.63,5.9-7.64,18.02,0,12.13,2.37,17.96,7.63,17.93,5.34-.03,7.71-5.89,7.71-17.99Z" />
        <path d="M208.7,16.93c-7.29-.1-10.93-.14-18.22-.2,0,4.81,0,7.21.01,12.02,6.73.1,10.09.17,16.82.32,0,6.23.01,9.35.02,15.58-6.73-.24-10.1-.33-16.83-.49,0,9.17.01,13.75.02,22.92-5.13-.18-7.7-.25-12.83-.37-.01-21.8-.03-43.6-.04-65.4,10.34,0,20.69.01,31.03.02,0,6.24.01,9.36.02,15.6Z" />
        <path d="M228.61,53.3c7.08.41,10.63.64,17.71,1.16.01,6.49.02,9.74.03,16.24-10.18-.9-20.34-1.7-30.53-2.39-.03-22.32-.06-44.64-.1-66.97,5.12,0,7.69,0,12.81.02.03,17.31.06,34.63.08,51.94Z" />
        <path d="M265.14,72.65c-5.12-.58-7.68-.86-12.8-1.38-.04-23.29-.08-46.59-.11-69.88,5.12.01,7.69.02,12.81.03.04,23.74.07,47.48.11,71.23Z" />
        <path d="M283.22,37.14c-4.18-11.93-8.42-23.82-12.7-35.7,5.6.01,8.4.02,14,.03,2.85,8.84,4.28,13.31,7.13,22.39,2.83-8.82,4.25-13.29,7.09-22.35,5.6.02,8.4.03,14,.04-4.18,12.29-8.42,24.54-12.71,36.76,4.73,13.66,9.34,27.38,13.82,41.16-5.69-.95-8.54-1.4-14.24-2.26-3.17-10.25-4.75-15.3-7.93-25.23-3.16,9.32-4.73,13.91-7.89,22.98-5.71-.77-8.56-1.13-14.27-1.81,4.62-11.98,9.19-23.98,13.71-36.03Z" />
      </g>
    </svg>
  );
}

export function TopBar({
  activeSource,
  activeSection,
  ownerEmail,
  onSelectSection,
  onReturnToHub,
  onOpenSources,
  onOwnerLogout,
}: TopBarProps) {
  const [scrolled, setScrolled] = useState(false);
  const sourceBadge = activeSource ? SOURCE_META[activeSource] : null;
  const SourceIcon = sourceBadge?.Icon;

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 24);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  return (
    <header
      className={`sticky top-0 z-40 transition-colors duration-300 ${
        scrolled
          ? 'border-b border-white/[0.07] bg-[#070709]/92 backdrop-blur-md'
          : 'border-b border-transparent bg-gradient-to-b from-[#070709]/90 via-[#070709]/55 to-transparent'
      }`}
    >
      <div className="mx-auto flex max-w-[1440px] items-center justify-between gap-6 px-6 py-4 md:px-10">
        {/* Zone 1: Brand Logo */}
        <button
          type="button"
          onClick={() => {
            if (activeSource) onSelectSection('home');
            else onReturnToHub();
          }}
          className="whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E50914] rounded"
          aria-label="LANOFLIX Início"
        >
          <LanoflixLogo />
        </button>

        {/* Zone 2: Clean single-line navigation links */}
        {activeSource ? (
          <nav
            className="fluid-rail flex items-center gap-6 overflow-x-auto"
            aria-label="Navegação principal"
          >
            {NAV_ITEMS.map((item) => {
              const isActive = activeSection === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectSection(item.id)}
                  className={`relative py-1 text-sm font-medium transition-colors duration-150 whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white rounded ${
                    isActive ? 'text-white font-semibold' : 'text-zinc-300/80 hover:text-white'
                  }`}
                >
                  {item.label}
                  {isActive ? (
                    <span className="absolute inset-x-0 -bottom-[17px] h-[2px] bg-[#E50914]" />
                  ) : null}
                </button>
              );
            })}
          </nav>
        ) : (
          <div className="flex-1" />
        )}

        {/* Zone 3: Minimalist icon-only controls */}
        <div className="flex items-center gap-1.5 shrink-0">
          {activeSource && sourceBadge && SourceIcon ? (
            <button
              type="button"
              onClick={onReturnToHub}
              title={`${sourceBadge.label} · Trocar biblioteca`}
              aria-label={`${sourceBadge.label} — trocar biblioteca`}
              className="group relative flex h-10 w-10 items-center justify-center rounded-full text-zinc-200 transition-colors duration-150 hover:bg-white/[0.08] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white shrink-0"
            >
              <SourceIcon className="h-[18px] w-[18px]" strokeWidth={1.75} />
              <span className="pointer-events-none absolute -bottom-8 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-md bg-[#16161D] px-2 py-1 text-[11px] font-medium text-zinc-200 opacity-0 shadow-lg ring-1 ring-white/10 transition-opacity duration-150 group-hover:opacity-100">
                {sourceBadge.label}
              </span>
            </button>
          ) : null}

          <button
            type="button"
            onClick={onOpenSources}
            title="Configurar canal e fontes"
            aria-label="Configurar canal e fontes"
            className="group relative flex h-10 w-10 items-center justify-center rounded-full text-zinc-300 transition-colors duration-150 hover:bg-white/[0.08] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white shrink-0"
          >
            <FolderSync className="h-[18px] w-[18px]" strokeWidth={1.75} />
            <span className="pointer-events-none absolute -bottom-8 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-md bg-[#16161D] px-2 py-1 text-[11px] font-medium text-zinc-200 opacity-0 shadow-lg ring-1 ring-white/10 transition-opacity duration-150 group-hover:opacity-100">
              Canal &amp; Fontes
            </span>
          </button>

          {onOwnerLogout ? (
            <button
              type="button"
              onClick={onOwnerLogout}
              title={ownerEmail ? `Sair (${ownerEmail})` : 'Sair da conta'}
              aria-label="Sair da conta"
              className="group relative flex h-10 w-10 items-center justify-center rounded-full text-zinc-400 transition-colors duration-150 hover:bg-white/[0.08] hover:text-[#E50914] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white shrink-0"
            >
              <LogOut className="h-[18px] w-[18px]" strokeWidth={1.75} />
              <span className="pointer-events-none absolute -bottom-8 right-0 whitespace-nowrap rounded-md bg-[#16161D] px-2 py-1 text-[11px] font-medium text-zinc-200 opacity-0 shadow-lg ring-1 ring-white/10 transition-opacity duration-150 group-hover:opacity-100">
                Sair
              </span>
            </button>
          ) : null}
        </div>
      </div>
    </header>
  );
}
