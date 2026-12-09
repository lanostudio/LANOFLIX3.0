import type { MediaKind, TmdbMetadata } from '../src/types/media.ts';

const TMDB_BASE = 'https://api.themoviedb.org/3';
const TMDB_IMAGE_BASE = 'https://image.tmdb.org/t/p';

const MOVIE_GENRES: Record<number, string> = {
  28: 'Ação',
  12: 'Aventura',
  16: 'Animação',
  35: 'Comédia',
  80: 'Crime',
  99: 'Documentário',
  18: 'Drama',
  10751: 'Família',
  14: 'Fantasia',
  36: 'História',
  27: 'Terror',
  10402: 'Música',
  9648: 'Mistério',
  10749: 'Romance',
  878: 'Ficção Científica',
  10770: 'Cinema TV',
  53: 'Suspense',
  10752: 'Guerra',
  37: 'Faroeste',
};

const TV_GENRES: Record<number, string> = {
  10759: 'Ação e Aventura',
  16: 'Animação',
  35: 'Comédia',
  80: 'Crime',
  99: 'Documentário',
  18: 'Drama',
  10751: 'Família',
  10762: 'Infantil',
  9648: 'Mistério',
  10763: 'Notícias',
  10764: 'Reality',
  10765: 'Sci-Fi & Fantasia',
  10766: 'Novela',
  10767: 'Talk Show',
  10768: 'Guerra e Política',
  37: 'Faroeste',
};

const metadataCache = new Map<string, TmdbMetadata | null>();

function buildSafeTmdbImage(pathPart: unknown, size: 'w500' | 'w1280'): string | null {
  if (typeof pathPart !== 'string' || !/^\/[a-zA-Z0-9._-]+\.(jpg|jpeg|png|webp)$/.test(pathPart)) {
    return null;
  }
  return `${TMDB_IMAGE_BASE}/${size}${pathPart}`;
}

export function isTmdbConfigured(): boolean {
  return Boolean(process.env.TMDB_API_KEY && process.env.TMDB_API_KEY.trim().length > 0);
}

export async function lookupTmdbMetadata(
  kind: MediaKind,
  title: string,
  year: number | null
): Promise<TmdbMetadata | null> {
  const apiKey = process.env.TMDB_API_KEY?.trim();
  if (!apiKey || !title.trim()) return null;

  const cacheKey = `${kind}:${title.toLowerCase().trim()}:${year ?? ''}`;
  if (metadataCache.has(cacheKey)) {
    return metadataCache.get(cacheKey) ?? null;
  }

  try {
    const endpoint = kind === 'movie' ? 'search/movie' : 'search/tv';
    const params = new URLSearchParams({
      query: title.trim(),
      language: 'pt-BR',
      include_adult: 'false',
    });
    if (year) {
      params.set(kind === 'movie' ? 'year' : 'first_air_date_year', String(year));
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
    };

    // Support both TMDB v3 API key and v4 Read Access Token
    if (apiKey.length > 60) {
      headers.Authorization = `Bearer ${apiKey}`;
    } else {
      params.set('api_key', apiKey);
    }

    const url = `${TMDB_BASE}/${endpoint}?${params.toString()}`;
    const res = await fetch(url, { headers });
    if (!res.ok) {
      metadataCache.set(cacheKey, null);
      return null;
    }

    const data = (await res.json()) as { results?: Array<Record<string, unknown>> };
    let first = data.results?.[0];

    // Retry once without year constraint if no match found
    if (!first && year) {
      params.delete('year');
      params.delete('first_air_date_year');
      const retryRes = await fetch(`${TMDB_BASE}/${endpoint}?${params.toString()}`, { headers });
      if (retryRes.ok) {
        const retryData = (await retryRes.json()) as { results?: Array<Record<string, unknown>> };
        first = retryData.results?.[0];
      }
    }

    if (!first || typeof first.id !== 'number') {
      metadataCache.set(cacheKey, null);
      return null;
    }

    const genreMap = kind === 'movie' ? MOVIE_GENRES : TV_GENRES;
    const genreIds = Array.isArray(first.genre_ids)
      ? first.genre_ids.filter((g): g is number => typeof g === 'number')
      : [];

    const rawDate =
      typeof first.release_date === 'string'
        ? first.release_date
        : typeof first.first_air_date === 'string'
          ? first.first_air_date
          : '';
    const parsedYear = rawDate && /^\d{4}/.test(rawDate) ? parseInt(rawDate.slice(0, 4), 10) : year;

    const meta: TmdbMetadata = {
      tmdbId: first.id,
      title:
        (typeof first.title === 'string' && first.title) ||
        (typeof first.name === 'string' && first.name) ||
        title,
      originalTitle:
        (typeof first.original_title === 'string' && first.original_title) ||
        (typeof first.original_name === 'string' && first.original_name) ||
        undefined,
      overview: typeof first.overview === 'string' ? first.overview : '',
      posterUrl: buildSafeTmdbImage(first.poster_path, 'w500'),
      backdropUrl: buildSafeTmdbImage(first.backdrop_path, 'w1280'),
      releaseYear: parsedYear,
      rating:
        typeof first.vote_average === 'number' && first.vote_average > 0
          ? Math.round(first.vote_average * 10) / 10
          : null,
      genres: genreIds.map((id) => genreMap[id]).filter((g): g is string => Boolean(g)).slice(0, 3),
    };

    metadataCache.set(cacheKey, meta);
    return meta;
  } catch {
    return null;
  }
}
