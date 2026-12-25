import {
  getFirestore,
  doc,
  getDoc,
  setDoc,
  serverTimestamp,
  type Firestore,
} from "firebase/firestore";

import { getFirebaseApp } from "@/common/firebase/app";
import {
  signIn as firebaseSignIn,
  signUp as firebaseSignUp,
  signInWithGoogle as firebaseSignInWithGoogle,
  signOutUser as firebaseSignOutUser,
  waitForAuthReady,
  type CloudUser,
} from "@/common/firebase/auth";

import type { Key } from "../key";
import type { UserData } from "../format";
import { normalizeUserData } from "./merge";

const PUSH_DEBOUNCE_MS = 3000;

// Cloud sync must never hold back the local data. If Firebase is slow or
// unreachable (blocked network, VPN, some Android browsers), local reads go on
// without it and the cloud copy is applied when it arrives. The page only
// waits 5 seconds for all of its data, so this has to stay well under that.
const PULL_WAIT_MS = 2500;
const USER_WAIT_MS = 4000;

const waitAtMost = (promise: Promise<unknown>, ms: number): Promise<void> =>
  Promise.race([
    promise.then(() => {}),
    new Promise<void>((resolve) => setTimeout(resolve, ms)),
  ]);

// A push that could not reach the cloud is tried again after this long.
const RETRY_MS = 60000;

// A read that never settles must not block later ones.
const READ_TIMEOUT_MS = 30000;

type CategoryFilters = Record<number, boolean>;

// Keys sent by a page or the popup arrive as plain objects, without the Key
// class. Its toString() would give every game the same "[object Object]".
const keyName = (key: Key) => `game_${key.gameId}::user_${key.userId}`;

type RemovedIds = { locations: number[]; categories: number[] };

// Per account and game, kept next to the local data so it survives a reload:
// - nothing: this device has not seen the cloud copy yet. It must be merged in
//   before anything may be uploaded over it.
// - "seen": the cloud copy is included in the local data.
// - "dirty": same, plus local changes (deletions too) still to be uploaded, so
//   the local data wins.
// Neither counts when the local data is empty, unless the user removed
// something: another device may have saved more since, or the browser may have
// dropped the database and kept this.
type SyncState = "seen" | "dirty";

const LAST_USER_KEY = "fmg:cloud:uid";
const memory = new Map<string, string>();
const store = {
  get(name: string): string | null {
    try {
      return localStorage.getItem(name);
    } catch {
      return memory.get(name) ?? null;
    }
  },
  set(name: string, value: string) {
    try {
      localStorage.setItem(name, value);
    } catch {
      memory.set(name, value);
    }
  },
  removeAll(prefix: string) {
    for (const name of memory.keys()) {
      if (name.startsWith(prefix)) memory.delete(name);
    }
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const name = localStorage.key(i);
        if (name?.startsWith(prefix)) localStorage.removeItem(name);
      }
    } catch {
      // Only kept in memory.
    }
  },
  remove(name: string) {
    memory.delete(name);
    try {
      localStorage.removeItem(name);
    } catch {
      // Only kept in memory.
    }
  },
};

const withoutRemoved = (data: UserData, removed: RemovedIds): UserData => {
  const locations = { ...data.locations };
  for (const id of removed.locations) delete locations[id];
  return {
    ...data,
    locations,
    trackedCategoryIds: data.trackedCategoryIds.filter(
      (id) => !removed.categories.includes(id)
    ),
  };
};

// Syncs one Dexie-shaped UserData blob per (Firebase user, game) to
// Firestore at users/{uid}/games/{gameId}. Dexie stays the source of truth
// for local reads/writes; this only mirrors it to/from the cloud so it
// survives the local browser storage being cleared or wiped.
//
// Category filters (which categories are shown/hidden) live in their own
// Dexie store, separate from UserData, so they're threaded through here as
// their own pair of callbacks rather than folded into UserData — UserData
// is also the on-disk export/import file format and the v1/v2 legacy
// migration shape, and neither of those know about category filters.
export class CloudSync {
  private user: CloudUser | null = null;
  private readonly ready: Promise<void>;
  private readonly pushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // Pulls in progress, one per key. Resolves to false if the cloud was not
  // reached or the answer is no longer wanted.
  private readonly pulls = new Map<string, Promise<boolean>>();
  // Pulls that a page stopped waiting for, and pulls that added local data.
  private readonly latePulls = new Map<string, Promise<boolean>>();
  private readonly added = new Set<string>();
  // Local changes per key, to notice one that lands during an upload.
  private readonly edits = new Map<string, number>();
  private readonly replacing = new Set<string>();

