import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';
import bigInt from 'big-integer';
import QRCode from 'qrcode';
import { Api, Logger, TelegramClient, errors, sessions } from 'telegram';
import { AuthKey } from 'telegram/crypto/AuthKey.js';
import { LogLevel } from 'telegram/extensions/Logger.js';
import { ConnectionTCPAbridged } from 'telegram/network/connection/TCPAbridged.js';
import { MTProtoSender } from 'telegram/network/MTProtoSender.js';
import { RequestState } from 'telegram/network/RequestState.js';
import { computeCheck } from 'telegram/Password.js';
import { LAYER } from 'telegram/tl/AllTLObjects.js';
import { FastNetSocket } from './fastNetSocket.ts';
import type {
  AudioTrackInfo,
  MediaFileItem,
  MediaProbeInfo,
  MovieCatalogItem,
  SeriesCatalogItem,
  SubtitleItem,
  TelegramChannelSummary,
} from '../src/types/media.ts';
import {
  buildCatalogFromFiles,
  isImageFile,
  isSubtitleFile,
  isVideoFile,
  parseMediaFile,
} from '../src/utils/filenameParser.ts';
import {
  ensureFfmpegReady,
  getFfmpegBin,
  getFfprobeBin,
  hasFfmpegAvailable,
} from './ffmpegRuntime.ts';
import { lookupTmdbMetadata } from './tmdb.ts';

const { StringSession } = sessions;

export { ensureFfmpegReady, getFfmpegBin, getFfprobeBin, hasFfmpegAvailable };

export const FIXED_TELEGRAM_CHANNEL = '@lanoflix';
export const FIXED_TELEGRAM_CHANNEL_URL = 'https://t.me/lanoflix';

