export type MediaSource = 'telegram' | 'gdrive' | 'local' | 'pchd';
export type MediaKind = 'movie' | 'series';

export interface PcHdStatusResponse {
  configured: boolean;
  connected: boolean;
  fixedViaEnv: boolean;
  originHost?: string;
  folderName?: string;
  indexedCount?: number;
  totalBytes?: number;
  error?: string;
}

export interface GoogleDriveFolderSummary {
  id: string;
  name: string;
}

export interface TmdbMetadata {
  tmdbId: number;
  title: string;
  originalTitle?: string;
  overview: string;
  posterUrl: string | null;
  backdropUrl: string | null;
  releaseYear: number | null;
  rating: number | null;
  genres: string[];
  runtimeMinutes?: number | null;
}

export interface SubtitleItem {
  id: string;
  label: string;
  language: string;
  fileName: string;
  source: MediaSource;
  /** Only set for local File System Access subtitles */
  objectUrl?: string;
}

export interface MediaFileItem {
  id: string;
  source: MediaSource;
  kind: MediaKind;
  folderPath: string;
  fileName: string;
  extension: string;
  totalSize: number;
  partsCount: number;
  parsedTitle: string;
  seriesName?: string;
  year: number | null;
  seasonNumber: number | null;
  episodeNumber: number | null;
  episodeTitle?: string | null;
  quality: string | null;
  audioLabel: string | null;
  videoSource: string | null;
  needsRemux: boolean;
  /** Local cover image inside the same folder (object URL or API URL) */
  folderPosterUrl?: string | null;
  subtitles: SubtitleItem[];
  /** Present only for browser-local HD files */
  localFile?: File;
}

export interface MovieCatalogItem {
  id: string;
  kind: 'movie';
  source: MediaSource;
  title: string;
  year: number | null;
  folderPath: string;
  quality: string | null;
  audioLabel: string | null;
  videoSource: string | null;
  totalSize: number;
  partsCount: number;
  extension: string;
  needsRemux: boolean;
  file: MediaFileItem;
  posterUrl: string | null;
  backdropUrl: string | null;
  overview: string;
  rating: number | null;
  genres: string[];
  runtimeMinutes: number | null;
}

export interface SeriesEpisodeItem {
  id: string;
  seasonNumber: number;
  episodeNumber: number;
  title: string;
  quality: string | null;
  audioLabel: string | null;
  totalSize: number;
  partsCount: number;
  extension: string;
  needsRemux: boolean;
  file: MediaFileItem;
}

export interface SeriesSeasonItem {
  seasonNumber: number;
  label: string;
  episodes: SeriesEpisodeItem[];
}

export interface SeriesCatalogItem {
  id: string;
  kind: 'series';
  source: MediaSource;
  title: string;
  year: number | null;
  folderPath: string;
  seasons: SeriesSeasonItem[];
  totalEpisodes: number;
  totalSize: number;
  posterUrl: string | null;
  backdropUrl: string | null;
  overview: string;
  rating: number | null;
  genres: string[];
}

export type CatalogItem = MovieCatalogItem | SeriesCatalogItem;

export interface AudioTrackInfo {
  index: number;
  streamIndex: number;
  codec: string;
  language: string;
  title: string;
  channels: number;
  label: string;
}

export interface MediaProbeInfo {
  duration: number;
  bitrate?: number;
  videoCodec: string;
  videoPixFmt?: string;
  videoProfile?: string;
  videoLevel?: number;
  needsVideoTranscode?: boolean;
  width: number;
  height: number;
  audioTracks: AudioTrackInfo[];
  canDirectPlay: boolean;
}

export interface TelegramChannelSummary {
  id: string;
  title: string;
  username?: string | null;
  isPublic?: boolean;
  isDefaultTeleDrive: boolean;
}

export interface TelegramStatusResponse {
  configured: boolean;
  authenticated: boolean;
  fixedViaEnv?: boolean;
  hasTmdbKey: boolean;
  hasFfmpeg: boolean;
  user?: {
    firstName: string;
    lastName?: string;
    username?: string;
    phone?: string;
  };
  activeChannel?: {
    id: string;
    title: string;
    username?: string | null;
    isPublic?: boolean;
  } | null;
  channels?: TelegramChannelSummary[];
  indexedCount?: number;
  totalBytes?: number;
}

export interface WatchProgressEntry {
  mediaId: string;
  catalogId: string;
  kind?: MediaKind;
  source?: MediaSource;
  title: string;
  subtitle?: string;
  episodeLabel?: string;
  currentTime: number;
  duration: number;
  updatedAt: number;
  posterUrl?: string | null;
  backdropUrl?: string | null;
}
