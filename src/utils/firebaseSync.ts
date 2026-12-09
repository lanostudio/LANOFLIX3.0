import { getApps, initializeApp } from '@firebase/app';
import { getAuth } from '@firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from '@firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import type { MediaSource, WatchProgressEntry } from '../types/media.ts';

const app = getApps().length > 0 ? getApps()[0] : initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: Array<{ providerId?: string | null; email?: string | null }>;
  };
}

function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testFirestoreConnection(): Promise<void> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

export interface OwnerCloudConfig {
  driveFolderId?: string;
  driveFolderName?: string;
  tgChannelId?: string;
  tgChannelTitle?: string;
  tgSession?: string;
  myList?: string[];
}

function sanitizeId(raw: string, maxLen: number): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, maxLen) || 'item';
}

let cachedUserDocExists = false;
let lastSavedConfigSnapshot = '';

export async function loadOwnerCloudConfig(): Promise<OwnerCloudConfig | null> {
  const user = auth.currentUser;
  if (!user?.uid || !user.emailVerified) return null;
  const path = `users/${user.uid}`;

  try {
    const snap = await getDoc(doc(db, 'users', user.uid));
    if (!snap.exists()) {
      cachedUserDocExists = false;
      return null;
    }
    cachedUserDocExists = true;
    const data = snap.data() as Record<string, unknown>;
    const config: OwnerCloudConfig = {
      driveFolderId: typeof data.driveFolderId === 'string' ? data.driveFolderId : undefined,
      driveFolderName: typeof data.driveFolderName === 'string' ? data.driveFolderName : undefined,
      tgChannelId: typeof data.tgChannelId === 'string' ? data.tgChannelId : undefined,
      tgChannelTitle: typeof data.tgChannelTitle === 'string' ? data.tgChannelTitle : undefined,
      tgSession: typeof data.tgSession === 'string' ? data.tgSession : undefined,
      myList: Array.isArray(data.myList)
        ? data.myList.filter((x): x is string => typeof x === 'string').slice(0, 100)
        : undefined,
    };
    lastSavedConfigSnapshot = JSON.stringify(config);
    return config;
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function saveOwnerCloudConfig(patch: Partial<OwnerCloudConfig>): Promise<void> {
  const user = auth.currentUser;
  if (!user?.uid || !user.emailVerified) return;

  const docRef = doc(db, 'users', user.uid);
  const path = `users/${user.uid}`;

  const clean: Record<string, unknown> = {};
  if (typeof patch.driveFolderId === 'string') {
    clean.driveFolderId = patch.driveFolderId.slice(0, 128);
  }
  if (typeof patch.driveFolderName === 'string') {
    clean.driveFolderName = patch.driveFolderName.slice(0, 128);
  }
  if (typeof patch.tgChannelId === 'string') {
    clean.tgChannelId = patch.tgChannelId.slice(0, 64);
  }
  if (typeof patch.tgChannelTitle === 'string') {
    clean.tgChannelTitle = patch.tgChannelTitle.slice(0, 128);
  }
  if (typeof patch.tgSession === 'string' && patch.tgSession.length <= 1024) {
    clean.tgSession = patch.tgSession;
  }
  if (Array.isArray(patch.myList)) {
    clean.myList = patch.myList
      .filter((x): x is string => typeof x === 'string' && x.length > 0)
      .slice(0, 100)
      .map((x) => x.slice(0, 80));
  }

  if (Object.keys(clean).length === 0) return;

  // Skip no-op writes if already synced cleanly
  let currentParsed: Record<string, unknown> = {};
  try {
    currentParsed = lastSavedConfigSnapshot ? (JSON.parse(lastSavedConfigSnapshot) as Record<string, unknown>) : {};
  } catch {
    currentParsed = {};
  }
  const mergedPreview = { ...currentParsed, ...clean };
  const mergedStr = JSON.stringify(mergedPreview);
  if (cachedUserDocExists && mergedStr === lastSavedConfigSnapshot) return;

  try {
    if (!cachedUserDocExists) {
      const existingSnap = await getDoc(docRef);
      cachedUserDocExists = existingSnap.exists();
    }

    if (!cachedUserDocExists) {
      await setDoc(docRef, {
        ownerId: user.uid,
        ...clean,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      cachedUserDocExists = true;
    } else {
      await updateDoc(docRef, {
        ...clean,
        updatedAt: serverTimestamp(),
      });
    }
    lastSavedConfigSnapshot = mergedStr;
  } catch (error) {
    handleFirestoreError(error, cachedUserDocExists ? OperationType.UPDATE : OperationType.CREATE, path);
  }
}

export async function loadCloudWatchProgress(): Promise<Record<string, WatchProgressEntry>> {
  const user = auth.currentUser;
  if (!user?.uid || !user.emailVerified || !cachedUserDocExists) return {};
  const path = `users/${user.uid}/progress`;

  try {
    const q = query(
      collection(db, path),
      where('ownerId', '==', user.uid),
      limit(25)
    );
    const snap = await getDocs(q);
    const out: Record<string, WatchProgressEntry> = {};
    snap.forEach((docSnap) => {
      const d = docSnap.data() as Record<string, unknown>;
      const mediaId = typeof d.mediaId === 'string' ? d.mediaId : docSnap.id;
      const catalogId = typeof d.catalogId === 'string' ? d.catalogId : mediaId;
      const source = (typeof d.source === 'string' ? d.source : 'telegram') as MediaSource;
      const title = typeof d.title === 'string' ? d.title : 'Título';
      const currentTime = typeof d.currentTime === 'number' ? d.currentTime : 0;
      const duration = typeof d.duration === 'number' ? d.duration : 0;
      const updatedTs = (d.updatedAt as { toMillis?: () => number } | undefined)?.toMillis?.() ?? Date.now();
      out[mediaId] = {
        mediaId,
        catalogId,
        source,
        title,
        episodeLabel: typeof d.episodeLabel === 'string' ? d.episodeLabel : undefined,
        currentTime,
        duration,
        updatedAt: updatedTs,
      };
    });
    return out;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function saveCloudWatchProgress(entry: WatchProgressEntry): Promise<void> {
  const user = auth.currentUser;
  if (!user?.uid || !user.emailVerified) return;

  if (!cachedUserDocExists) {
    await saveOwnerCloudConfig({});
    if (!cachedUserDocExists) {
      // Ensure parent user doc exists before writing progress subcollection
      try {
        await setDoc(doc(db, 'users', user.uid), {
          ownerId: user.uid,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        cachedUserDocExists = true;
      } catch (error) {
        handleFirestoreError(error, OperationType.CREATE, `users/${user.uid}`);
      }
    }
  }

  const safeMediaId = sanitizeId(entry.mediaId, 80);
  const safeCatalogId = sanitizeId(entry.catalogId, 80);
  const docPath = `users/${user.uid}/progress/${safeMediaId}`;
  const docRef = doc(db, 'users', user.uid, 'progress', safeMediaId);

  if (entry.duration > 30 && entry.currentTime / entry.duration >= 0.95) {
    try {
      await deleteDoc(docRef);
    } catch {
      // ignore if already absent
    }
    return;
  }

  if (entry.currentTime < 5) return;

  const payload: Record<string, unknown> = {
    ownerId: user.uid,
    mediaId: safeMediaId,
    catalogId: safeCatalogId,
    source:
      entry.source && ['telegram', 'gdrive', 'pchd', 'local'].includes(entry.source)
        ? entry.source
        : 'telegram',
    title: (entry.title || 'Vídeo').slice(0, 160),
    currentTime: Math.max(0, Math.min(86400, Math.round(entry.currentTime))),
    duration: Math.max(0, Math.min(86400, Math.round(entry.duration))),
    updatedAt: serverTimestamp(),
  };
  if (entry.episodeLabel) {
    payload.episodeLabel = entry.episodeLabel.slice(0, 120);
  }

  try {
    await setDoc(docRef, payload);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, docPath);
  }
}