function cleanEnvVal(v: string | undefined): string {
  return (v || '').trim().replace(/^["']|["']$/g, '').trim();
}

export function isTelegramConfigured(): boolean {
  const apiId = Number(cleanEnvVal(process.env.TELEGRAM_API_ID));
  const apiHash = cleanEnvVal(process.env.TELEGRAM_API_HASH);
  return Number.isInteger(apiId) && apiId > 0 && apiHash.length >= 16;
}

interface StoredSegment {
  seg: number;
  messageId: number;
  size: number;
  offsetStart: number;
  offsetEnd: number;
  media: Api.TypeMessageMedia;
}

export interface StoredTelegramMedia {
  id: string;
  folderPath: string;
  fileName: string;
  totalSize: number;
  parts: StoredSegment[];
  mimeType: string;
}

interface StoredAuxiliaryFile {
  id: string;
  folderPath: string;
  fileName: string;
  messageId: number;
  media: Api.TypeMessageMedia;
  mimeType: string;
}

interface PendingLogin {
  client: TelegramClient;
  phoneNumber: string;
  phoneCodeHash: string;
  createdAt: number;
}

interface PendingQrLogin {
  client: TelegramClient;
  qrUrl: string;
  qrDataUrl: string;
  expires: number;
  needsPassword: boolean;
}

function isFatalSessionError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toUpperCase();
  return (
    msg.includes('AUTH_KEY_DUPLICATED') ||
    msg.includes('AUTH_KEY_UNREGISTERED') ||
    msg.includes('AUTH_KEY_INVALID') ||
    msg.includes('SESSION_REVOKED') ||
    msg.includes('SESSION_EXPIRED') ||
    msg.includes('USER_DEACTIVATED')
  );
}

function hashSession(sessionStr: string): string {
  return crypto.createHash('sha256').update(sessionStr).digest('hex');
}

interface DcWorkerSlot {
  slotIndex: number;
  sender: MTProtoSender | null;
  connecting: Promise<MTProtoSender> | null;
  inFlight: number;
  lastUsedAt: number;
}

interface DcPoolState {
  workers: DcWorkerSlot[];
}

const PROBE_CACHE_FILE = '/tmp/lanoflix-tg-probes.json';
const CHUNK_SIZE_BYTES = 512 * 1024; // 524,288 bytes — strictly divides 1 MB

export class TeleDriveService {
  private client: TelegramClient | null = null;
  private pendingLogin: PendingLogin | null = null;
  private pendingQrLogin: PendingQrLogin | null = null;
  private activeChannel: {
    id: string;
    title: string;
    username?: string | null;
    isPublic?: boolean;
    entity: Api.TypeEntityLike;
  } | null = null;
  private channels: Array<{
    id: string;
    title: string;
    username?: string | null;
    isPublic?: boolean;
    entity: Api.TypeEntityLike;
    isDefault: boolean;
  }> = [];
  private mediaMap = new Map<string, StoredTelegramMedia>();
  private auxFileMap = new Map<string, StoredAuxiliaryFile>();
  private probeCache = new Map<string, MediaProbeInfo>();
  private inFlightProbes = new Map<string, Promise<MediaProbeInfo>>();
  private chunkCache = new Map<string, Buffer>();
  private edgeChunkCache = new Map<string, Buffer>();
  private inFlightChunks = new Map<
    string,
    { promise: Promise<Buffer>; waiters: number; controller: AbortController }
  >();
  private dcOptionsCache: Api.DcOption[] | null = null;
  private dcAuthKeys = new Map<number, AuthKey>();
  private dcAuthKeyLocks = new Map<number, Promise<AuthKey>>();
  private dcPools = new Map<number, DcPoolState>();
  private poolMaintenanceTimer: ReturnType<typeof setInterval> | null = null;
  private mainKeepaliveTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectMainInFlight: Promise<void> | null = null;
  private inFlightScan: Promise<{
    movies: MovieCatalogItem[];
    series: SeriesCatalogItem[];
    indexedCount: number;
    totalBytes: number;
  }> | null = null;
  private static readonly MAX_WORKERS_PER_DC = 3; // Up to 3 pipelined sockets per DC for smooth 1080p/4K streaming without flood storms
  private static readonly MAX_CACHED_CHUNKS = 192; // ~96 MB rolling LRU cache
  private static readonly MAX_EDGE_CHUNKS = 64; // ~32 MB pinned header/trailer cache (MP4 moov / MKV Cues)
  private catalogCache: {
    movies: MovieCatalogItem[];
    series: SeriesCatalogItem[];
    indexedCount: number;
    totalBytes: number;
    scannedAt: number;
    lastMessageId: number;
  } | null = null;
  private userInfo: {
    firstName: string;
    lastName?: string;
    username?: string;
    phone?: string;
  } | null = null;
  private autoConnectInFlight: Promise<boolean> | null = null;
  private deadSessionHashes = new Set<string>();
  private sessionInvalidated = false;

  constructor() {
    this.loadProbeCacheFromDisk();
  }

  private loadProbeCacheFromDisk(): void {
    try {
      if (!fs.existsSync(PROBE_CACHE_FILE)) return;
      const raw = fs.readFileSync(PROBE_CACHE_FILE, 'utf-8');
      const parsed = JSON.parse(raw) as Record<string, MediaProbeInfo>;
      if (parsed && typeof parsed === 'object') {
        let count = 0;
        for (const [k, v] of Object.entries(parsed)) {
          if (v && typeof v === 'object' && typeof v.videoCodec === 'string') {
            this.probeCache.set(k, v);
            count += 1;
            if (count >= 500) break;
          }
        }
      }
    } catch {
      // ignore corrupted disk cache
    }
  }

  private saveProbeCacheToDisk(): void {
    try {
      const obj: Record<string, MediaProbeInfo> = {};
      let count = 0;
      for (const [k, v] of this.probeCache) {
        obj[k] = v;
        count += 1;
        if (count >= 500) break;
      }
      fs.writeFileSync(PROBE_CACHE_FILE, JSON.stringify(obj), 'utf-8');
    } catch {
      // non-fatal
    }
  }

  private getCredentials(): { apiId: number; apiHash: string } {
    const apiId = Number(cleanEnvVal(process.env.TELEGRAM_API_ID));
    const apiHash = cleanEnvVal(process.env.TELEGRAM_API_HASH);
    if (!Number.isInteger(apiId) || apiId <= 0 || apiHash.length < 16) {
      throw new Error('TELEGRAM_API_ID e TELEGRAM_API_HASH não estão configurados nos Secrets.');
    }
    return { apiId, apiHash };
  }

  public isFixedViaEnv(): boolean {
    return Boolean(process.env.TELEGRAM_SESSION?.trim());
  }

  public isAuthenticated(): boolean {
    return Boolean(this.client && this.userInfo);
  }

  public isSessionInvalidated(): boolean {
    return this.sessionInvalidated;
  }

  public isSessionDead(sessionStr?: string): boolean {
    const clean = (sessionStr || '').trim();
    if (!clean) return false;
    return this.deadSessionHashes.has(hashSession(clean));
  }

  public getUserInfo() {
    return this.userInfo;
  }

  public getActiveChannel() {
    return this.activeChannel
      ? {
          id: this.activeChannel.id,
          title: this.activeChannel.title,
          username: this.activeChannel.username ?? null,
          isPublic: Boolean(this.activeChannel.isPublic || this.activeChannel.username),
        }
      : null;
  }

  public getChannels(): TelegramChannelSummary[] {
    return this.channels.map((ch) => ({
      id: ch.id,
      title: ch.title,
      username: ch.username ?? null,
      isPublic: Boolean(ch.isPublic || ch.username),
      isDefaultTeleDrive: ch.isDefault,
    }));
  }

  public getStats() {
    return {
      indexedCount: this.catalogCache?.indexedCount ?? 0,
      totalBytes: this.catalogCache?.totalBytes ?? 0,
    };
  }

  public getMediaById(id: string): StoredTelegramMedia | undefined {
    return this.mediaMap.get(id);
  }

  public getAuxFileById(id: string): StoredAuxiliaryFile | undefined {
    return this.auxFileMap.get(id);
  }

  private isMainClientAlive(): boolean {
    if (!this.client) return false;
    const sender = (
      this.client as unknown as {
        _sender?: {
          isConnected?: () => boolean;
          _transportConnected?: () => boolean;
          userDisconnected?: boolean;
          isReconnecting?: boolean;
        };
      }
    )._sender;
    if (!sender || sender.userDisconnected || sender.isReconnecting) return false;
    if (typeof sender._transportConnected === 'function') {
      return Boolean(sender.isConnected?.() && sender._transportConnected());
    }
    return Boolean(this.client.connected);
  }

  private async ensureClientConnected(): Promise<void> {
    if (!this.client) throw new Error('Telegram não conectado.');
    if (this.isMainClientAlive()) return;

    if (this.reconnectMainInFlight) {
      await this.reconnectMainInFlight;
      return;
    }

    const client = this.client;
    const run = (async () => {
      try {
        await Promise.race([
          client.connect(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('TIMEOUT_MAIN_RECONNECT')), 15_000)
          ),
        ]);
      } catch (err) {
        if (isFatalSessionError(err) && this.client === client) {
          const saved = this.exportSessionString();
          if (saved) this.deadSessionHashes.add(hashSession(saved));
          this.sessionInvalidated = true;
          await this.disconnect().catch(() => {});
          throw err;
        }
        throw err;
      }
    })();

    this.reconnectMainInFlight = run;
    try {
      await run;
    } finally {
      if (this.reconnectMainInFlight === run) {
        this.reconnectMainInFlight = null;
      }
    }
  }

  private startMainKeepalive(): void {
    if (this.mainKeepaliveTimer) return;
    this.mainKeepaliveTimer = setInterval(() => {
      if (!this.client || !this.userInfo) {
        this.stopMainKeepalive();
        return;
      }
      if (!this.isMainClientAlive()) {
        void this.ensureClientConnected().catch(() => {});
        return;
      }
      const sender = (this.client as unknown as { _sender?: MTProtoSender })._sender;
      if (sender && !sender.userDisconnected) {
        const ping = sender.send(new Api.Ping({ pingId: bigInt(Math.floor(Math.random() * 1e12)) }));
        if (ping) {
          void ping.catch(() => {});
        }
      }
    }, 55_000);
    this.mainKeepaliveTimer.unref?.();
  }

  private stopMainKeepalive(): void {
    if (this.mainKeepaliveTimer) {
      clearInterval(this.mainKeepaliveTimer);
      this.mainKeepaliveTimer = null;
    }
  }

  private createTelegramClient(sessionStr: string, apiId: number, apiHash: string): TelegramClient {
    const client = new TelegramClient(new StringSession(sessionStr), apiId, apiHash, {
      connection: ConnectionTCPAbridged,
      networkSocket: FastNetSocket as unknown as undefined,
      connectionRetries: 10,
      requestRetries: 5,
      retryDelay: 1000,
      autoReconnect: true,
      useIPV6: false,
      deviceModel: 'LANOFLIX Server',
      systemVersion: 'Linux',
      appVersion: '2.0.0',
      langCode: 'pt-br',
      systemLangCode: 'pt-br',
      baseLogger: new Logger(LogLevel.NONE),
    });
    client.onError = async (err: Error) => {
      if (isFatalSessionError(err) && this.client === client) {
        const saved = this.exportSessionString();
        if (saved) this.deadSessionHashes.add(hashSession(saved));
        this.sessionInvalidated = true;
        console.warn('Telegram active session revoked; disconnecting client:', err.message);
        await this.disconnect().catch(() => {});
      }
    };
    return client;
  }

  private preferredChannelId: string | null = FIXED_TELEGRAM_CHANNEL;

  public exportSessionString(): string {
    if (!this.client) return '';
    try {
      const saved = this.client.session.save() as unknown;
      return typeof saved === 'string' ? saved : '';
    } catch {
      return '';
    }
  }

  public async tryAutoConnect(sessionOverride?: string, preferredChannelId?: string): Promise<boolean> {
    if (preferredChannelId) {
      this.preferredChannelId = preferredChannelId;
    }

    if (this.isAuthenticated()) {
      if (preferredChannelId && !this.matchesChannelRef(this.activeChannel, preferredChannelId)) {
        await this.selectChannel(preferredChannelId).catch(() => {});
      }
      return true;
    }

    if (this.autoConnectInFlight) {
      const joined = await this.autoConnectInFlight;
      if (joined && preferredChannelId && !this.matchesChannelRef(this.activeChannel, preferredChannelId)) {
        await this.selectChannel(preferredChannelId).catch(() => {});
      }
      return joined;
    }

    const override = (sessionOverride || '').trim();
    const envSession = (process.env.TELEGRAM_SESSION || '').trim();
    let savedSession = '';
    if (override && !this.deadSessionHashes.has(hashSession(override))) {
      savedSession = override;
    } else if (envSession && !this.deadSessionHashes.has(hashSession(envSession))) {
      savedSession = envSession;
    } else {
      if (override && this.deadSessionHashes.has(hashSession(override))) {
        this.sessionInvalidated = true;
      }
      return false;
    }

    if (!isTelegramConfigured()) return false;

    const runConnect = async (): Promise<boolean> => {
      const sessionKey = hashSession(savedSession);
      let candidateClient: TelegramClient | null = null;
      try {
        const { apiId, apiHash } = this.getCredentials();
        candidateClient = this.createTelegramClient(savedSession, apiId, apiHash);
        await candidateClient.connect();
        const authorized = await candidateClient.isUserAuthorized();
        if (!authorized) {
          this.deadSessionHashes.add(sessionKey);
          this.sessionInvalidated = true;
          await candidateClient.destroy().catch(() => {});
          return false;
        }
        await this.finalizeClient(candidateClient, this.preferredChannelId || preferredChannelId);
        candidateClient = null;
        return true;
      } catch (err) {
        if (candidateClient && candidateClient !== this.client) {
          await candidateClient.destroy().catch(() => {});
        }
        if (isFatalSessionError(err)) {
          this.deadSessionHashes.add(sessionKey);
          this.sessionInvalidated = true;
          console.warn(
            'Telegram saved session was revoked (re-login required once):',
            err instanceof Error ? err.message : err
          );
        } else {
          console.warn(
            'Auto-connect Telegram deferred:',
            err instanceof Error ? err.message : err
          );
        }
        return false;
      } finally {
        this.autoConnectInFlight = null;
      }
    };

    this.autoConnectInFlight = runConnect();
    return await this.autoConnectInFlight;
  }

  public async startQrLogin(): Promise<{ qrUrl: string; qrDataUrl: string; expires: number }> {
    const { apiId, apiHash } = this.getCredentials();

    if (this.pendingQrLogin) {
      try {
        await this.pendingQrLogin.client.destroy();
      } catch {
        // ignore
      }
      this.pendingQrLogin = null;
    }

    const client = this.createTelegramClient('', apiId, apiHash);
    await client.connect();

    const result = await client.invoke(
      new Api.auth.ExportLoginToken({
        apiId,
        apiHash,
        exceptIds: [],
      })
    );

    if (!(result instanceof Api.auth.LoginToken)) {
      await client.destroy();
      throw new Error('O Telegram não retornou um QR Code válido. Tente novamente.');
    }

    const tokenB64 = Buffer.from(result.token).toString('base64url');
    const qrUrl = `tg://login?token=${tokenB64}`;
    const qrDataUrl = await QRCode.toDataURL(qrUrl, {
      width: 260,
      margin: 2,
      color: { dark: '#09090B', light: '#FFFFFF' },
    });

    this.pendingQrLogin = {
      client,
      qrUrl,
      qrDataUrl,
      expires: result.expires,
      needsPassword: false,
    };

    return { qrUrl, qrDataUrl, expires: result.expires };
  }

  public async pollQrLogin(): Promise<
    | { status: 'pending'; qrUrl: string; qrDataUrl: string; expires: number }
    | { status: 'needs_password' }
    | { status: 'authenticated'; sessionString: string }
    | { status: 'idle' }
  > {
    if (!this.pendingQrLogin) {
      return { status: 'idle' };
    }

    const { apiId, apiHash } = this.getCredentials();
    const state = this.pendingQrLogin;

    if (state.needsPassword) {
      return { status: 'needs_password' };
    }

    try {
      const result = await state.client.invoke(
        new Api.auth.ExportLoginToken({
          apiId,
          apiHash,
          exceptIds: [],
        })
      );

      if (result instanceof Api.auth.LoginToken) {
        const tokenB64 = Buffer.from(result.token).toString('base64url');
        const qrUrl = `tg://login?token=${tokenB64}`;
        if (qrUrl !== state.qrUrl) {
          state.qrUrl = qrUrl;
          state.qrDataUrl = await QRCode.toDataURL(qrUrl, {
            width: 260,
            margin: 2,
            color: { dark: '#09090B', light: '#FFFFFF' },
          });
        }
        state.expires = result.expires;
        return {
          status: 'pending',
          qrUrl: state.qrUrl,
          qrDataUrl: state.qrDataUrl,
          expires: state.expires,
        };
      }

      if (result instanceof Api.auth.LoginTokenMigrateTo) {
        await (state.client as unknown as { _switchDC: (dc: number) => Promise<void> })._switchDC(
          result.dcId
        );
        const migrated = await state.client.invoke(
          new Api.auth.ImportLoginToken({ token: result.token })
        );
        if (migrated instanceof Api.auth.LoginTokenSuccess) {
          const sessionString = String(state.client.session.save());
          this.pendingQrLogin = null;
          await this.finalizeClient(state.client);
          return { status: 'authenticated', sessionString };
        }
      }

      if (result instanceof Api.auth.LoginTokenSuccess) {
        const sessionString = String(state.client.session.save());
        this.pendingQrLogin = null;
        await this.finalizeClient(state.client);
        return { status: 'authenticated', sessionString };
      }

      return {
        status: 'pending',
        qrUrl: state.qrUrl,
        qrDataUrl: state.qrDataUrl,
        expires: state.expires,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('SESSION_PASSWORD_NEEDED')) {
        state.needsPassword = true;
        return { status: 'needs_password' };
      }
      throw new Error(`Erro ao verificar QR Code: ${msg}`);
    }
  }

  public async verifyQrPassword(password: string): Promise<{ sessionString: string }> {
    if (!this.pendingQrLogin) {
      throw new Error('Sessão de QR Code expirada. Gere um novo QR Code.');
    }
    const client = this.pendingQrLogin.client;
    try {
      const pwdInfo = await client.invoke(new Api.account.GetPassword());
      const srp = await computeCheck(pwdInfo, password);
      await client.invoke(new Api.auth.CheckPassword({ password: srp }));

      const sessionString = String(client.session.save());
      this.pendingQrLogin = null;
      await this.finalizeClient(client);
      return { sessionString };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('PASSWORD_HASH_INVALID')) {
        throw new Error('Senha de verificação em duas etapas (2FA) incorreta.');
      }
      throw new Error(`Falha ao validar senha 2FA: ${msg}`);
    }
  }

  public async sendLoginCode(
    phoneNumber: string,
    forceSMS = false
  ): Promise<{ phoneCodeHash: string; isCodeViaApp: boolean }> {
    const cleanPhone = phoneNumber.replace(/[^\d+]/g, '').trim();
    if (cleanPhone.length < 8 || cleanPhone.length > 20) {
      throw new Error('Número de telefone inválido. Use o formato internacional, ex.: +5511999999999.');
    }

    const { apiId, apiHash } = this.getCredentials();

    if (this.pendingLogin) {
      try {
        await this.pendingLogin.client.destroy();
      } catch {
        // ignore cleanup error
      }
      this.pendingLogin = null;
    }

    const client = this.createTelegramClient('', apiId, apiHash);
    await client.connect();

    // client.sendCode handles PHONE_MIGRATE DC switching automatically (e.g. DC2 -> DC1 for Brazil)
    const sent = await client.sendCode({ apiId, apiHash }, cleanPhone, forceSMS);

    if (!sent?.phoneCodeHash) {
      await client.destroy();
      throw new Error('O Telegram não retornou o código de verificação esperado.');
    }

    this.pendingLogin = {
      client,
      phoneNumber: cleanPhone,
      phoneCodeHash: sent.phoneCodeHash,
      createdAt: Date.now(),
    };

    return { phoneCodeHash: sent.phoneCodeHash, isCodeViaApp: Boolean(sent.isCodeViaApp) };
  }

  public async verifyLoginCode(
    code: string,
    password?: string
  ): Promise<{ needsPassword?: boolean; sessionString?: string }> {
    if (!this.pendingLogin) {
      throw new Error('Nenhuma solicitação de código ativa. Envie seu número novamente.');
    }

    const { client, phoneNumber, phoneCodeHash } = this.pendingLogin;
    const cleanCode = code.replace(/\s+/g, '').trim();

    try {
      if (password && password.length > 0) {
        const pwdInfo = await client.invoke(new Api.account.GetPassword());
        const srp = await computeCheck(pwdInfo, password);
        await client.invoke(new Api.auth.CheckPassword({ password: srp }));
      } else {
        await client.invoke(
          new Api.auth.SignIn({
            phoneNumber,
            phoneCodeHash,
            phoneCode: cleanCode,
          })
        );
      }

      const sessionString = String(client.session.save());
      this.pendingLogin = null;
      await this.finalizeClient(client);
      return { sessionString };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('SESSION_PASSWORD_NEEDED')) {
        return { needsPassword: true };
      }
      if (msg.includes('PHONE_CODE_INVALID')) {
        throw new Error('Código incorreto. Confira a mensagem recebida no Telegram.');
      }
      if (msg.includes('PHONE_CODE_EXPIRED')) {
        this.pendingLogin = null;
        throw new Error('O código expirou. Solicite um novo código.');
      }
      if (msg.includes('PASSWORD_HASH_INVALID')) {
        throw new Error('Senha de verificação em duas etapas (2FA) incorreta.');
      }
      throw new Error(`Falha ao autenticar no Telegram: ${msg}`);
    }
  }

  public async disconnect(): Promise<void> {
    this.stopMainKeepalive();
    this.reconnectMainInFlight = null;
    this.inFlightScan = null;
    if (this.pendingQrLogin) {
      try {
        await this.pendingQrLogin.client.destroy();
      } catch {
        // ignore
      }
      this.pendingQrLogin = null;
    }
    if (this.pendingLogin) {
      try {
        await this.pendingLogin.client.destroy();
      } catch {
        // ignore
      }
      this.pendingLogin = null;
    }
    await this.closeAllDownloadPools();
    if (this.client) {
      try {
        await this.client.destroy();
      } catch {
        // ignore
      }
    }
    this.client = null;
    this.userInfo = null;
    this.activeChannel = null;
    this.channels = [];
    this.mediaMap.clear();
    this.auxFileMap.clear();
    this.inFlightProbes.clear();
    this.chunkCache.clear();
    this.edgeChunkCache.clear();
    this.inFlightChunks.clear();
    this.dcOptionsCache = null;
    this.dcAuthKeys.clear();
    this.dcAuthKeyLocks.clear();
    this.catalogCache = null;
  }

  private async finalizeClient(client: TelegramClient, preferredChannelId?: string): Promise<void> {
    this.stopMainKeepalive();
    await this.closeAllDownloadPools();
    this.dcOptionsCache = null;
    this.dcAuthKeys.clear();
    this.dcAuthKeyLocks.clear();
    if (this.client && this.client !== client) {
      const prev = this.client;
      this.client = null;
      await prev.destroy().catch(() => {});
    }
    this.client = client;
    this.sessionInvalidated = false;
    const me = await client.getMe();
    if (me && me instanceof Api.User) {
      this.userInfo = {
        firstName: me.firstName || 'Usuário',
        lastName: me.lastName || undefined,
        username: me.username || undefined,
        phone: me.phone || undefined,
      };
    } else {
      this.userInfo = { firstName: 'Usuário' };
    }
    await this.loadDialogs(preferredChannelId);
    this.startMainKeepalive();
  }

  private normalizePublicChannelUsername(raw: string): string | null {
    const trimmed = raw.trim();
    if (!trimmed) return null;

    // Match https://t.me/username, t.me/username/123, telegram.me/username (skip private invite links +hash or joinchat)
    const linkMatch = /^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)\/([a-zA-Z][a-zA-Z0-9_]{3,31})(?:\/.*)?$/i.exec(
      trimmed
    );
    if (linkMatch) {
      const u = linkMatch[1];
      if (u.toLowerCase() === 'joinchat' || u.toLowerCase() === 'c') return null;
      return u;
    }

    // Match @username
    const atMatch = /^@([a-zA-Z][a-zA-Z0-9_]{3,31})$/.exec(trimmed);
    if (atMatch) return atMatch[1];

    // Bare username without spaces (not numeric channel ID)
    if (/^[a-zA-Z][a-zA-Z0-9_]{3,31}$/.test(trimmed)) {
      return trimmed;
    }

    return null;
  }

  private matchesChannelRef(
    ch: { id: string; title?: string; username?: string | null } | null | undefined,
    ref: string | null | undefined
  ): boolean {
    if (!ch || !ref) return false;
    const cleanRef = ref.trim();
    if (!cleanRef) return false;
    if (ch.id === cleanRef) return true;
    const normUser = this.normalizePublicChannelUsername(cleanRef);
    if (normUser && ch.username && ch.username.toLowerCase() === normUser.toLowerCase()) {
      return true;
    }
    if (ch.title && ch.title.toLowerCase() === cleanRef.toLowerCase()) {
      return true;
    }
    return false;
  }

  public async resolvePublicChannel(rawInput: string): Promise<{
    id: string;
    title: string;
    username: string | null;
    isPublic: boolean;
  }> {
    await this.ensureClientConnected();
    if (!this.client) throw new Error('Telegram não conectado.');

    const username = this.normalizePublicChannelUsername(rawInput);
    if (!username) {
      throw new Error(
        'Informe o @usuario ou link público do canal do Telegram (ex.: @meucanal ou https://t.me/meucanal).'
      );
    }

    let entity: unknown;
    try {
      entity = await this.client.getEntity(username);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/USERNAME_NOT_OCCUPIED|USERNAME_INVALID|Cannot find any entity/i.test(msg)) {
        throw new Error(`Canal público @${username} não encontrado no Telegram. Verifique o nome.`);
      }
      throw new Error(`Não foi possível abrir o canal público @${username}.`);
    }

    if (!(entity instanceof Api.Channel) && !(entity instanceof Api.Chat)) {
      throw new Error(`@${username} não é um canal ou grupo do Telegram.`);
    }

    const rawId = entity.id?.toString?.() ?? '';
    const formattedId =
      entity instanceof Api.Channel && !rawId.startsWith('-100') ? `-100${rawId}` : rawId;
    const title = entity.title || `@${username}`;
    const resolvedUsername =
      entity instanceof Api.Channel && entity.username ? entity.username : username;

    const existingIdx = this.channels.findIndex(
      (c) => c.id === formattedId || (c.username && c.username.toLowerCase() === resolvedUsername.toLowerCase())
    );
    const channelEntry = {
      id: formattedId,
      title,
      username: resolvedUsername,
      isPublic: true,
      entity,
      isDefault: true,
    };
    if (existingIdx >= 0) {
      this.channels[existingIdx] = channelEntry;
    } else {
      this.channels.unshift(channelEntry);
    }

    this.preferredChannelId = `@${resolvedUsername}`;
    this.activeChannel = {
      id: formattedId,
      title,
      username: resolvedUsername,
      isPublic: true,
      entity,
    };
    this.catalogCache = null;
    this.mediaMap.clear();
    this.auxFileMap.clear();
    this.probeCache.clear();

    return {
      id: formattedId,
      title,
      username: resolvedUsername,
      isPublic: true,
    };
  }

  public async loadDialogs(preferredChannelId?: string): Promise<TelegramChannelSummary[]> {
    await this.ensureClientConnected();
    if (!this.client) throw new Error('Telegram não conectado.');
    if (preferredChannelId && preferredChannelId.trim()) {
      this.preferredChannelId = preferredChannelId.trim();
    } else if (!this.preferredChannelId) {
      this.preferredChannelId = FIXED_TELEGRAM_CHANNEL;
    }

    const envRaw = (process.env.TELEGRAM_CHANNEL || '').trim();
    const envChannelRaw =
      envRaw && !/^teledrive storage$/i.test(envRaw) ? envRaw : FIXED_TELEGRAM_CHANNEL;
    const envChannelLower = envChannelRaw.toLowerCase();
    const envUsername =
      this.normalizePublicChannelUsername(envChannelRaw) ||
      this.normalizePublicChannelUsername(FIXED_TELEGRAM_CHANNEL);
    const fixedUsername = this.normalizePublicChannelUsername(FIXED_TELEGRAM_CHANNEL) || 'lanoflix';
    const dialogs = await this.client.getDialogs({ limit: 150 });

    const found: Array<{
      id: string;
      title: string;
      username?: string | null;
      isPublic?: boolean;
      entity: Api.TypeEntityLike;
      isDefault: boolean;
    }> = [];
    for (const d of dialogs) {
      if (!d.entity) continue;
      const isChannelOrChat = d.isChannel || d.isGroup;
      if (!isChannelOrChat) continue;

      const title = d.title || d.name || 'Canal sem nome';
      const id = String(d.id ?? '');
      const username =
        d.entity instanceof Api.Channel && d.entity.username ? d.entity.username : null;
      const isPublic = Boolean(username);
      const lower = title.toLowerCase();
      const isFixedChannel =
        Boolean(username && username.toLowerCase() === fixedUsername.toLowerCase()) ||
        this.matchesChannelRef({ id, title, username }, FIXED_TELEGRAM_CHANNEL);
      const isDefault =
        isFixedChannel ||
        this.matchesChannelRef({ id, title, username }, this.preferredChannelId) ||
        (Boolean(envUsername) &&
          Boolean(username) &&
          username!.toLowerCase() === envUsername!.toLowerCase()) ||
        lower === envChannelLower;

      found.push({ id, title, username, isPublic, entity: d.entity, isDefault });
    }

    // Sort fixed/preferred & public channels cleanly to the top
    found.sort(
      (a, b) =>
        Number(b.isDefault) - Number(a.isDefault) ||
        Number(Boolean(b.isPublic)) - Number(Boolean(a.isPublic)) ||
        a.title.localeCompare(b.title)
    );
    this.channels = found;
    this.activeChannel = null;

    // 1. Always try pinning the fixed platform channel (@lanoflix) first
    const fixedInDialogs = found.find((c) => this.matchesChannelRef(c, FIXED_TELEGRAM_CHANNEL));
    if (fixedInDialogs) {
      this.activeChannel = {
        id: fixedInDialogs.id,
        title: fixedInDialogs.title,
        username: fixedInDialogs.username,
        isPublic: fixedInDialogs.isPublic,
        entity: fixedInDialogs.entity,
      };
      this.preferredChannelId = FIXED_TELEGRAM_CHANNEL;
    } else {
      try {
        await this.resolvePublicChannel(FIXED_TELEGRAM_CHANNEL);
      } catch {
        // fall through to preferred/env fallback if @lanoflix couldn't be resolved transiently
      }
    }

    // 2. Fallback to preferredChannelId if fixed channel wasn't resolved
    if (!this.activeChannel && this.preferredChannelId) {
      const pinned = found.find((c) => this.matchesChannelRef(c, this.preferredChannelId));
      if (pinned) {
        this.activeChannel = {
          id: pinned.id,
          title: pinned.title,
          username: pinned.username,
          isPublic: pinned.isPublic,
          entity: pinned.entity,
        };
      } else if (this.normalizePublicChannelUsername(this.preferredChannelId)) {
        try {
          await this.resolvePublicChannel(this.preferredChannelId);
        } catch {
          // fall through
        }
      }
    }

    // 3. Fallback to default or first channel in dialogs
    if (!this.activeChannel && found.length > 0) {
      const def = found.find((c) => c.isDefault) ?? found[0];
      this.activeChannel = {
        id: def.id,
        title: def.title,
        username: def.username,
        isPublic: def.isPublic,
        entity: def.entity,
      };
    }

    return this.getChannels();
  }

  public async selectChannel(channelRef: string): Promise<void> {
    const cleanRef = channelRef.trim();
    if (!cleanRef) {
      throw new Error('Informe o ID ou @usuario do canal do Telegram.');
    }

    const match = this.channels.find((c) => this.matchesChannelRef(c, cleanRef));
    if (match) {
      this.preferredChannelId = match.username ? `@${match.username}` : match.id;
      this.activeChannel = {
        id: match.id,
        title: match.title,
        username: match.username,
        isPublic: match.isPublic,
        entity: match.entity,
      };
      this.catalogCache = null;
      this.mediaMap.clear();
      this.auxFileMap.clear();
      this.probeCache.clear();
      return;
    }

    // Not in user's top dialogs -> resolve directly as a public Telegram channel (@username or t.me/...)
    if (this.normalizePublicChannelUsername(cleanRef)) {
      await this.resolvePublicChannel(cleanRef);
      return;
    }

    throw new Error('Canal não encontrado. Para canais públicos, digite @nome_do_canal ou o link t.me/...');
  }

  private extractDocInfo(msg: Api.Message): {
    fileName: string;
    hasOriginalFileName: boolean;
    size: number;
    mimeType: string;
    isVideoDocument: boolean;
    videoWidth: number;
    videoHeight: number;
    videoDuration: number;
    media: Api.TypeMessageMedia;
  } | null {
    const media = msg.media;
    if (!media || !(media instanceof Api.MessageMediaDocument)) return null;
    const doc = media.document;
    if (!doc || !(doc instanceof Api.Document)) return null;

    let fileName = '';
    let isVideoAttr = false;
    let videoWidth = 0;
    let videoHeight = 0;
    let videoDuration = 0;

    for (const attr of doc.attributes) {
      if (attr instanceof Api.DocumentAttributeFilename && attr.fileName) {
        fileName = attr.fileName;
      } else if (attr instanceof Api.DocumentAttributeVideo) {
        isVideoAttr = true;
        videoWidth = attr.w || 0;
        videoHeight = attr.h || 0;
        videoDuration = attr.duration || 0;
      }
    }

    const size = Number(doc.size?.toString() ?? 0);
    const mimeType = doc.mimeType || 'application/octet-stream';
    const isVideoMime = mimeType.toLowerCase().startsWith('video/');
    const hasOriginalFileName = Boolean(fileName.trim());

    if (!fileName) {
      const ext = mimeType.includes('mp4')
        ? '.mp4'
        : mimeType.includes('matroska')
          ? '.mkv'
          : mimeType.includes('webm')
            ? '.webm'
            : mimeType.includes('quicktime')
              ? '.mov'
              : isVideoAttr || isVideoMime
                ? '.mp4'
                : '.bin';
      fileName = `video_${msg.id}${ext}`;
    } else if ((isVideoAttr || isVideoMime) && !isVideoFile(fileName) && !/\.part\d+$/i.test(fileName)) {
      // Ensure native Telegram videos with extensionless filenames are recognized as video
      const ext = mimeType.includes('matroska') ? '.mkv' : mimeType.includes('webm') ? '.webm' : '.mp4';
      fileName = `${fileName}${ext}`;
    }

    return {
      fileName,
      hasOriginalFileName,
      size,
      mimeType,
      isVideoDocument: isVideoAttr || isVideoMime || isVideoFile(fileName),
      videoWidth,
      videoHeight,
      videoDuration,
      media,
    };
  }

  /**
   * Public Telegram channels frequently post native videos with stripped/generic filenames
   * (e.g. `video_412.mp4`, `2_523194.mp4`) and put the actual movie/series title, year,
   * season/episode (`S01E01`, `1ª Temporada Ep 03`), and audio (`Dublado`/`Dual`) in `msg.message`.
   */
  private resolvePublicChannelMetadata(
    rawFileName: string,
    caption: string,
    docInfo: { hasOriginalFileName: boolean; videoHeight: number }
  ): { fileName: string; folderPath: string } {
    const extMatch = /(\.[a-z0-9]{2,5})$/i.exec(rawFileName);
    const ext = extMatch ? extMatch[1].toLowerCase() : '.mp4';
    const stem = rawFileName.replace(/\.[^.]+$/, '').trim();
    const isGenericName =
      !docInfo.hasOriginalFileName ||
      /^(video|vid|mov|img|file|doc|document|clip|media|telegram|tg)?[\s_-]*\d{2,}$/i.test(stem) ||
      /^\d+_\d+/.test(stem) ||
      stem.length < 3;

    const cleanCaption = caption
      .replace(/https?:\/\/\S+/gi, ' ')
      .replace(/@[a-zA-Z0-9_]+/g, ' ')
      .replace(/#[a-zA-Z0-9_À-ÿ]+/g, ' ')
      .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, ' ')
      .trim();

    // Check if caption carries season/episode markers (e.g. "S01E02", "1ª Temporada - Episódio 3")
    const captionLines = cleanCaption
      .split(/\r?\n/)
      .map((l) =>
        l
          .replace(/^(?:t[ií]tulo|nome|filme|s[eé]rie|anime|epis[oó]dio)\s*[:\-–—]\s*/i, '')
          .replace(/^\s*[-•*▸►🎬📺🍿🔥]+\s*/, '')
          .trim()
      )
      .filter((l) => l.length >= 2 && !/^(sinopse|g[eê]nero|elenco|dire[cç][aã]o|nota|imdb|avalia[cç][aã]o|canal|entre|acesse)\b/i.test(l));

    const seasonEpRegex =
      /(?:S(\d{1,2})\s*[._\-\s]?E(\d{1,3})|(\d{1,2})[xX](\d{1,3})|T(\d{1,2})\s*[._\-\s]?E[pP]?(\d{1,3})|(\d{1,2})[ªaº°]?\s*Temp(?:orada)?\s*[-–—:,.\s]*(?:Ep(?:is[oó]dio)?\.?\s*)?(\d{1,3}))/i;

    const captionSeMatch = seasonEpRegex.exec(cleanCaption);
    const fileSeMatch = seasonEpRegex.exec(rawFileName);
    const activeSeMatch = captionSeMatch || fileSeMatch;

    let seriesTag = '';
    if (activeSeMatch) {
      const sNum = parseInt(
        activeSeMatch[1] || activeSeMatch[3] || activeSeMatch[5] || activeSeMatch[7] || '1',
        10
      );
      const eNum = parseInt(
        activeSeMatch[2] || activeSeMatch[4] || activeSeMatch[6] || activeSeMatch[8] || '1',
        10
      );
      if (Number.isFinite(sNum) && Number.isFinite(eNum)) {
        seriesTag = `S${String(sNum).padStart(2, '0')}E${String(eNum).padStart(2, '0')}`;
      }
    }

    const yearMatch = /\b(19[5-9]\d|20[0-3]\d)\b/.exec(cleanCaption);
    const audioMatch = /\b(DUAL[\s._-]*AUDIO|DUAL|DUBLADO|DUB|LEGENDADO|LEG|NACIONAL)\b/i.exec(cleanCaption);
    const qualityMatch = /\b(2160p|4K|UHD|1080p|FULL\s*HD|720p|HD)\b/i.exec(cleanCaption);

    let effectiveFileName = rawFileName;

    if (captionLines.length > 0 && (isGenericName || (captionSeMatch && !fileSeMatch))) {
      // Pick first substantive line as title
      let titlePart = captionLines[0]
        .replace(seasonEpRegex, '')
        .replace(/\b(?:19[5-9]\d|20[0-3]\d)\b/, '')
        .replace(/[|•·]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80);

      // If first line was just "S01E01" or "Episódio 01", check second line
      if (titlePart.length < 2 && captionLines[1]) {
        titlePart = captionLines[1].slice(0, 80);
      }

      if (titlePart.length >= 2) {
        const parts: string[] = [titlePart];
        if (seriesTag) parts.push(seriesTag);
        if (yearMatch && !seriesTag) parts.push(`(${yearMatch[1]})`);
        if (qualityMatch) {
          const q = qualityMatch[1].toUpperCase().replace(/\s+/g, '');
          parts.push(q === 'FULLHD' ? '1080p' : q === 'HD' ? '720p' : q);
        } else if (docInfo.videoHeight >= 2000) {
          parts.push('4K');
        } else if (docInfo.videoHeight >= 1000) {
          parts.push('1080p');
        } else if (docInfo.videoHeight >= 680) {
          parts.push('720p');
        }
        if (audioMatch) parts.push(audioMatch[1].toUpperCase());

        effectiveFileName = `${parts.join(' ')}${ext}`;
      }
    }

    let folderPath = '/MOVIES';
    if (seriesTag || /\b(?:s[eé]rie|temporada|epis[oó]dio)\b/i.test(cleanCaption)) {
      const seriesTitleForFolder = effectiveFileName
        .replace(seasonEpRegex, '')
        .replace(/\.[^.]+$/, '')
        .replace(/\b(?:2160p|4K|1080p|720p|DUAL|DUBLADO|DUB|LEGENDADO|LEG)\b/gi, '')
        .replace(/[()[\]]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      folderPath = seriesTitleForFolder ? `/SERIES/${seriesTitleForFolder}` : '/SERIES';
    } else if (/\b(?:infantil|kids|desenho|anima[cç][aã]o|pixar|disney)\b/i.test(cleanCaption)) {
      folderPath = '/KIDS';
    }

    return { fileName: effectiveFileName, folderPath };
  }

  private parseTeleDriveCaption(text: string):
    | { type: 'part'; folder: string; name: string; seg: number; totalSegs: number }
    | { type: 'file'; folder: string; name?: string }
    | { type: 'index'; data: unknown }
    | null {
    const trimmed = text.trim();
    if (!trimmed) return null;

    if (trimmed.startsWith('teledrive_file_part:')) {
      try {
        const json = JSON.parse(trimmed.slice('teledrive_file_part:'.length).trim()) as Record<
          string,
          unknown
        >;
        if (typeof json.folder === 'string' && typeof json.name === 'string') {
          return {
            type: 'part',
            folder: json.folder,
            name: json.name,
            seg: typeof json.seg === 'number' ? json.seg : 0,
            totalSegs: typeof json.totalSegs === 'number' ? json.totalSegs : 1,
          };
        }
      } catch {
        return null;
      }
    }

    if (trimmed.startsWith('teledrive_file:')) {
      try {
        const json = JSON.parse(trimmed.slice('teledrive_file:'.length).trim()) as Record<
          string,
          unknown
        >;
        if (typeof json.folder === 'string') {
          return {
            type: 'file',
            folder: json.folder,
            name: typeof json.name === 'string' ? json.name : undefined,
          };
        }
      } catch {
        return null;
      }
    }

    if (trimmed.startsWith('teledrive_index gz:')) {
      try {
        const b64 = trimmed.slice('teledrive_index gz:'.length).trim();
        const unzipped = zlib.gunzipSync(Buffer.from(b64, 'base64')).toString('utf-8');
        return { type: 'index', data: JSON.parse(unzipped) };
      } catch {
        return null;
      }
    }

    return null;
  }

  private getProbeCacheKey(mediaId: string): string {
    const media = this.mediaMap.get(mediaId);
    return media ? `${mediaId}:${media.totalSize}` : mediaId;
  }

  public getCachedProbe(mediaId: string): MediaProbeInfo | undefined {
    return this.probeCache.get(this.getProbeCacheKey(mediaId)) ?? this.probeCache.get(mediaId);
  }

  public getInFlightProbe(mediaId: string): Promise<MediaProbeInfo> | undefined {
    return this.inFlightProbes.get(mediaId);
  }

  public async scanCatalog(forceRefresh = false): Promise<{
    movies: MovieCatalogItem[];
    series: SeriesCatalogItem[];
    indexedCount: number;
    totalBytes: number;
  }> {
    if (!forceRefresh && this.inFlightScan) {
      return this.inFlightScan;
    }

    const runScan = async () => {
      await this.ensureClientConnected();
      if (!this.client || !this.activeChannel) {
        throw new Error(`Conecte o Telegram para carregar o canal fixo ${FIXED_TELEGRAM_CHANNEL}.`);
      }

      let latestMessageId = 0;
      try {
        for await (const latest of this.client.iterMessages(this.activeChannel.entity, { limit: 1 })) {
          if (latest instanceof Api.Message) {
            latestMessageId = latest.id;
          }
        }
      } catch {
        // ignore check error and fall back to existing cache if available
      }

      if (
        this.catalogCache &&
        !forceRefresh &&
        (latestMessageId === 0 || latestMessageId === this.catalogCache.lastMessageId)
      ) {
        return this.catalogCache;
      }

      return await this.performFullCatalogScan(latestMessageId);
    };

    const p = runScan().finally(() => {
      if (this.inFlightScan === p) {
        this.inFlightScan = null;
      }
    });
    this.inFlightScan = p;
    return p;
  }

  private async performFullCatalogScan(latestMessageId: number): Promise<{
    movies: MovieCatalogItem[];
    series: SeriesCatalogItem[];
    indexedCount: number;
    totalBytes: number;
  }> {
    if (!this.client || !this.activeChannel) {
      throw new Error(`Conecte o Telegram para carregar o canal fixo ${FIXED_TELEGRAM_CHANNEL}.`);
    }

    const partGroups = new Map<
      string,
      {
        folderPath: string;
        fileName: string;
        mimeType: string;
        totalSegs: number;
        parts: Array<{ seg: number; messageId: number; size: number; media: Api.TypeMessageMedia }>;
      }
    >();

    const singleVideos: Array<{
      folderPath: string;
      fileName: string;
      mimeType: string;
      messageId: number;
      groupedId?: string | null;
      size: number;
      media: Api.TypeMessageMedia;
    }> = [];

    const channelPhotos: Array<{
      messageId: number;
      groupedId?: string | null;
      auxId: string;
    }> = [];

    const auxByFolder = new Map<
      string,
      { posterId?: string; subtitles: SubtitleItem[] }
    >();

    const docByMessageId = new Map<
      number,
      { fileName: string; size: number; mimeType: string; media: Api.TypeMessageMedia }
    >();

    // Collect teledrive_index snapshots to respect trashed items & authoritative segment order
    const indexSnapshots = new Map<
      number,
      Array<{
        name?: string;
        folderPath?: string;
        messageId?: number;
        trashed?: boolean;
        segments?: Array<{ messageId: number; size: number }>;
      }>
    >();

    this.mediaMap.clear();
    this.auxFileMap.clear();
    // Preserve probeCache across catalog scans so previously analyzed movies never re-probe!

    const addPartSegment = (
      folderPath: string,
      logicalName: string,
      mimeType: string,
      seg: number,
      totalSegs: number,
      segItem: { seg: number; messageId: number; size: number; media: Api.TypeMessageMedia }
    ) => {
      const key = logicalName.trim().toLowerCase();
      const existing = partGroups.get(key);
      if (existing) {
        if (totalSegs > existing.totalSegs) existing.totalSegs = totalSegs;
        // iterMessages walks newest -> oldest; keep the newest message for each segment index
        if (!existing.parts.some((p) => p.seg === seg)) {
          existing.parts.push(segItem);
        }
      } else {
        partGroups.set(key, {
          folderPath,
          fileName: logicalName,
          mimeType,
          totalSegs,
          parts: [segItem],
        });
      }
    };

    // Scan up to 4000 messages from the active public or TeleDrive channel
    for await (const msg of this.client.iterMessages(this.activeChannel.entity, { limit: 4000 })) {
      if (!(msg instanceof Api.Message)) continue;
      const caption = msg.message || '';
      const parsed = this.parseTeleDriveCaption(caption);

      // Parse TeleDrive gzipped index chunks (text messages without document attachments)
      if (parsed?.type === 'index' && parsed.data && typeof parsed.data === 'object') {
        const idxObj = parsed.data as {
          savedAt?: number;
          files?: Array<{
            name?: string;
            folderPath?: string;
            messageId?: number;
            trashed?: boolean;
            segments?: Array<{ messageId: number; size: number }>;
          }>;
        };
        if (Array.isArray(idxObj.files)) {
          const snapKey = typeof idxObj.savedAt === 'number' ? idxObj.savedAt : 0;
          const list = indexSnapshots.get(snapKey) ?? [];
          list.push(...idxObj.files);
          indexSnapshots.set(snapKey, list);
        }
        continue;
      }

      // Capture MessageMediaPhoto posters posted alongside videos in public Telegram channels
      if (msg.media instanceof Api.MessageMediaPhoto) {
        const auxId = `aux_photo_${msg.id}`;
        this.auxFileMap.set(auxId, {
          id: auxId,
          folderPath: '/PHOTOS',
          fileName: `poster_${msg.id}.jpg`,
          messageId: msg.id,
          media: msg.media,
          mimeType: 'image/jpeg',
        });
        channelPhotos.push({
          messageId: msg.id,
          groupedId: msg.groupedId ? msg.groupedId.toString() : null,
          auxId,
        });
        continue;
      }

      const docInfo = this.extractDocInfo(msg);
      if (!docInfo) continue;
      docByMessageId.set(msg.id, docInfo);

      if (parsed?.type === 'part') {
        if (/^\/(lixeira|trash|\.trash)(\/|$)/i.test(parsed.folder)) continue;
        addPartSegment(parsed.folder, parsed.name, docInfo.mimeType, parsed.seg, parsed.totalSegs, {
          seg: parsed.seg,
          messageId: msg.id,
          size: docInfo.size,
          media: docInfo.media,
        });
        continue;
      }

      const isTeleDriveFile = parsed?.type === 'file';
      let folderPath = isTeleDriveFile ? parsed.folder : '/MOVIES';
      if (/^\/(lixeira|trash|\.trash)(\/|$)/i.test(folderPath)) continue;

      // TeleDrive uploads segment 0 (.part001) with a `teledrive_file:` caption instead of `teledrive_file_part:`.
      // Detect `.partNNN` suffix on the underlying document filename so segment 0 joins the same multi-part group!
      const partSuffixMatch = /\.part(\d+)$/i.exec(docInfo.fileName);
      if (partSuffixMatch) {
        const partNumber = Math.max(1, parseInt(partSuffixMatch[1], 10) || 1);
        const seg = partNumber - 1;
        const logicalName =
          (isTeleDriveFile && parsed.name) || docInfo.fileName.replace(/\.part\d+$/i, '');
        addPartSegment(folderPath, logicalName, docInfo.mimeType, seg, partNumber, {
          seg,
          messageId: msg.id,
          size: docInfo.size,
          media: docInfo.media,
        });
        continue;
      }

      let fileName = (isTeleDriveFile && parsed.name) || docInfo.fileName;

      if (docInfo.isVideoDocument || isVideoFile(fileName)) {
        if (!isTeleDriveFile) {
          const enriched = this.resolvePublicChannelMetadata(fileName, caption, docInfo);
          fileName = enriched.fileName;
          folderPath = enriched.folderPath;
        }
        singleVideos.push({
          folderPath,
          fileName,
          mimeType: docInfo.mimeType,
          messageId: msg.id,
          groupedId: msg.groupedId ? msg.groupedId.toString() : null,
          size: docInfo.size,
          media: docInfo.media,
        });
      } else if (isImageFile(fileName) || isSubtitleFile(fileName)) {
        const auxId = `aux_${msg.id}`;
        this.auxFileMap.set(auxId, {
          id: auxId,
          folderPath,
          fileName,
          messageId: msg.id,
          media: docInfo.media,
          mimeType: docInfo.mimeType,
        });
        const bucket = auxByFolder.get(folderPath) ?? { subtitles: [] };
        if (isImageFile(fileName) && !bucket.posterId) {
          bucket.posterId = auxId;
        } else if (isSubtitleFile(fileName)) {
          bucket.subtitles.push({
            id: auxId,
            label: fileName.replace(/\.[^.]+$/, ''),
            language: /pt|por|br|dub/i.test(fileName) ? 'pt-BR' : /en|eng/i.test(fileName) ? 'en' : 'und',
            fileName,
            source: 'telegram',
          });
        }
        auxByFolder.set(folderPath, bucket);
      }
    }

    // Extract trashed message IDs and authoritative multi-part segment mappings from the latest teledrive_index snapshot
    const trashedMsgIds = new Set<number>();
    const authoritativeSegments = new Map<
      string,
      { folderPath: string; fileName: string; segments: Array<{ messageId: number; size: number }> }
    >();
    if (indexSnapshots.size > 0) {
      const latestSnapKey = Math.max(...indexSnapshots.keys());
      const latestEntries = indexSnapshots.get(latestSnapKey) ?? [];
      for (const entry of latestEntries) {
        if (entry.trashed) {
          if (typeof entry.messageId === 'number' && entry.messageId > 0) {
            trashedMsgIds.add(entry.messageId);
          }
          if (Array.isArray(entry.segments)) {
            for (const s of entry.segments) {
              if (typeof s.messageId === 'number') trashedMsgIds.add(s.messageId);
            }
          }
          continue;
        }
        if (
          typeof entry.name === 'string' &&
          Array.isArray(entry.segments) &&
          entry.segments.length > 1 &&
          isVideoFile(entry.name)
        ) {
          const folder = typeof entry.folderPath === 'string' ? entry.folderPath : '/MOVIES';
          if (/^\/(lixeira|trash|\.trash)(\/|$)/i.test(folder)) continue;
          const allPresent = entry.segments.every((s) => docByMessageId.has(s.messageId));
          if (allPresent) {
            authoritativeSegments.set(entry.name.trim().toLowerCase(), {
              folderPath: folder,
              fileName: entry.name,
              segments: entry.segments,
            });
          }
        }
      }
    }

    // Fallback: if any partGroup is still missing seg 0, promote a matching singleVideo entry to seg 0
    const promotedSingleMsgIds = new Set<number>();
    for (const [key, group] of partGroups) {
      if (!group.parts.some((p) => p.seg === 0)) {
        const match = singleVideos.find(
          (v) => v.fileName.trim().toLowerCase() === key && !trashedMsgIds.has(v.messageId)
        );
        if (match) {
          group.parts.push({
            seg: 0,
            messageId: match.messageId,
            size: match.size,
            media: match.media,
          });
          promotedSingleMsgIds.add(match.messageId);
        }
      }
    }

    // Apply authoritative segment order from teledrive_index whenever available
    for (const [key, auth] of authoritativeSegments) {
      const firstDoc = docByMessageId.get(auth.segments[0].messageId);
      if (!firstDoc) continue;
      partGroups.set(key, {
        folderPath: auth.folderPath,
        fileName: auth.fileName,
        mimeType: firstDoc.mimeType,
        totalSegs: auth.segments.length,
        parts: auth.segments.map((s, idx) => {
          const doc = docByMessageId.get(s.messageId)!;
          return {
            seg: idx,
            messageId: s.messageId,
            size: doc.size,
            media: doc.media,
          };
        }),
      });
    }

    const mediaFiles: MediaFileItem[] = [];
    const seenVideoNames = new Set<string>();
    let totalBytes = 0;

    // 1. Reconstruct multi-part TeleDrive files (.part001, .part002, .part003...)
    for (const [key, group] of partGroups) {
      if (!isVideoFile(group.fileName)) continue;
      const activeParts = group.parts.filter((p) => !trashedMsgIds.has(p.messageId));
      if (activeParts.length === 0) continue;

      const sortedParts = [...activeParts].sort((a, b) => a.seg - b.seg);
      // Skip incomplete uploads missing the beginning segment (seg 0) so ffmpeg never reads garbage offsets
      if (sortedParts[0].seg !== 0) continue;

      seenVideoNames.add(key);

      let cursor = 0;
      const storedParts: StoredSegment[] = sortedParts.map((p) => {
        const start = cursor;
        cursor += p.size;
        return {
          seg: p.seg,
          messageId: p.messageId,
          size: p.size,
          offsetStart: start,
          offsetEnd: cursor,
          media: p.media,
        };
      });

      const id = `tg_${crypto.createHash('sha1').update(key).digest('hex').slice(0, 16)}`;
      this.mediaMap.set(id, {
        id,
        folderPath: group.folderPath,
        fileName: group.fileName,
        totalSize: cursor,
        parts: storedParts,
        mimeType: group.mimeType,
      });

      totalBytes += cursor;
      const aux = auxByFolder.get(group.folderPath);
      mediaFiles.push(
        parseMediaFile({
          id,
          source: 'telegram',
          folderPath: group.folderPath,
          fileName: group.fileName,
          totalSize: cursor,
          partsCount: storedParts.length,
          folderPosterUrl: aux?.posterId ? `/api/telegram/aux/${aux.posterId}` : null,
          subtitles: aux?.subtitles ?? [],
        })
      );
    }

    // 2. Single-part TeleDrive / Public Channel video files (deduplicated newest-first)
    for (const item of singleVideos) {
      if (trashedMsgIds.has(item.messageId) || promotedSingleMsgIds.has(item.messageId)) continue;
      const normName = item.fileName.trim().toLowerCase();
      if (seenVideoNames.has(normName)) continue;
      seenVideoNames.add(normName);

      const id = `tg_msg_${item.messageId}`;
      this.mediaMap.set(id, {
        id,
        folderPath: item.folderPath,
        fileName: item.fileName,
        totalSize: item.size,
        parts: [
          {
            seg: 0,
            messageId: item.messageId,
            size: item.size,
            offsetStart: 0,
            offsetEnd: item.size,
            media: item.media,
          },
        ],
        mimeType: item.mimeType,
      });

      totalBytes += item.size;
      const aux = auxByFolder.get(item.folderPath);
      // Match adjacent photo posted right before/with the video in public channels as fallback cover
      const adjacentPhoto =
        !aux?.posterId
          ? channelPhotos.find(
              (p) =>
                (item.groupedId && p.groupedId === item.groupedId) ||
                (p.messageId < item.messageId && item.messageId - p.messageId <= 2)
            )
          : undefined;
      const fallbackPosterId = aux?.posterId || adjacentPhoto?.auxId || null;

      mediaFiles.push(
        parseMediaFile({
          id,
          source: 'telegram',
          folderPath: item.folderPath,
          fileName: item.fileName,
          totalSize: item.size,
          partsCount: 1,
          folderPosterUrl: fallbackPosterId ? `/api/telegram/aux/${fallbackPosterId}` : null,
          subtitles: aux?.subtitles ?? [],
        })
      );
    }

    const { movies, series } = buildCatalogFromFiles(mediaFiles);

    // Enrich catalog with TMDB covers & synopses (bounded concurrency)
    await this.enrichWithTmdb(movies, series);

    this.catalogCache = {
      movies,
      series,
      indexedCount: mediaFiles.length,
      totalBytes,
      scannedAt: Date.now(),
      lastMessageId: latestMessageId,
    };

    return this.catalogCache;
  }

  private async enrichWithTmdb(
    movies: MovieCatalogItem[],
    series: SeriesCatalogItem[]
  ): Promise<void> {
    const tasks: Array<() => Promise<void>> = [
      ...movies.map((m) => async () => {
        const meta = await lookupTmdbMetadata('movie', m.title, m.year);
        if (!meta) return;
        m.title = meta.title || m.title;
        m.posterUrl = meta.posterUrl || m.posterUrl;
        m.backdropUrl = meta.backdropUrl || m.backdropUrl;
        m.overview = meta.overview || m.overview;
        m.rating = meta.rating;
        m.genres = meta.genres;
        if (meta.releaseYear && !m.year) m.year = meta.releaseYear;
      }),
      ...series.map((s) => async () => {
        const meta = await lookupTmdbMetadata('series', s.title, s.year);
        if (!meta) return;
        s.title = meta.title || s.title;
        s.posterUrl = meta.posterUrl || s.posterUrl;
        s.backdropUrl = meta.backdropUrl || s.backdropUrl;
        s.overview = meta.overview || s.overview;
        s.rating = meta.rating;
        s.genres = meta.genres;
        if (meta.releaseYear && !s.year) s.year = meta.releaseYear;
      }),
    ];

    const concurrency = 6;
    let index = 0;
    const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
      while (index < tasks.length) {
        const current = index++;
        await tasks[current]();
      }
    });
    await Promise.all(workers);
  }

  private async refreshPartMedia(part: StoredSegment): Promise<void> {
    await this.ensureClientConnected();
    if (!this.client || !this.activeChannel) return;
    const msgs = await this.client.getMessages(this.activeChannel.entity, {
      ids: [part.messageId],
    });
    const fresh = msgs?.[0];
    if (fresh instanceof Api.Message && fresh.media instanceof Api.MessageMediaDocument) {
      part.media = fresh.media;
    }
  }

  private getFileLocation(part: StoredSegment): {
    location: Api.InputDocumentFileLocation;
    dcId: number;
  } {
    if (
      !(part.media instanceof Api.MessageMediaDocument) ||
      !(part.media.document instanceof Api.Document)
    ) {
      throw new Error('Documento de mídia inválido no Telegram.');
    }
    const doc = part.media.document;
    return {
      dcId: doc.dcId,
      location: new Api.InputDocumentFileLocation({
        id: doc.id,
        accessHash: doc.accessHash,
        fileReference: doc.fileReference,
        thumbSize: '',
      }),
    };
  }

  /**
   * Resolves a clean, non-CDN, non-tcpoOnly IPv4 endpoint for a Telegram DC.
   * Avoids GramJS's unfiltered getDC() which can accidentally return tcpoOnly/CDN IPs.
   */
  private async resolveDcEndpoint(
    dcId: number,
    allowMediaOnly: boolean
  ): Promise<{ ipAddress: string; port: number }> {
    await this.ensureClientConnected();
    if (!this.client) throw new Error('Telegram não conectado.');

    // Reuse the proven home DC endpoint whenever possible
    if (
      dcId === this.client.session.dcId &&
      this.client.session.serverAddress &&
      !this.client.session.serverAddress.includes(':')
    ) {
      return {
        ipAddress: this.client.session.serverAddress,
        port: this.client.session.port || 443,
      };
    }

    if (!this.dcOptionsCache) {
      const cfg = (await this.client.invoke(new Api.help.GetConfig())) as Api.Config;
      this.dcOptionsCache = Array.isArray(cfg?.dcOptions) ? cfg.dcOptions : [];
    }

    const ipv4 = this.dcOptionsCache.filter(
      (opt) => opt.id === dcId && !opt.ipv6 && !opt.cdn && !opt.tcpoOnly
    );

    // Prefer regular DCs first (required for Export/ImportAuthorization and GetConfig)
    const primary = ipv4.find((opt) => !opt.mediaOnly);
    if (primary) {
      return { ipAddress: primary.ipAddress, port: primary.port || 443 };
    }
    if (allowMediaOnly && ipv4.length > 0) {
      return { ipAddress: ipv4[0].ipAddress, port: ipv4[0].port || 443 };
    }

    // Fallback to GramJS default resolver
    const fallback = await this.client.getDC(dcId, false);
    return { ipAddress: fallback.ipAddress, port: fallback.port || 443 };
  }

  private startPoolMaintenance(): void {
    if (this.poolMaintenanceTimer) return;
    this.poolMaintenanceTimer = setInterval(() => {
      const now = Date.now();
      for (const [dcId, pool] of this.dcPools) {
        let anyActive = false;
        for (const worker of pool.workers) {
          const sender = worker.sender;
          if (!sender) continue;
          const idleMs = now - worker.lastUsedAt;
          if (worker.inFlight === 0 && idleMs > 6 * 60_000) {
            worker.sender = null;
            void sender.disconnect().catch(() => {});
          } else if (!this.isSenderHealthy(sender)) {
            worker.sender = null;
            void sender.disconnect().catch(() => {});
          } else {
            anyActive = true;
            // Gentle keepalive Ping while paused so Cloud NAT never drops an active movie socket
            if (worker.inFlight === 0 && idleMs >= 45_000 && idleMs <= 4 * 60_000) {
              const pingReq = sender.send(
                new Api.Ping({ pingId: bigInt(Math.floor(Math.random() * 1e12)) })
              );
              if (pingReq) {
                void pingReq.catch(() => {});
              }
            }
          }
        }
        if (!anyActive && pool.workers.every((w) => !w.connecting)) {
          this.dcPools.delete(dcId);
        }
      }
      if (this.dcPools.size === 0 && this.poolMaintenanceTimer) {
        clearInterval(this.poolMaintenanceTimer);
        this.poolMaintenanceTimer = null;
      }
    }, 40_000);
    this.poolMaintenanceTimer.unref?.();
  }

  private async closeAllDownloadPools(): Promise<void> {
    if (this.poolMaintenanceTimer) {
      clearInterval(this.poolMaintenanceTimer);
      this.poolMaintenanceTimer = null;
    }
    const disconnects: Array<Promise<unknown>> = [];
    for (const pool of this.dcPools.values()) {
      for (const worker of pool.workers) {
        const s = worker.sender;
        worker.sender = null;
        worker.connecting = null;
        worker.inFlight = 0;
        if (s) {
          disconnects.push(s.disconnect().catch(() => {}));
        }
      }
    }
    this.dcPools.clear();
    if (disconnects.length > 0) {
      await Promise.allSettled(disconnects);
    }
  }

  private async resetDcPool(dcId: number, dropAuthKey = false): Promise<void> {
    if (dropAuthKey && this.client && dcId !== this.client.session.dcId) {
      this.dcAuthKeys.delete(dcId);
    }
    const pool = this.dcPools.get(dcId);
    if (!pool) return;
    this.dcPools.delete(dcId);
    await Promise.allSettled(
      pool.workers.map((w) => {
        const s = w.sender;
        w.sender = null;
        w.connecting = null;
        w.inFlight = 0;
        return s ? s.disconnect().catch(() => {}) : Promise.resolve();
      })
    );
  }

  private evictWorker(dcId: number, slotIndex: number, senderToDrop?: MTProtoSender | null): void {
    const pool = this.dcPools.get(dcId);
    const slot = pool?.workers[slotIndex];
    if (!slot) return;
    if (senderToDrop && slot.sender !== senderToDrop) return;
    const prev = slot.sender;
    slot.sender = null;
    if (prev) {
      void prev.disconnect().catch(() => {});
    }
  }

  private isSenderHealthy(sender: MTProtoSender | null): boolean {
    if (!sender || sender.userDisconnected) return false;
    const sAny = sender as unknown as {
      _transportConnected?: () => boolean;
      isReconnecting?: boolean;
      _connection?: { _connected?: boolean; socket?: { closed?: boolean } };
    };
    if (sAny.isReconnecting) return false;
    if (sAny._connection?.socket?.closed) return false;
    if (typeof sAny._transportConnected === 'function') {
      return Boolean(sender.isConnected() && sAny._transportConnected());
    }
    return sender.isConnected();
  }

  private async createConnectedDcSender(
    dcId: number,
    slotIndex: number,
    existingAuthKey?: AuthKey
  ): Promise<MTProtoSender> {
    await this.ensureClientConnected();
    if (!this.client) throw new Error('Telegram não conectado.');

    const dc = await this.resolveDcEndpoint(dcId, false);
    const logger = new Logger(LogLevel.NONE);
    let createdSender: MTProtoSender | null = null;

    // autoReconnect: false -> we own teardown & clean InitConnection on break (zero zombie sockets!)
    const sender = new MTProtoSender(existingAuthKey || new AuthKey(), {
      logger,
      dcId,
      retries: 2,
      delay: 500,
      autoReconnect: false,
      connectTimeout: 10,
      authKeyCallback: async () => {
        // Do NOT publish foreign DC auth keys to dcAuthKeys until Export/ImportAuthorization finishes!
      },
      onConnectionBreak: () => {
        // CRITICAL: Never wipe a valid foreign DC authKey on a transient TCP socket blip!
        // Keeping dcAuthKeys cached avoids expensive ExportAuthorization + DH handshake storms
        // (and FLOOD_WAIT freezes). Keys are invalidated only on genuine AUTH_KEY_* errors.
        this.evictWorker(dcId, slotIndex, createdSender);
      },
      isMainSender: false,
      client: this.client,
      securityChecks: true,
      reconnectRetries: 0,
      _exportedSenderPromises: new Map(),
    });
    createdSender = sender;

    const conn = new ConnectionTCPAbridged({
      ip: dc.ipAddress,
      port: dc.port,
      dcId,
      loggers: logger,
      proxy: undefined,
      testServers: false,
      socket: FastNetSocket as unknown as typeof import('telegram/extensions/PromisedNetSockets.js').PromisedNetSockets,
    });

    const connected = await Promise.race([
      sender.connect(conn, true),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('TIMEOUT')), 12_000)),
    ]);
    if (!connected || !this.isSenderHealthy(sender)) {
      await sender.disconnect().catch(() => {});
      throw new Error('CONNECTION_FAILED');
    }

    const { apiId } = this.getCredentials();
    const isForeignDc = this.client.session.dcId !== dcId;

    if (isForeignDc && !existingAuthKey?.getKey()) {
      const exported = await this.client.invoke(new Api.auth.ExportAuthorization({ dcId }));
      const initReq = new Api.InvokeWithLayer({
        layer: LAYER,
        query: new Api.InitConnection({
          apiId,
          deviceModel: 'LANOFLIX Server',
          systemVersion: 'Linux',
          appVersion: '2.0.0',
          langCode: 'pt-br',
          langPack: '',
          systemLangCode: 'pt-br',
          query: new Api.auth.ImportAuthorization({
            id: exported.id,
            bytes: exported.bytes,
          }),
        }),
      });
      try {
        await Promise.race([
          sender.send(initReq),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('TIMEOUT')), 12_000)),
        ]);
      } catch (err) {
        const msg = (err as { errorMessage?: string })?.errorMessage || String(err);
        if (!msg.includes('DC_ID_INVALID')) {
          await sender.disconnect().catch(() => {});
          throw err;
        }
      }
    } else {
      // Register MTProto layer + hydrate initial server salt cleanly before sending upload.GetFile
      const initLayerReq = new Api.InvokeWithLayer({
        layer: LAYER,
        query: new Api.InitConnection({
          apiId,
          deviceModel: 'LANOFLIX Server',
          systemVersion: 'Linux',
          appVersion: '2.0.0',
          langCode: 'pt-br',
          langPack: '',
          systemLangCode: 'pt-br',
          query: new Api.help.GetConfig(),
        }),
      });
      try {
        await Promise.race([
          sender.send(initLayerReq),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('TIMEOUT')), 12_000)),
        ]);
      } catch (err) {
        const msg = (err as { errorMessage?: string })?.errorMessage || String(err);
        if (isFatalSessionError(msg)) {
          await sender.disconnect().catch(() => {});
          throw err;
        }
      }
    }

    sender.dcId = dcId;
    sender.userDisconnected = false;
    return sender;
  }

  private async ensureDcAuthKey(dcId: number): Promise<AuthKey> {
    await this.ensureClientConnected();
    if (!this.client) throw new Error('Telegram não conectado.');
    if (dcId === this.client.session.dcId && this.client.session.authKey?.getKey()) {
      return this.client.session.authKey;
    }

    // Check in-flight bootstrap lock FIRST so concurrent chunks never grab an un-imported foreign DC authKey
    const existingLock = this.dcAuthKeyLocks.get(dcId);
    if (existingLock) return existingLock;

    const cached = this.dcAuthKeys.get(dcId);
    if (cached?.getKey()) return cached;

    const promise = (async () => {
      const bootstrapSender = await this.createConnectedDcSender(dcId, 0, undefined);
      const authKey = bootstrapSender.authKey;
      // Publish authKey ONLY after ExportAuthorization + ImportAuthorization has succeeded
      this.dcAuthKeys.set(dcId, authKey);

      const pool = this.getOrCreateDcPool(dcId);
      if (!pool.workers[0].sender) {
        pool.workers[0].sender = bootstrapSender;
        pool.workers[0].lastUsedAt = Date.now();
      } else {
        await bootstrapSender.disconnect().catch(() => {});
      }
      return authKey;
    })().finally(() => {
      this.dcAuthKeyLocks.delete(dcId);
    });

    this.dcAuthKeyLocks.set(dcId, promise);
    return promise;
  }

  private getOrCreateDcPool(dcId: number): DcPoolState {
    let pool = this.dcPools.get(dcId);
    if (!pool) {
      pool = {
        workers: Array.from({ length: TeleDriveService.MAX_WORKERS_PER_DC }, (_, idx) => ({
          slotIndex: idx,
          sender: null,
          connecting: null,
          inFlight: 0,
          lastUsedAt: 0,
        })),
      };
      this.dcPools.set(dcId, pool);
      this.startPoolMaintenance();
    }
    return pool;
  }

  /**
   * Scales cleanly across up to 4 pipelined MTProto sockets per DC:
   * - Light probe traffic reuses a single hot worker.
   * - Sustained movie streaming balances across healthy workers and lazily opens
   *   additional sockets (up to MAX_WORKERS_PER_DC) once active workers have 2+ in-flight chunks.
   */
  private chooseWorkerSlot(dcId: number, preferSlot?: number): number {
    const pool = this.getOrCreateDcPool(dcId);
    if (preferSlot !== undefined) {
      return preferSlot % pool.workers.length;
    }

    let bestHealthyIdx = -1;
    let bestHealthyLoad = Number.POSITIVE_INFINITY;
    let firstIdleSlotIdx = -1;

    for (let i = 0; i < pool.workers.length; i++) {
      const w = pool.workers[i];
      if (this.isSenderHealthy(w.sender)) {
        if (w.inFlight < bestHealthyLoad) {
          bestHealthyLoad = w.inFlight;
          bestHealthyIdx = i;
        }
      } else if (firstIdleSlotIdx === -1 && !w.connecting) {
        firstIdleSlotIdx = i;
      }
    }

    if (bestHealthyIdx >= 0 && bestHealthyLoad < 2) {
      return bestHealthyIdx;
    }
    if (firstIdleSlotIdx >= 0) {
      return firstIdleSlotIdx;
    }
    if (bestHealthyIdx >= 0) {
      return bestHealthyIdx;
    }

    // All slots are currently connecting; pick the least busy one
    let minIdx = 0;
    for (let i = 1; i < pool.workers.length; i++) {
      if (pool.workers[i].inFlight < pool.workers[minIdx].inFlight) {
        minIdx = i;
      }
    }
    return minIdx;
  }

  private async getPoolWorkerSender(
    dcId: number,
    slotIndex: number,
    forceReconnect = false
  ): Promise<MTProtoSender> {
    if (!this.client) throw new Error('Telegram não conectado.');

    const authKey = await this.ensureDcAuthKey(dcId);
    const pool = this.getOrCreateDcPool(dcId);
    const slot = pool.workers[slotIndex % pool.workers.length];

    if (!forceReconnect && this.isSenderHealthy(slot.sender)) {
      slot.lastUsedAt = Date.now();
      return slot.sender!;
    }

    if (slot.connecting && !forceReconnect) {
      const s = await slot.connecting;
      slot.lastUsedAt = Date.now();
      return s;
    }

    const prevSender = slot.sender;
    slot.sender = null;

    const connectPromise = (async () => {
      if (prevSender) {
        await prevSender.disconnect().catch(() => {});
      }
      const fresh = await this.createConnectedDcSender(dcId, slot.slotIndex, authKey);
      slot.sender = fresh;
      slot.lastUsedAt = Date.now();
      return fresh;
    })().finally(() => {
      if (slot.connecting === connectPromise) {
        slot.connecting = null;
      }
    });

    slot.connecting = connectPromise;
    return connectPromise;
  }

  private async invokeChunkRequest(
    sender: MTProtoSender,
    request: Api.upload.GetFile,
    timeoutMs: number,
    signal: AbortSignal
  ): Promise<unknown> {
    if (!this.client) throw new Error('Telegram não conectado.');
    if (!this.isSenderHealthy(sender)) {
      throw new Error('CONNECTION_CLOSED');
    }
    if (signal.aborted) {
      throw new Error('ABORTED');
    }

    const state = new RequestState(request);
    const cleanupState = () => {
      const sAny = sender as unknown as {
        _pendingState?: { delete?: (msgId: unknown) => void };
        _sendQueue?: { _queue?: unknown[]; _pendingStates?: unknown[] };
      };
      if (state.msgId !== undefined) {
        sAny._pendingState?.delete?.(state.msgId);
      }
      if (Array.isArray(sAny._sendQueue?._queue)) {
        sAny._sendQueue._queue = sAny._sendQueue._queue.filter((s) => s !== state);
      }
      if (Array.isArray(sAny._sendQueue?._pendingStates)) {
        sAny._sendQueue._pendingStates = sAny._sendQueue._pendingStates.filter((s) => s !== state);
      }
      state.finished.resolve();
    };

    sender.addStateToQueue(state);
    // Silence unhandled rejection if timer/abort resolves the race before a late RPC failure
    state.promise?.catch(() => {});

    return await new Promise<unknown>((resolve, reject) => {
      let settled = false;
      const finish = (err: unknown, val?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        if (err) {
          cleanupState();
          reject(err);
        } else {
          state.finished.resolve();
          resolve(val);
        }
      };

      const onAbort = () => finish(new Error('ABORTED'));
      signal.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        finish(new Error('TIMEOUT'));
      }, timeoutMs);

      state.promise?.then(
        (res) => finish(null, res),
        (err) => finish(err instanceof Error ? err : new Error(String(err)))
      );
    });
  }

  private isEdgeChunk(part: StoredSegment, chunkOffset: number): boolean {
    const EDGE_WINDOW = 2 * 1024 * 1024; // Pin first 2 MB and last 2 MB (MP4 moov / MKV EBML + Cues)
    return chunkOffset < EDGE_WINDOW || chunkOffset + CHUNK_SIZE_BYTES >= Math.max(0, part.size - EDGE_WINDOW);
  }

  private storeChunkInCache(cacheKey: string, part: StoredSegment, chunkOffset: number, buf: Buffer): void {
    if (this.isEdgeChunk(part, chunkOffset)) {
      if (this.edgeChunkCache.size >= TeleDriveService.MAX_EDGE_CHUNKS) {
        const oldest = this.edgeChunkCache.keys().next().value;
        if (oldest) this.edgeChunkCache.delete(oldest);
      }
      this.edgeChunkCache.set(cacheKey, buf);
      return;
    }
    if (this.chunkCache.size >= TeleDriveService.MAX_CACHED_CHUNKS) {
      const oldestKey = this.chunkCache.keys().next().value;
      if (oldestKey) this.chunkCache.delete(oldestKey);
    }
    this.chunkCache.set(cacheKey, buf);
  }

  private getChunkFromCache(cacheKey: string): Buffer | undefined {
    const edge = this.edgeChunkCache.get(cacheKey);
    if (edge) {
      this.edgeChunkCache.delete(cacheKey);
      this.edgeChunkCache.set(cacheKey, edge);
      return edge;
    }
    const cached = this.chunkCache.get(cacheKey);
    if (cached) {
      this.chunkCache.delete(cacheKey);
      this.chunkCache.set(cacheKey, cached);
      return cached;
    }
    return undefined;
  }

  private fetchAlignedChunk(
    mediaId: string,
    part: StoredSegment,
    chunkOffset: number,
    chunkSize: number,
    signal?: AbortSignal
  ): Promise<Buffer> {
    if (!this.client) return Promise.reject(new Error('Telegram não conectado.'));
    if (signal?.aborted) return Promise.reject(new Error('ABORTED'));

    const cacheKey = `${mediaId}:${part.seg}:${chunkOffset}`;
    const cached = this.getChunkFromCache(cacheKey);
    if (cached) {
      return Promise.resolve(cached);
    }

    let entry = this.inFlightChunks.get(cacheKey);
    if (!entry) {
      const controller = new AbortController();
      const promise = this.downloadChunkWithRetries(
        cacheKey,
        part,
        chunkOffset,
        chunkSize,
        controller.signal
      ).finally(() => {
        if (this.inFlightChunks.get(cacheKey)?.promise === promise) {
          this.inFlightChunks.delete(cacheKey);
        }
      });
      promise.catch(() => {});
      entry = { promise, waiters: 0, controller };
      this.inFlightChunks.set(cacheKey, entry);
    }

    entry.waiters += 1;
    let released = false;
    const release = (wasAborted: boolean) => {
      if (released) return;
      released = true;
      entry!.waiters = Math.max(0, entry!.waiters - 1);
      if (wasAborted && entry!.waiters === 0) {
        entry!.controller.abort();
      }
    };

    return new Promise<Buffer>((resolve, reject) => {
      const onAbort = () => {
        release(true);
        reject(new Error('ABORTED'));
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      entry!.promise.then(
        (buf) => {
          signal?.removeEventListener('abort', onAbort);
          release(false);
          resolve(buf);
        },
        (err) => {
          signal?.removeEventListener('abort', onAbort);
          release(false);
          reject(err);
        }
      );
    });
  }

  private async sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private async downloadChunkWithRetries(
    cacheKey: string,
    part: StoredSegment,
    chunkOffset: number,
    chunkSize: number,
    signal: AbortSignal
  ): Promise<Buffer> {
    if (!this.client) throw new Error('Telegram não conectado.');

    let { location, dcId } = this.getFileLocation(part);
    let lastError: unknown;
    let preferredSlot: number | undefined;

    for (let attempt = 0; attempt < 8; attempt++) {
      if (signal.aborted) {
        throw new Error('ABORTED');
      }

      const slotIndex = this.chooseWorkerSlot(dcId, preferredSlot);
      const pool = this.getOrCreateDcPool(dcId);
      const slot = pool.workers[slotIndex];
      const forceReconnect = attempt >= 2;

      let sender: MTProtoSender | null = null;
      slot.inFlight += 1;
      try {
        sender = await this.getPoolWorkerSender(dcId, slotIndex, forceReconnect);
        const result = await this.invokeChunkRequest(
          sender,
          new Api.upload.GetFile({
            location,
            offset: bigInt(chunkOffset),
            limit: chunkSize,
            cdnSupported: false,
          }),
          14_000,
          signal
        );

        if (result instanceof Api.upload.File) {
          const buf = Buffer.isBuffer(result.bytes) ? result.bytes : Buffer.from(result.bytes);
          this.storeChunkInCache(cacheKey, part, chunkOffset, buf);
          slot.lastUsedAt = Date.now();
          return buf;
        }
        throw new Error('Resposta inesperada de upload.GetFile.');
      } catch (err: unknown) {
        lastError = err;
        if (signal.aborted || (err instanceof Error && err.message === 'ABORTED')) {
          throw new Error('ABORTED');
        }
        if (err instanceof errors.FileMigrateError) {
          dcId = err.newDc;
          preferredSlot = undefined;
          continue;
        }
        if (err instanceof errors.MsgWaitError) {
          await this.sleepAbortable(250, signal);
          continue;
        }

        const errMsg =
          (err as { errorMessage?: string })?.errorMessage ||
          (err instanceof Error ? err.message : String(err));

        if (isFatalSessionError(errMsg)) {
          if (
            this.client &&
            dcId !== this.client.session.dcId &&
            !errMsg.toUpperCase().includes('AUTH_KEY_DUPLICATED')
          ) {
            await this.resetDcPool(dcId, true);
            preferredSlot = 0;
            continue;
          }
          throw err;
        }

        const floodMatch = /FLOOD_WAIT_(\d+)/i.exec(errMsg);
        if (floodMatch) {
          const waitSec = Math.min(18, Math.max(1, parseInt(floodMatch[1], 10) || 2));
          await this.sleepAbortable(waitSec * 1000, signal);
          continue;
        }

        if (/FILE_REFERENCE_EXPIRED|FILEREF_UPGRADE_NEEDED/i.test(errMsg)) {
          await this.refreshPartMedia(part).catch(() => {});
          ({ location, dcId } = this.getFileLocation(part));
          continue;
        }

        // Any transport / timeout / bad-msg / 404 blip -> evict dead socket and fail over immediately
        if (
          /TIMEOUT|TIMED OUT|CONNECTION|NOT CONNECTED|CLOSED|ECONNRESET|EPIPE|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|RPC_CALL_FAIL|RPC_MCGET_FAIL|NETWORK|SOCKET|BROKEN PIPE|DC_ID_INVALID|BAD_MSG|BAD MESSAGE|INVALID BUFFER|404/i.test(
            errMsg
          )
        ) {
          if (sender) {
            this.evictWorker(dcId, slotIndex, sender);
          }
          if (/404|INVALID BUFFER/i.test(errMsg) && this.client && dcId !== this.client.session.dcId) {
            this.dcAuthKeys.delete(dcId);
          }
          // Fail over to the sibling worker on the next attempt
          preferredSlot = (slotIndex + 1) % TeleDriveService.MAX_WORKERS_PER_DC;
          await this.sleepAbortable(attempt < 2 ? 150 : Math.min(2000, 350 * attempt), signal);
          continue;
        }

        console.error('[teledrive-chunk]', errMsg);
        throw err;
      } finally {
        slot.inFlight = Math.max(0, slot.inFlight - 1);
      }
    }

    const finalMsg =
      lastError instanceof Error ? lastError.message : 'Falha ao baixar bloco do Telegram.';
    console.error('[teledrive-chunk] retries exhausted:', finalMsg);
    throw lastError instanceof Error ? lastError : new Error(finalMsg);
  }

  /**
   * Non-blocking background warm-ahead into the rolling chunk cache for direct range playback.
   */
  public warmAhead(mediaItem: StoredTelegramMedia, startByte: number, chunkCount = 5): void {
    if (!this.client || startByte < 0 || startByte >= mediaItem.totalSize) return;
    let remaining = Math.max(1, Math.min(6, chunkCount));

    for (const part of mediaItem.parts) {
      if (remaining <= 0) break;
      if (part.offsetEnd <= startByte) continue;
      const partLocalStart = Math.max(0, startByte - part.offsetStart);
      let offset = Math.floor(partLocalStart / CHUNK_SIZE_BYTES) * CHUNK_SIZE_BYTES;
      while (remaining > 0 && offset < part.size) {
        const cacheKey = `${mediaItem.id}:${part.seg}:${offset}`;
        if (!this.getChunkFromCache(cacheKey) && !this.inFlightChunks.has(cacheKey)) {
          void this.fetchAlignedChunk(mediaItem.id, part, offset, CHUNK_SIZE_BYTES).catch(() => {});
        }
        offset += CHUNK_SIZE_BYTES;
        remaining -= 1;
      }
    }
  }

  /**
   * Streams an exact byte range [start, end] (inclusive) seamlessly across
   * single-part or multi-part (.part001 / .part002 / .part003) Telegram files.
   * Uses adaptive slow-start prefetching (1 -> 2 -> 4 -> 6 -> 8 chunks) so probes and
   * header seeks stay lightweight while sustained playback ramps smoothly to 4 MB pipelined lookahead.
   */
  public async *streamByteRange(
    mediaItem: StoredTelegramMedia,
    start: number,
    end: number,
    signal?: AbortSignal
  ): AsyncGenerator<Buffer> {
    await this.ensureClientConnected();
    if (!this.client) throw new Error('Telegram não conectado.');

    const clampedStart = Math.max(0, start);
    const clampedEnd = Math.min(mediaItem.totalSize - 1, end);
    if (clampedStart > clampedEnd) return;

    const totalRangeBytes = clampedEnd - clampedStart + 1;
    const isSmallProbeRange = totalRangeBytes <= 1_500_000;
    const maxLookahead = isSmallProbeRange ? 2 : 8;
    let chunksDelivered = 0;

    for (const part of mediaItem.parts) {
      if (signal?.aborted) return;
      if (part.offsetEnd <= clampedStart) continue;
      if (part.offsetStart > clampedEnd) break;

      const partLocalStart = Math.max(0, clampedStart - part.offsetStart);
      const partLocalEnd = Math.min(part.size - 1, clampedEnd - part.offsetStart);

      const firstChunkOffset = Math.floor(partLocalStart / CHUNK_SIZE_BYTES) * CHUNK_SIZE_BYTES;
      const lastChunkOffset = Math.floor(partLocalEnd / CHUNK_SIZE_BYTES) * CHUNK_SIZE_BYTES;

      const queue: Array<{ chunkOffset: number; promise: Promise<Buffer> }> = [];
      let nextPrefetchOffset = firstChunkOffset;

      const getDynamicLookahead = () => {
        if (isSmallProbeRange) return maxLookahead;
        if (chunksDelivered === 0) return 2;
        if (chunksDelivered === 1) return 4;
        if (chunksDelivered < 4) return 6;
        return maxLookahead;
      };

      const pushPrefetch = () => {
        const target = getDynamicLookahead();
        while (
          queue.length < target &&
          nextPrefetchOffset <= lastChunkOffset &&
          !signal?.aborted
        ) {
          const offset = nextPrefetchOffset;
          nextPrefetchOffset += CHUNK_SIZE_BYTES;
          const p = this.fetchAlignedChunk(mediaItem.id, part, offset, CHUNK_SIZE_BYTES, signal);
          p.catch(() => {});
          queue.push({ chunkOffset: offset, promise: p });
        }
      };

      pushPrefetch();

      let cursor = partLocalStart;
      while (cursor <= partLocalEnd && queue.length > 0) {
        if (signal?.aborted) return;

        const current = queue.shift()!;
        const rawChunk = await current.promise;
        if (rawChunk.length === 0) break;

        chunksDelivered += 1;
        // Refill pipeline only after confirming consumer is actively reading
        pushPrefetch();

        const sliceStart = cursor - current.chunkOffset;
        const maxAvailableEnd = current.chunkOffset + rawChunk.length - 1;
        const sliceEndInclusive = Math.min(partLocalEnd, maxAvailableEnd);
        if (sliceEndInclusive < cursor) break;

        const slice = rawChunk.subarray(sliceStart, sliceEndInclusive - current.chunkOffset + 1);
        if (slice.length > 0) {
          yield slice;
          cursor = sliceEndInclusive + 1;
        } else {
          break;
        }

        if (rawChunk.length < CHUNK_SIZE_BYTES) break;
      }
    }
  }

  public async downloadAuxFile(aux: StoredAuxiliaryFile): Promise<Buffer> {
    await this.ensureClientConnected();
    if (!this.client) throw new Error('Telegram não conectado.');
    const result = await this.client.downloadMedia(aux.media, {});
    if (!result) return Buffer.alloc(0);
    return Buffer.isBuffer(result) ? result : Buffer.from(result);
  }

  /**
   * Probes duration & audio tracks (e.g. Dual 5.1 Português / Inglês) via ffprobe
   * using our authenticated localhost raw byte-range endpoint.
   */
  public async probeMedia(
    mediaId: string,
    internalBaseUrl: string,
    internalToken: string
  ): Promise<MediaProbeInfo> {
    const cached = this.getCachedProbe(mediaId);
    if (cached) return cached;

    const inFlight = this.inFlightProbes.get(mediaId);
    if (inFlight) return inFlight;

    const media = this.mediaMap.get(mediaId);
    if (!media) throw new Error('Arquivo não encontrado no catálogo.');

    if (!(await ensureFfmpegReady())) {
      return {
        duration: 0,
        videoCodec: 'unknown',
        width: 0,
        height: 0,
        audioTracks: [],
        canDirectPlay: media.fileName.toLowerCase().endsWith('.mp4'),
      };
    }

    const internalUrl = `${internalBaseUrl}/_internal/raw/${encodeURIComponent(mediaId)}`;

    const runProbe = async (): Promise<MediaProbeInfo> => {
      const rawJson = await new Promise<string>((resolve, reject) => {
        const proc = spawn(
          getFfprobeBin(),
          [
            '-v',
            'error',
            '-probesize',
            '3000000',
            '-analyzeduration',
            '3000000',
            '-headers',
            `X-Internal-Token: ${internalToken}\r\n`,
            '-show_format',
            '-show_streams',
            '-print_format',
            'json',
            internalUrl,
          ],
          { shell: false }
        );

        let stdout = '';
        let stderr = '';
        const timeout = setTimeout(() => {
          proc.kill('SIGKILL');
          reject(new Error('Tempo esgotado ao analisar faixas de áudio do vídeo.'));
        }, 25000);

        proc.stdout.on('data', (d: Buffer) => {
          stdout += d.toString('utf-8');
        });
        proc.stderr.on('data', (d: Buffer) => {
          stderr += d.toString('utf-8');
        });
        proc.on('error', (err) => {
          clearTimeout(timeout);
          reject(err);
        });
        proc.on('close', (code) => {
          clearTimeout(timeout);
          if (code !== 0 && !stdout) {
            reject(new Error(stderr.trim() || `ffprobe encerrou com código ${code}`));
          } else {
            resolve(stdout);
          }
        });
      });

      const parsed = JSON.parse(rawJson) as {
        format?: { duration?: string; bit_rate?: string };
        streams?: Array<{
          index: number;
          codec_type?: string;
          codec_name?: string;
          pix_fmt?: string;
          profile?: string;
          level?: number;
          bit_rate?: string;
          width?: number;
          height?: number;
          channels?: number;
          tags?: Record<string, string>;
        }>;
      };

      const duration = Number(parsed.format?.duration ?? 0) || 0;
      const streams = parsed.streams ?? [];
      const videoStream =
        streams.find(
          (s) =>
            s.codec_type === 'video' &&
            !['mjpeg', 'png', 'bmp', 'gif', 'webp'].includes((s.codec_name || '').toLowerCase())
        ) ?? streams.find((s) => s.codec_type === 'video');
      const audioStreams = streams.filter((s) => s.codec_type === 'audio');

      const langNames: Record<string, string> = {
        por: 'Português',
        pt: 'Português',
        'pt-br': 'Português (BR)',
        eng: 'Inglês',
        en: 'Inglês',
        spa: 'Espanhol',
        es: 'Espanhol',
        jpn: 'Japonês',
        fre: 'Francês',
        fra: 'Francês',
        und: 'Original',
      };

      const audioTracks: AudioTrackInfo[] = audioStreams.map((s, idx) => {
        const rawLang = (s.tags?.language || 'und').toLowerCase();
        const langDisplay = langNames[rawLang] || rawLang.toUpperCase();
        const titleTag = s.tags?.title || '';
        const codec = (s.codec_name || 'audio').toUpperCase();
        const channels = s.channels || 2;
        const chLabel = channels >= 6 ? '5.1' : channels === 2 ? '2.0' : `${channels}ch`;
        const label = titleTag
          ? `${langDisplay} — ${titleTag} (${codec} ${chLabel})`
          : `Faixa ${idx + 1}: ${langDisplay} (${codec} ${chLabel})`;

        return {
          index: idx,
          streamIndex: s.index,
          codec,
          language: rawLang,
          title: titleTag,
          channels,
          label,
        };
      });

      const ext = media.fileName.toLowerCase();
      const firstAudioCodec = (audioStreams[0]?.codec_name || '').toLowerCase();
      const firstAudioChannels = audioStreams[0]?.channels ?? 2;
      const vCodec = (videoStream?.codec_name || '').toLowerCase();
      const vPixFmt = (videoStream?.pix_fmt || '').toLowerCase();
      const vProfile = (videoStream?.profile || '').toLowerCase();
      const vLevel = typeof videoStream?.level === 'number' ? videoStream.level : undefined;
      const vWidth = videoStream?.width || 0;
      const bitrate =
        Number(videoStream?.bit_rate ?? 0) ||
        Number(parsed.format?.bit_rate ?? 0) ||
        (duration > 0 ? Math.round((media.totalSize * 8) / duration) : 0);
      const isIncompatiblePixFmt = /10le|10be|12le|12be|p10|yuv422|yuv444/i.test(vPixFmt);
      const isIncompatibleProfile = /high 10|high 4:2:2|high 4:4:4/i.test(vProfile);
      const isHighH264Level = vCodec === 'h264' && typeof vLevel === 'number' && vLevel > 42;
      const isExcessiveBitrate = bitrate > 18_000_000;
      const is4kOrAbove = vWidth > 2560;
      const needsVideoTranscode =
        (Boolean(vCodec) && vCodec !== 'h264' && vCodec !== 'unknown') ||
        isIncompatiblePixFmt ||
        isIncompatibleProfile ||
        isHighH264Level ||
        isExcessiveBitrate ||
        is4kOrAbove;

      const canDirectPlay =
        !needsVideoTranscode &&
        firstAudioChannels <= 2 &&
        audioStreams.length <= 1 &&
        ((ext.endsWith('.mp4') && vCodec === 'h264') ||
          (ext.endsWith('.m4v') && vCodec === 'h264') ||
          (ext.endsWith('.webm') && ['vp8', 'vp9'].includes(vCodec))) &&
        ['aac', 'mp3', 'opus', 'vorbis'].includes(firstAudioCodec);

      const result: MediaProbeInfo = {
        duration,
        bitrate: bitrate || undefined,
        videoCodec: videoStream?.codec_name || 'unknown',
        videoPixFmt: vPixFmt || undefined,
        videoProfile: videoStream?.profile || undefined,
        videoLevel: vLevel,
        needsVideoTranscode,
        width: vWidth,
        height: videoStream?.height || 0,
        audioTracks,
        canDirectPlay,
      };

      this.probeCache.set(this.getProbeCacheKey(mediaId), result);
      this.saveProbeCacheToDisk();
      return result;
    };

    const probePromise = runProbe().finally(() => {
      this.inFlightProbes.delete(mediaId);
    });
    this.inFlightProbes.set(mediaId, probePromise);
    return probePromise;
  }
}

export function srtToVtt(srtContent: string): string {
  const cleaned = srtContent
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  return `WEBVTT\n\n${cleaned}`;
}
