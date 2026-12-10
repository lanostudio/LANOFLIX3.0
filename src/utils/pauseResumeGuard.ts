/**
 * Garante que, ao pausar e retomar, o vídeo continue EXATAMENTE de onde parou.
 *
 * Contexto: com HLS nativo (Safari no iPhone/iPad/Mac, algumas TVs) a lista de segmentos
 * ainda está sendo gerada pelo servidor, então o player trata o vídeo como "ao vivo" e, ao
 * retomar depois de alguns segundos, pula para frente o tempo que ficou parado (spoiler!).
 * Aqui guardamos o ponto da pausa e, se o tempo andar mais do que o permitido logo após
 * retomar (ou se mexer sozinho durante a pausa), devolvemos o vídeo ao ponto da pausa.
 *
 * Buscas feitas pelo usuário devem chamar `cancel()` antes de mexer no tempo.
 */
export interface PauseResumeGuard {
  cancel: () => void;
  destroy: () => void;
}

const WATCH_WINDOW_SEC = 12; // por quanto tempo vigiar depois de retomar
const FORWARD_TOLERANCE_SEC = 1.5; // folga aceitável além do tempo realmente reproduzido

export function attachPauseResumeGuard(video: HTMLVideoElement): PauseResumeGuard {
  let pausedAt: number | null = null;
  let resumedAtMs = 0;

  const restore = () => {
    if (pausedAt === null) return;
    try {
      video.currentTime = pausedAt;
    } catch {
      // ignora: o navegador ainda não aceita busca neste instante
    }
    if (resumedAtMs) resumedAtMs = Date.now();
  };

  const check = () => {
    if (pausedAt === null) return;
    if (video.ended) {
      pausedAt = null;
      return;
    }
    const ct = video.currentTime;
    if (video.paused) {
      // O tempo não pode andar sozinho enquanto está pausado.
      if (Math.abs(ct - pausedAt) > 1) restore();
      return;
    }
    if (!resumedAtMs) return;
    const elapsed = (Date.now() - resumedAtMs) / 1000;
    if (elapsed > WATCH_WINDOW_SEC) {
      pausedAt = null;
      return;
    }
    if (ct > pausedAt + elapsed + FORWARD_TOLERANCE_SEC) restore();
  };

  const onPause = () => {
    if (video.ended) return;
    pausedAt = video.currentTime;
    resumedAtMs = 0;
  };
  const onPlay = () => {
    if (pausedAt === null) return;
    resumedAtMs = Date.now();
    check();
  };

  const events = ['timeupdate', 'playing', 'seeked', 'canplay'] as const;
  video.addEventListener('pause', onPause);
  video.addEventListener('play', onPlay);
  for (const e of events) video.addEventListener(e, check);

  return {
    cancel: () => {
      pausedAt = null;
      resumedAtMs = 0;
    },
    destroy: () => {
      video.removeEventListener('pause', onPause);
      video.removeEventListener('play', onPlay);
      for (const e of events) video.removeEventListener(e, check);
      pausedAt = null;
    },
  };
}