  public constructor(
    private readonly getLocalData: (key: Key) => Promise<UserData>,
    private readonly getLocalCategoryFilters: (key: Key) => Promise<CategoryFilters>,
    // Adds the missing cloud data locally; resolves to whether it added any.
    private readonly mergeCloudData: (
      key: Key,
      cloud: UserData,
      filters: CategoryFilters
    ) => Promise<boolean>
  ) {
    this.ready = waitForAuthReady()
      .then((user) => {
        if (!this.user && user) this.setUser(user);
      })
      .catch((err) => {
        logger.error("Cloud sign-in setup failed, continuing without cloud.", err);
      });
  }

  private setUser(user: CloudUser | null, signedIn = false) {
    // Coming back to an account: other devices may have used it meanwhile, so
    // what was seen of it before no longer counts.
    if (signedIn && user && user.uid !== this.user?.uid) {
      store.removeAll(`fmg:cloud:${user.uid}:`);
    }
    this.user = user;
    if (user) store.set(LAST_USER_KEY, user.uid);
    // Answers still on their way belong to the previous account.
    this.pulls.clear();
    this.latePulls.clear();
  }

  private stateName(key: Key, uid: string) {
    return `fmg:cloud:${uid}:${keyName(key)}`;
  }

  private getState(key: Key, uid = this.user?.uid ?? store.get(LAST_USER_KEY)) {
    return uid ? (store.get(this.stateName(key, uid)) as SyncState | null) : null;
  }

  private setState(
    key: Key,
    state: SyncState,
    uid = this.user?.uid ?? store.get(LAST_USER_KEY)
  ) {
    if (!uid) return;
    store.set(this.stateName(key, uid), state);
    store.remove(this.removedName(key));
    if (state === "seen") store.remove(this.emptiedName(key));
  }

  // The state that applies given what is on the device, see SyncState.
  private checkState(key: Key, empty: boolean, uid?: string) {
    const state = this.getState(key, uid);
    if (!state || !empty) return state;
    if (state === "dirty" && store.get(this.emptiedName(key))) return state;

    const owner = uid ?? this.user?.uid ?? store.get(LAST_USER_KEY);
    if (owner) store.remove(this.stateName(key, owner));
    return null;
  }

  private emptiedName(key: Key) {
    return `fmg:cloud:emptied:${keyName(key)}`;
  }

  // The user removed something, so empty local data can be what they want.
  public noteRemoval(key: Key) {
    store.set(this.emptiedName(key), "1");
  }

  private removedName(key: Key) {
    return `fmg:cloud:removed:${keyName(key)}`;
  }

  private getRemoved(key: Key): RemovedIds {
    try {
      const value = JSON.parse(store.get(this.removedName(key)) ?? "null");
      if (value) return value;
    } catch {
      // Unreadable: treat as nothing removed.
    }
    return { locations: [], categories: [] };
  }

  // While the cloud copy hasn't been merged in yet, remember what the user
  // unmarks, or the merge would bring it back.
  public noteChange(
    key: Key,
    type: keyof RemovedIds,
    ids: number[],
    present: boolean
  ) {
    if (!present) this.noteRemoval(key);
    if (this.getState(key)) return;
    const removed = this.getRemoved(key);
    const changed = new Set(ids);
    removed[type] = removed[type].filter((id) => !changed.has(id));
    if (!present) removed[type].push(...ids);
    store.set(this.removedName(key), JSON.stringify(removed));
  }

  public isConfigured(): boolean {
    return !!getFirebaseApp();
  }

