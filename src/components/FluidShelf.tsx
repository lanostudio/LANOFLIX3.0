import { useRef, type ReactNode } from 'react';

interface FluidShelfProps {
  children: ReactNode;
  className?: string;
}

/**
 * Arrow-free horizontal media shelf with hidden native scrollbar tracks
 * and smooth click-and-drag + touch/trackpad gliding so nothing blocks artwork.
 */
export function FluidShelf({ children, className = '' }: FluidShelfProps) {
  const railRef = useRef<HTMLDivElement>(null);
  const dragState = useRef<{
    isDown: boolean;
    startX: number;
    scrollLeft: number;
    moved: boolean;
  }>({ isDown: false, startX: 0, scrollLeft: 0, moved: false });

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = railRef.current;
    if (!el || e.button !== 0) return;
    dragState.current = {
      isDown: true,
      startX: e.pageX - el.offsetLeft,
      scrollLeft: el.scrollLeft,
      moved: false,
    };
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = railRef.current;
    if (!el || !dragState.current.isDown) return;
    const x = e.pageX - el.offsetLeft;
    const delta = x - dragState.current.startX;
    if (Math.abs(delta) > 6) {
      dragState.current.moved = true;
    }
    if (dragState.current.moved) {
      e.preventDefault();
      el.scrollLeft = dragState.current.scrollLeft - delta * 1.15;
    }
  };

  const handleMouseUpOrLeave = () => {
    dragState.current.isDown = false;
  };

  const handleClickCapture = (e: React.MouseEvent<HTMLDivElement>) => {
    if (dragState.current.moved) {
      e.preventDefault();
      e.stopPropagation();
      dragState.current.moved = false;
    }
  };

  return (
    <div className="relative -mx-2 px-2">
      <div
        ref={railRef}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUpOrLeave}
        onMouseLeave={handleMouseUpOrLeave}
        onClickCapture={handleClickCapture}
        className={`fluid-rail flex gap-4 overflow-x-auto pb-2 select-none cursor-grab active:cursor-grabbing ${className}`}
      >
        {children}
      </div>
    </div>
  );
}
