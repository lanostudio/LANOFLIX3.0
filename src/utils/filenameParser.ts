import type {
  MediaFileItem,
  MediaKind,
  MediaSource,
  MovieCatalogItem,
  SeriesCatalogItem,
  SeriesEpisodeItem,
  SeriesSeasonItem,
  SubtitleItem,
} from '../types/media.ts';

const VIDEO_EXTENSIONS = new Set([
  '.mp4',
  '.mkv',
  '.avi',
  '.webm',
  '.mov',
  '.m4v',
  '.ts',
  '.mpg',
  '.mpeg',
  '.flv',
  '.wmv',
]);

const SUBTITLE_EXTENSIONS = new Set(['.srt', '.vtt']);
const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

const DIRECT_PLAY_EXTENSIONS = new Set(['.mp4', '.webm', '.m4v']);

export function getExtension(fileName: string): string {
  const idx = fileName.lastIndexOf('.');
  if (idx <= 0) return '';
  return fileName.slice(idx).toLowerCase();
}

export function isVideoFile(fileName: string): boolean {
  return VIDEO_EXTENSIONS.has(getExtension(fileName));
}

export function isSubtitleFile(fileName: string): boolean {
  return SUBTITLE_EXTENSIONS.has(getExtension(fileName));
}

export function isImageFile(fileName: string): boolean {
  return IMAGE_EXTENSIONS.has(getExtension(fileName));
}

const HARD_PROMO_TITLE_REGEX =
  /\b(1xbet|betano|bet365|dinheiro\s*livre|lucas[\s._-]*firmo|uploader)\b/i;

const SITE_BUMPER_ONLY_REGEX =
  /^(?:www[\s._-]*)?(?:comand[o]?torrents?|comando[\s._-]*filmes|bludv|lapumia|torrentdosfilmes|ondebaixa|vacatorrent|starckfilmes|baixarfilmes|megafilmes|redecanais)(?:[\s._-]*(?:com|net|org|to|tv|hd|br|info|xyz))*$/i;

const SMALL_CLIP_JUNK_REGEX =
  /\b(1xbet|comand[o]?torrents?|lucas[\s._-]*firmo|uploader|promo|vinheta|propaganda|sample|amostra|dinheiro\s*livre|apostas|cassino|bludv|lapumia|starckfilmes)\b/i;

export function isPromoOrJunkVideo(
  file: Pick<MediaFileItem, 'fileName' | 'parsedTitle' | 'totalSize'>
): boolean {
  const title = file.parsedTitle
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[._-]+/g, ' ')
    .trim();

  if (!title) return true;
  if (HARD_PROMO_TITLE_REGEX.test(title)) return true;
  if (SITE_BUMPER_ONLY_REGEX.test(title)) return true;
  if (/^(sample|amostra|vinheta|propaganda|anuncio|aviso|intro|leia)$/i.test(title)) return true;

  // Small video clips (< 60 MB) with promo/site/uploader keywords in the filename are bumpers/ads
  const isSmallClip = file.totalSize > 0 && file.totalSize < 60 * 1024 * 1024;
  if (isSmallClip && SMALL_CLIP_JUNK_REGEX.test(file.fileName)) {
    return true;
  }

  return false;
}

export function needsBrowserRemux(fileName: string, audioLabel: string | null): boolean {
  const ext = getExtension(fileName);
  if (!DIRECT_PLAY_EXTENSIONS.has(ext)) return true;
  if (audioLabel && /5\.1|dts|ac3|eac3|truehd/i.test(audioLabel)) return true;
  return false;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let value = bytes;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  return `${value.toFixed(idx >= 2 ? 2 : 0).replace('.', ',')} ${units[idx]}`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

function normalizeFolder(folderPath: string): string {
  const cleaned = folderPath.replace(/\\/g, '/').replace(/\/+/g, '/').trim();
  if (!cleaned || cleaned === '/') return '/';
  return cleaned.startsWith('/') ? cleaned.replace(/\/$/, '') : `/${cleaned.replace(/\/$/, '')}`;
}

function detectSeasonFromText(text: string): number | null {
  const patterns = [
    /\bS(\d{1,2})\s*E(\d{1,3})\b/i,
    /\bT(\d{1,2})\s*E(\d{1,3})\b/i,
    /\b(\d{1,2})x(\d{1,3})\b/i,
    /\b(?:temporada|season|temp\.?|s)\s*0*(\d{1,2})\b/i,
    /\b0*(\d{1,2})(?:ª|a|º)?\s*temporada\b/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) {
      const n = parseInt(m[1], 10);
      if (n >= 0 && n <= 99) return n;
    }
  }
  return null;
}