  public async getUser(): Promise<CloudUser | null> {
    await waitAtMost(this.ready, USER_WAIT_MS);
    return this.user;
  }

  public async signUp(email: string, password: string): Promise<CloudUser> {
    const user = await firebaseSignUp(email, password);
    this.setUser(user, true);
    return user;
  }

  public async signIn(email: string, password: string): Promise<CloudUser> {
    const user = await firebaseSignIn(email, password);
    this.setUser(user, true);
    return user;
  }

  public async signInWithGoogle(accessToken: string): Promise<CloudUser> {
    const user = await firebaseSignInWithGoogle(accessToken);
    this.setUser(user, true);
    return user;
  }

  public async signOut(): Promise<CloudUser | null> {
    const user = await firebaseSignOutUser();
    this.setUser(user);
    return user;
  }

  private firestore(): Firestore | null {
    const app = getFirebaseApp();
    return app ? getFirestore(app) : null;
  }

  // key.userId is the local FMG profile id (positive = the real MapGenie
  // account id, stable across every device logged into that account;
  // negative = a local "Guest N" profile, only meaningful on this device).
  // Scoping the cloud doc by profile as well as game means switching
  // between local profiles never overwrites another profile's cloud data,
  // and a real MapGenie-linked profile naturally lines up across devices
  // without any extra bookkeeping.
  private docRef(key: Key) {
    const db = this.firestore();
    if (!db || !this.user) return null;
    return doc(
      db,
      "users",
      this.user.uid,
      "profiles",
      String(key.userId),
      "games",
      String(key.gameId)
    );
  }

  private isEmpty(data: UserData): boolean {
    return (
      Object.keys(data.locations).length === 0 &&
      data.trackedCategoryIds.length === 0 &&
      data.presets.length === 0 &&
      data.notes.length === 0
    );
  }

  // Hydrates local storage from the cloud copy of this key when there is
  // nothing on this device yet ("new device, pull down what I had"). Data that
  // is already here is returned right away and synced in the background.
  public async pullIfNeeded(key: Key): Promise<void> {
    if (!this.isConfigured()) return;

    const cacheKey = keyName(key);
    this.latePulls.delete(cacheKey);
    this.added.delete(cacheKey);

    const empty = this.isEmpty(await this.getLocalData(key));
    const state = this.checkState(key, empty);
    if (state === "dirty" || !empty) {
      // An earlier upload was cut short, or this copy was never synced.
      if (state !== "seen") this.schedulePush(key);
      return;
    }

    const pull = this.pullOnce(key);
    let done = false;
    void pull.then(() => {
      done = true;
    });
    await waitAtMost(pull, PULL_WAIT_MS);
    if (!done) this.latePulls.set(cacheKey, pull);
  }

  // Resolves to true once cloud data was added after pullIfNeeded() had already
  // given up waiting, so an open page knows it is showing less than there is.
  public async waitForLateData(key: Key): Promise<boolean> {
    const pull = this.latePulls.get(keyName(key));
    if (!pull) return false;
    return (await pull) && this.added.has(keyName(key));
  }

  private pullOnce(key: Key): Promise<boolean> {
    const cacheKey = keyName(key);
    if (this.replacing.has(cacheKey)) return Promise.resolve(false);

    const existing = this.pulls.get(cacheKey);
    if (existing) return existing;

    const pull: Promise<boolean> = this.pull(
      key,
      () => this.pulls.get(cacheKey) === pull
    ).catch((err) => {
      logger.error("Failed to pull cloud data.", err);
      return false;
    });
    this.pulls.set(cacheKey, pull);
    // Only shared while it runs. The saved state decides about the next one.
    void pull.then(() => {
      if (this.pulls.get(cacheKey) === pull) this.pulls.delete(cacheKey);
    });
    return pull;
  }

  private async pull(key: Key, isCurrent: () => boolean): Promise<boolean> {
    await this.ready;
    const uid = this.user?.uid;
    const ref = this.docRef(key);
    if (!uid || !ref) return false;

    const cacheKey = keyName(key);
    const edits = this.edits.get(cacheKey);
    const wasEmpty = this.isEmpty(await this.getLocalData(key));
    if (this.checkState(key, wasEmpty, uid)) return true;

    const snapshot = await Promise.race([
      getDoc(ref),
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error("Cloud read timed out")), READ_TIMEOUT_MS)
      ),
    ]);
    // An import, a clear or another account got in first: drop this answer.
    if (!isCurrent()) return false;

    if (snapshot.exists()) {
      const cloud = snapshot.data() as Partial<UserData> & {
        categoryFilters?: CategoryFilters;
      };
      const added = await this.mergeCloudData(
        key,
        withoutRemoved(normalizeUserData(cloud), this.getRemoved(key)),
        cloud.categoryFilters ?? {}
      );
      if (added) this.added.add(cacheKey);
      if (!isCurrent()) return false;
    }

    const unchanged = wasEmpty && this.edits.get(cacheKey) === edits;
    this.setState(key, unchanged ? "seen" : "dirty", uid);
    return true;
  }

  // Uploads right away instead of debouncing. Used after linking or signing
  // into an account, so whatever is on this device goes up without waiting for
  // the next edit. What the account already had is merged in first.
  public async pushNow(key: Key): Promise<void> {
    this.markEdited(key);
    await this.push(key);
  }

  // For writes that replace the whole local copy on purpose (import, clear).
  // The cloud copy is replaced too, even if this device never saw it.
  public async replace(keys: Key[], write: () => Promise<void>): Promise<void> {
    const cacheKeys = keys.map((key) => keyName(key));
    for (const cacheKey of cacheKeys) {
      this.replacing.add(cacheKey);
      this.pulls.delete(cacheKey);
      this.latePulls.delete(cacheKey);
    }
    try {
      await write();
      // Only after the write: a failed import must not wipe the cloud copy.
      for (const key of keys) {
        this.setState(key, "dirty");
        this.noteRemoval(key);
      }
    } finally {
      for (const cacheKey of cacheKeys) this.replacing.delete(cacheKey);
    }

    if (!this.isConfigured()) return;
    for (const key of keys) {
      this.pushNow(key).catch((err) => {
        logger.error("Failed to push cloud data.", err);
      });
    }
  }

  private markEdited(key: Key) {
    const cacheKey = keyName(key);
    this.edits.set(cacheKey, (this.edits.get(cacheKey) ?? 0) + 1);
    if (this.getState(key) === "seen") this.setState(key, "dirty");
  }

  // Debounced so a burst of local writes (marking several locations in a
  // row) collapses into one push instead of one write per action. Doesn't
  // gate on this.user directly since the initial anonymous sign-in may
  // still be in flight; push() awaits `ready` before checking.
  public schedulePush(key: Key): void {
    if (!this.isConfigured()) return;
    this.markEdited(key);
    this.pushAfter(key, PUSH_DEBOUNCE_MS);
  }

  private pushAfter(key: Key, delay: number) {
    const cacheKey = keyName(key);
    const existing = this.pushTimers.get(cacheKey);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.pushTimers.delete(cacheKey);
      this.push(key).catch((err) => {
        logger.error("Failed to push cloud data.", err);
      });
    }, delay);

    this.pushTimers.set(cacheKey, timer);
  }

  private async push(key: Key): Promise<void> {
    await this.ready;
    const uid = this.user?.uid;
    if (!uid) return;

    // Never upload over a cloud copy that this device has not seen yet.
    const reached = await this.pullOnce(key);
    if (this.user?.uid !== uid) return;
    if (!reached) {
      if (!this.pushTimers.has(keyName(key))) this.pushAfter(key, RETRY_MS);
      return;
    }

    const ref = this.docRef(key);
    if (!ref) return;

    const cacheKey = keyName(key);
    const edits = this.edits.get(cacheKey);
    const [data, categoryFilters] = await Promise.all([
      this.getLocalData(key),
      this.getLocalCategoryFilters(key),
    ]);
    await setDoc(ref, { ...data, categoryFilters, updatedAt: serverTimestamp() });
    if (this.edits.get(cacheKey) === edits) this.setState(key, "seen", uid);
  }
}