function detectEpisodeFromText(text: string): { season: number | null; episode: number | null } {
  const combinedPatterns = [
    /\bS(\d{1,2})\s*[.\-_ ]?E(\d{1,3})\b/i,
    /\bT(\d{1,2})\s*[.\-_ ]?E(\d{1,3})\b/i,
    /\b(\d{1,2})x(\d{1,3})\b/i,
  ];
  for (const re of combinedPatterns) {
    const m = text.match(re);
    if (m) {
      return {
        season: parseInt(m[1], 10),
        episode: parseInt(m[2], 10),
      };
    }
  }

  const epOnlyPatterns = [
    /\b(?:ep\.?|epis[oó]dio|episode|e)\s*0*(\d{1,3})\b/i,
    /^\s*0*(\d{1,3})\s*[-._]/,
  ];
  for (const re of epOnlyPatterns) {
    const m = text.match(re);
    if (m) {
      return { season: null, episode: parseInt(m[1], 10) };
    }
  }

  return { season: null, episode: null };
}

function extractReleaseMetadata(raw: string): {
  cleanTitle: string;
  year: number | null;
  quality: string | null;
  audioLabel: string | null;
  videoSource: string | null;
} {
  // Strip video extension
  let work = raw.replace(/\.[a-z0-9]{2,4}$/i, '');

  // Quality
  let quality: string | null = null;
  const qMatch = work.match(/\b(2160p|4K|UHD|1080p|720p|480p)\b/i);
  if (qMatch) {
    quality = qMatch[1].toUpperCase() === '2160P' ? '4K' : qMatch[1].toLowerCase();
  }

  // Audio
  let audioLabel: string | null = null;
  if (/\bDUAL\b/i.test(work)) {
    audioLabel = /\b5[.\s]?1\b/.test(work) ? 'Dual 5.1' : 'Dual Áudio';
  } else if (/\bDUBLADO\b|\bDUB\b/i.test(work)) {
    audioLabel = /\b5[.\s]?1\b/.test(work) ? 'Dublado 5.1' : 'Dublado';
  } else if (/\bLEGENDADO\b|\bLEG\b/i.test(work)) {
    audioLabel = 'Legendado';
  } else if (/\b5[.\s]?1\b/.test(work)) {
    audioLabel = '5.1';
  }

  // Video source
  let videoSource: string | null = null;
  const srcMatch = work.match(/\b(Blu-?Ray|BDRip|BRRip|WEB-?DL|WEBRip|HDRip|DVDRip|REMUX)\b/i);
  if (srcMatch) {
    const token = srcMatch[1].toUpperCase();
    if (token.includes('BLU') || token.includes('BD') || token.includes('BR')) {
      videoSource = 'Blu-ray';
    } else if (token.includes('WEB')) {
      videoSource = 'WEB-DL';
    } else {
      videoSource = srcMatch[1];
    }
  }

  // Year (prefer a 4-digit year 1950..2035 that is NOT at index 0 unless nothing else)
  let year: number | null = null;
  let yearIndex = -1;
  const yearMatches = [...work.matchAll(/(?:^|[.\s(_-])(19[5-9]\d|20[0-3]\d)(?:$|[.\s)_-])/g)];
  for (const ym of yearMatches) {
    const idx = ym.index ?? 0;
    const candidate = parseInt(ym[1], 10);
    // Avoid grabbing a movie title like "2012" if it's at position 0 and another year follows
    if (idx === 0 && yearMatches.length > 1) continue;
    year = candidate;
    yearIndex = idx;
    break;
  }

  // Cut title before year or before first technical tag
  const techCutRegex =
    /(?:^|[.\s(_-])(S\d{1,2}E\d{1,3}|T\d{1,2}E\d{1,3}|\d{1,2}x\d{1,3}|2160p|1080p|720p|480p|4K|UHD|WEB-?DL|WEBRip|Blu-?Ray|BDRip|BRRip|HDRip|DVDRip|x264|x265|H\.?264|H\.?265|HEVC|DUAL|DUBLADO|LEGENDADO|REMUX|AAC|AC3|DTS|5\.1|10bit|COMPLETE|COMPLETA|TEMPORADA|SEASON)/i;

  let cutPos = work.length;
  if (yearIndex > 0) {
    cutPos = Math.min(cutPos, yearIndex);
  }
  const techMatch = work.match(techCutRegex);
  if (techMatch && typeof techMatch.index === 'number' && techMatch.index > 0) {
    cutPos = Math.min(cutPos, techMatch.index);
  }

  let titlePart = work.slice(0, cutPos);
  // Replace dots/underscores with spaces and strip trailing hyphens/brackets
  titlePart = titlePart
    .replace(/[._]+/g, ' ')
    .replace(/\[.*?\]/g, ' ')
    .replace(/\(\s*\)/g, ' ')
    .replace(/[-–—\s]+$/g, '')
    .replace(/^[-–—\s]+/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (!titlePart) {
    titlePart = work.replace(/[._]+/g, ' ').trim();
  }

  return {
    cleanTitle: titlePart,
    year,
    quality,
    audioLabel,
    videoSource,
  };
}

export interface RawMediaInput {
  id: string;
  source: MediaSource;
  folderPath: string;
  fileName: string;
  totalSize: number;
  partsCount: number;
  folderPosterUrl?: string | null;
  subtitles?: SubtitleItem[];
  localFile?: File;
}

export function parseMediaFile(input: RawMediaInput): MediaFileItem {
  const folder = normalizeFolder(input.folderPath);
  const segments = folder.split('/').filter(Boolean);
  const ext = getExtension(input.fileName);

  const rootFolder = (segments[0] || '').toUpperCase();
  const isSeriesRoot =
    rootFolder.includes('SÉRIE') ||
    rootFolder.includes('SERIE') ||
    rootFolder.includes('TV') ||
    rootFolder.includes('ANIME') ||
    rootFolder.includes('SHOW');

  const epDetection = detectEpisodeFromText(input.fileName);
  let seasonNumber = epDetection.season;
  const episodeNumber = epDetection.episode;

  // Check folder path segments for season number
  if (seasonNumber === null) {
    for (let i = segments.length - 1; i >= 1; i--) {
      const detected = detectSeasonFromText(segments[i]);
      if (detected !== null) {
        seasonNumber = detected;
        break;
      }
    }
  }

  const kind: MediaKind =
    isSeriesRoot || (seasonNumber !== null && episodeNumber !== null) ? 'series' : 'movie';

  const fileMeta = extractReleaseMetadata(input.fileName);

  let parsedTitle = fileMeta.cleanTitle;
  let year = fileMeta.year;
  let seriesName: string | undefined;

  if (kind === 'series') {
    // Folder structure: /SÉRIES/<SeriesName>/<Temporada X>/file.mkv OR /SÉRIES/<SeriesName>/file.mkv
    let rawSeriesFolder = segments.length >= 2 ? segments[1] : '';
    if (!isSeriesRoot && segments.length >= 1) {
      // If user picked directly inside a series folder without /SÉRIES root
      rawSeriesFolder =
        detectSeasonFromText(segments[segments.length - 1]) !== null && segments.length >= 2
          ? segments[segments.length - 2]
          : segments[0];
    }

    if (rawSeriesFolder) {
      const seriesMeta = extractReleaseMetadata(rawSeriesFolder);
      seriesName = seriesMeta.cleanTitle || rawSeriesFolder;
      if (year === null && seriesMeta.year !== null) {
        year = seriesMeta.year;
      }
    } else {
      seriesName = fileMeta.cleanTitle;
    }

    if (seasonNumber === null) seasonNumber = 1;
    parsedTitle = seriesName;
  } else {
    // For movies, if filename is generic (e.g. "filme.mkv"), fall back to parent folder name
    if (segments.length >= 2 && (/^(filme|movie|video|disc\d*|part\d*)$/i.test(parsedTitle) || parsedTitle.length < 2)) {
      const folderMeta = extractReleaseMetadata(segments[segments.length - 1]);
      if (folderMeta.cleanTitle) parsedTitle = folderMeta.cleanTitle;
      if (year === null) year = folderMeta.year;
    }
  }

  return {
    id: input.id,
    source: input.source,
    kind,
    folderPath: folder,
    fileName: input.fileName,
    extension: ext,
    totalSize: input.totalSize,
    partsCount: Math.max(1, input.partsCount),
    parsedTitle,
    seriesName,
    year,
    seasonNumber,
    episodeNumber,
    episodeTitle: null,
    quality: fileMeta.quality,
    audioLabel: fileMeta.audioLabel,
    videoSource: fileMeta.videoSource,
    needsRemux: needsBrowserRemux(input.fileName, fileMeta.audioLabel),
    folderPosterUrl: input.folderPosterUrl ?? null,
    subtitles: input.subtitles ?? [],
    localFile: input.localFile,
  };
}

function slugifyId(prefix: string, raw: string): string {
  const normalized = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return `${prefix}-${normalized || 'item'}`;
}

export function buildCatalogFromFiles(files: MediaFileItem[]): {
  movies: MovieCatalogItem[];
  series: SeriesCatalogItem[];
} {
  const movieMap = new Map<string, MovieCatalogItem>();
  const seriesMap = new Map<
    string,
    {
      title: string;
      year: number | null;
      source: MediaSource;
      folderPath: string;
      posterUrl: string | null;
      files: MediaFileItem[];
    }
  >();

  const normKey = (s: string) =>
    s
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();

  for (const file of files) {
    if (isPromoOrJunkVideo(file)) continue;
    if (file.kind === 'movie') {
      const candidate: MovieCatalogItem = {
        id: `movie-${file.id}`,
        kind: 'movie',
        source: file.source,
        title: file.parsedTitle,
        year: file.year,
        folderPath: file.folderPath,
        quality: file.quality,
        audioLabel: file.audioLabel,
        videoSource: file.videoSource,
        totalSize: file.totalSize,
        partsCount: file.partsCount,
        extension: file.extension,
        needsRemux: file.needsRemux,
        file,
        posterUrl: file.folderPosterUrl ?? null,
        backdropUrl: null,
        overview: '',
        rating: null,
        genres: [],
        runtimeMinutes: null,
      };

      const mKey = `${file.source}:${normKey(file.parsedTitle)}:${file.year ?? ''}`;
      const existing = movieMap.get(mKey);
      if (!existing || candidate.totalSize > existing.totalSize) {
        movieMap.set(mKey, candidate);
      }
    } else {
      const seriesTitle = file.seriesName || file.parsedTitle;
      const key = `${file.source}:${normKey(seriesTitle)}`;
      const existing = seriesMap.get(key);
      if (existing) {
        existing.files.push(file);
        if (!existing.posterUrl && file.folderPosterUrl) {
          existing.posterUrl = file.folderPosterUrl;
        }
        if (existing.year === null && file.year !== null) {
          existing.year = file.year;
        }
      } else {
        const segs = file.folderPath.split('/').filter(Boolean);
        const baseFolder = segs.length >= 2 ? `/${segs[0]}/${segs[1]}` : file.folderPath;
        seriesMap.set(key, {
          title: seriesTitle,
          year: file.year,
          source: file.source,
          folderPath: baseFolder,
          posterUrl: file.folderPosterUrl ?? null,
          files: [file],
        });
      }
    }
  }

  const movies = [...movieMap.values()];
  const series: SeriesCatalogItem[] = [];

  for (const [, entry] of seriesMap) {
    const seasonsMap = new Map<number, Map<number, SeriesEpisodeItem>>();
    let fallbackEpCounter = 1;

    // Sort files naturally by filename first for clean fallback numbering
    const sortedFiles = [...entry.files].sort((a, b) =>
      a.fileName.localeCompare(b.fileName, 'pt-BR', { numeric: true })
    );

    for (const file of sortedFiles) {
      const sNum = file.seasonNumber ?? 1;
      const eNum = file.episodeNumber ?? fallbackEpCounter++;
      const epMap = seasonsMap.get(sNum) ?? new Map<number, SeriesEpisodeItem>();
      const candidate: SeriesEpisodeItem = {
        id: file.id,
        seasonNumber: sNum,
        episodeNumber: eNum,
        title: file.episodeTitle || `Episódio ${String(eNum).padStart(2, '0')}`,
        quality: file.quality,
        audioLabel: file.audioLabel,
        totalSize: file.totalSize,
        partsCount: file.partsCount,
        extension: file.extension,
        needsRemux: file.needsRemux,
        file,
      };
      const existingEp = epMap.get(eNum);
      if (!existingEp || candidate.totalSize > existingEp.totalSize) {
        epMap.set(eNum, candidate);
      }
      seasonsMap.set(sNum, epMap);
    }

    let totalEpisodes = 0;
    let totalSize = 0;
    const seasons: SeriesSeasonItem[] = [...seasonsMap.entries()]
      .sort(([a], [b]) => a - b)
      .map(([seasonNumber, epMap]) => {
        const episodes = [...epMap.values()].sort((a, b) => a.episodeNumber - b.episodeNumber);
        totalEpisodes += episodes.length;
        for (const ep of episodes) totalSize += ep.totalSize;
        return {
          seasonNumber,
          label: `Temporada ${seasonNumber}`,
          episodes,
        };
      });

    series.push({
      id: slugifyId(`series-${entry.source}`, entry.title),
      kind: 'series',
      source: entry.source,
      title: entry.title,
      year: entry.year,
      folderPath: entry.folderPath,
      seasons,
      totalEpisodes,
      totalSize,
      posterUrl: entry.posterUrl,
      backdropUrl: null,
      overview: '',
      rating: null,
      genres: [],
    });
  }

  movies.sort((a, b) => a.title.localeCompare(b.title, 'pt-BR'));
  series.sort((a, b) => a.title.localeCompare(b.title, 'pt-BR'));

  return { movies, series };
}
