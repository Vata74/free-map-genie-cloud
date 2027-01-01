import {
  getFirestore,
  doc,
  runTransaction,
  serverTimestamp,
  type Firestore,
} from "firebase/firestore";
import { nanoid } from "nanoid";

import { getFirebaseApp } from "@/common/firebase/app";
import {
  signIn as firebaseSignIn,
  signUp as firebaseSignUp,
  signInWithGoogle as firebaseSignInWithGoogle,
  signOutUser as firebaseSignOutUser,
  waitForAuthReady,
  onUserChange,
  type CloudUser,
} from "@/common/firebase/auth";

import type { Key } from "../key";
import {
  diffSyncData,
  mergeSyncData,
  normalizeSyncData,
  replaceSyncData,
  updateDeleted,
  withoutDeleted,
  withoutReplacedNotes,
  type ChangedIds,
  type SyncAttempt,
  type SyncData,
  type SyncStart,
} from "./merge";

const DEBOUNCE_MS = 3000;

// Cloud sync must never hold back the local data. If Firebase is slow or
// unreachable (blocked network, VPN, some Android browsers), local reads go on
// without it and the cloud's changes are applied when they arrive. The page
// only waits 5 seconds for all of its data, so this has to stay well under
// that, and shorter still when this device already has something to show.
const EMPTY_WAIT_MS = 2500;
const UPDATE_WAIT_MS = 1500;
const USER_WAIT_MS = 4000;

const waitAtMost = (promise: Promise<unknown>, ms: number): Promise<void> =>
  Promise.race([
    promise.then(() => {}),
    new Promise<void>((resolve) => setTimeout(resolve, ms)),
  ]);

// A sync that could not reach the cloud is tried again after this long.
const RETRY_MS = 60000;

// A request that never settles must not block later ones.
const REQUEST_TIMEOUT_MS = 30000;

// The cloud document: the data plus these fields. Versions before this one
// replace the whole document with their own data and leave them out.
interface CloudDocument extends Partial<SyncData> {
  // Renewed when the fields were missing. What such a copy lacks was not deleted
  // by anyone, so devices that knew the previous lineage must not delete it.
  lineage?: string;
  // The last upload of each device, as "<session>/<id>", so one whose answer got
  // lost can tell that its changes did arrive.
  uploads?: string[];
  // What was deleted within this lineage, for devices that knew the previous.
  deleted?: string[];
}
const MAX_DEVICES = 50;

// Keys sent by a page or the popup arrive as plain objects, without the Key
// class. Its toString() would give every game the same "[object Object]".
const keyName = (key: Key) => `game_${key.gameId}::user_${key.userId}`;

export interface SyncStorage {
  isEmpty(key: Key): Promise<boolean>;
  read(key: Key, session: string): Promise<SyncStart>;
  beginUpload(
    key: Key,
    session: string,
    start: SyncStart,
    attempt: SyncAttempt,
    arrived?: string
  ): Promise<boolean>;
  finish(
    key: Key,
    session: string,
    start: SyncStart,
    synced: { base: SyncData; local: SyncData; lineage: string },
    settled?: string
  ): Promise<boolean | null>;
  replace(
    keys: Key[],
    session: string,
    write: () => Promise<void>
  ): Promise<void>;
}

// The account last used here, for when Firebase has not started yet.
const LAST_USER_KEY = "fmg:cloud:uid";
// Renewed with every change of account. What was done under another account says
// nothing about this one, not even after coming back to it.
const SESSION_KEY = "fmg:cloud:session";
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
    for (const name of [...memory.keys()]) {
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

const applyChanges = (data: SyncData, changes: ChangedIds): SyncData => {
  const locations = { ...data.locations };
  for (const [id, change] of Object.entries(changes.locations)) {
    if (change.startsWith("+")) locations[Number(id)] = true;
    else delete locations[Number(id)];
  }
  const categories = new Set(data.trackedCategoryIds);
  for (const [id, change] of Object.entries(changes.categories)) {
    if (change.startsWith("+")) categories.add(Number(id));
    else categories.delete(Number(id));
  }
  return { ...data, locations, trackedCategoryIds: [...categories] };
};

const pickChanges = (
  changes: ChangedIds,
  keep: (type: keyof ChangedIds, id: number, change: string) => boolean
): ChangedIds => {
  const pick = (type: keyof ChangedIds) =>
    Object.fromEntries(
      Object.entries(changes[type]).filter(([id, change]) =>
        keep(type, Number(id), change)
      )
    );
  return { locations: pick("locations"), categories: pick("categories") };
};

// The changes that are not in `done`.
const newChanges = (changes: ChangedIds, done?: ChangedIds) =>
  pickChanges(changes, (type, id, change) => done?.[type][id] !== change);

interface Run {
  cancelled: boolean;
  outdated: boolean;
  promise: Promise<boolean>;
}

// Keeps one document per (Firebase user, profile, game) in Firestore in step
// with the local data, for any number of devices. The local database stays the
// source of truth for reads and writes.
//
// Each device remembers the copy it last had in common with the cloud. Compared
// with that, a sync can tell what was added, edited or deleted here from what
// changed on another device, and combines both instead of replacing either.
export class CloudSync {
  private user: CloudUser | null = null;
  private ready: Promise<void>;
  private authSettled = false;
  private watching = false;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly runs = new Map<string, Run>();
  // Syncs that a page stopped waiting for, and those that changed local data.
  private readonly late = new Map<string, Promise<boolean>>();
  // Keys whose local data includes what the cloud had when the page opened.
  private readonly current = new Set<string>();
  private readonly changed = new Set<string>();
  private readonly replacing = new Set<string>();
  private slow = false;

  public constructor(private readonly storage: SyncStorage) {
    this.ready = this.connect();
  }

  private connect() {
    this.authSettled = false;
    return waitForAuthReady()
      .then((user) => {
        if (!this.user && user) this.setUser(user);
        if (this.watching || !this.isConfigured()) return;
        this.watching = true;
        // In Firefox every tab has its own backend, and the user may sign in or
        // out through another one.
        onUserChange((changed) => this.setUser(changed));
      })
      .catch((err) => {
        logger.error("Cloud sign-in setup failed, continuing without cloud.", err);
      })
      .finally(() => {
        this.authSettled = true;
      });
  }

  private setUser(user: CloudUser | null) {
    const previous = this.user?.uid;
    this.user = user;
    if (user) {
      const last = store.get(LAST_USER_KEY);
      if (last !== null && last !== user.uid) {
        store.set(SESSION_KEY, nanoid());
        store.removeAll(`fmg:cloud:${user.uid}:`);
      }
      store.set(LAST_USER_KEY, user.uid);
    } else if (previous) {
      // Signed out: also coming back to the same account is a new session.
      store.set(LAST_USER_KEY, "");
    }
    // Syncs that were only waiting to know the account can go on.
    if (!previous || previous === user?.uid) return;
    // Answers still on their way belong to the previous account.
    for (const name of [...this.runs.keys()]) this.cancel(name);
    this.late.clear();
  }

  private cancel(name: string) {
    const run = this.runs.get(name);
    if (run) run.cancelled = true;
    this.runs.delete(name);
  }

  private getSession() {
    let session = store.get(SESSION_KEY);
    if (!session) {
      session = nanoid();
      store.set(SESSION_KEY, session);
    }
    return session;
  }

  private changesName(key: Key) {
    return `fmg:cloud:changes:${keyName(key)}`;
  }

  private getChanges(key: Key): ChangedIds & { session: string } {
    try {
      const value = JSON.parse(store.get(this.changesName(key)) ?? "null");
      if (value?.session === this.getSession()) return value;
    } catch {
      // Unreadable: treat as nothing removed.
    }
    return { session: this.getSession(), locations: {}, categories: {} };
  }

  // Remembers what the user marks and unmarks until the next sync. The local
  // data can't always tell: an outdated tab may mark what is marked already, or
  // unmark what this device has not received yet.
  public noteChange(
    key: Key,
    type: keyof ChangedIds,
    ids: number[],
    present: boolean
  ) {
    const changes = this.getChanges(key);
    const change = (present ? "+" : "-") + nanoid(6);
    for (const id of ids) changes[type][id] = change;
    store.set(this.changesName(key), JSON.stringify(changes));
  }

  // Versions before this one left a note when the cloud and the local data were
  // the same. That makes the local data the common copy, until it is changed.
  private legacyName(key: Key, uid: string) {
    return `fmg:cloud:${uid}:${keyName(key)}`;
  }

  // Done before anything needs the network, so it also counts for what the user
  // changes while the cloud can't be reached.
  private async adoptLegacy(key: Key) {
    const uid = store.get(LAST_USER_KEY);
    if (!uid || store.get(this.legacyName(key, uid)) !== "seen") return;
    const session = this.getSession();
    const start = await this.storage.read(key, session);
    if (start.rev === null) {
      const { local } = start;
      await this.storage.finish(key, session, start, {
        base: local,
        local,
        lineage: "",
      });
    }
    store.remove(this.legacyName(key, uid));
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
    this.setUser(user);
    return user;
  }

  public async signIn(email: string, password: string): Promise<CloudUser> {
    const user = await firebaseSignIn(email, password);
    this.setUser(user);
    return user;
  }

  public async signInWithGoogle(accessToken: string): Promise<CloudUser> {
    const user = await firebaseSignInWithGoogle(accessToken);
    this.setUser(user);
    return user;
  }

  public async signOut(): Promise<CloudUser | null> {
    const user = await firebaseSignOutUser();
    this.setUser(user);
    return user;
  }

  // key.userId is the local FMG profile id (positive = the real MapGenie
  // account id, stable across every device logged into that account;
  // negative = a local "Guest N" profile, only meaningful on this device).
  // Scoping the cloud doc by profile as well as game means switching
  // between local profiles never overwrites another profile's cloud data,
  // and a real MapGenie-linked profile naturally lines up across devices
  // without any extra bookkeeping.
  private docRef(db: Firestore, uid: string, key: Key) {
    return doc(
      db,
      "users",
      uid,
      "profiles",
      String(key.userId),
      "games",
      String(key.gameId)
    );
  }

  // Called when a page opens: gives the cloud a moment to add what other
  // devices did. Whatever takes longer is applied in the background.
  public async refresh(key: Key): Promise<void> {
    if (!this.isConfigured()) return;

    const name = keyName(key);
    this.late.delete(name);
    this.changed.delete(name);
    this.current.delete(name);

    const empty = await this.storage.isEmpty(key);
    const sync = this.sync(key);
    let done = false;
    void sync.then((reached) => {
      done = true;
      if (reached) this.current.add(name);
    });
    // Don't make every page wait again for a cloud that doesn't answer.
    if (empty || !this.slow) {
      await waitAtMost(sync, empty ? EMPTY_WAIT_MS : UPDATE_WAIT_MS);
    }
    this.slow = !done;
    if (!done) {
      this.late.set(name, sync);
      void sync.then((reached) => {
        if (reached) this.slow = false;
      });
    }
  }

  // Whether the last refresh() got through, maybe after it gave up waiting.
  public isCurrent(key: Key) {
    return this.current.has(keyName(key));
  }

  // Resolves to true once the local data changed after refresh() had already
  // given up waiting, so an open page knows it is showing an older state.
  public async waitForLateData(key: Key): Promise<boolean> {
    const sync = this.late.get(keyName(key));
    if (!sync) return false;
    return (await sync) && this.changed.has(keyName(key));
  }

  // One sync per key at a time. Resolves to false if the cloud was not reached
  // or the result was no longer wanted; it is then tried again later.
  private sync(key: Key): Promise<boolean> {
    const name = keyName(key);
    if (this.replacing.has(name)) return Promise.resolve(false);

    const existing = this.runs.get(name);
    if (existing) return existing.promise;

    const run: Run = {
      cancelled: false,
      outdated: false,
      promise: Promise.resolve(false),
    };
    run.promise = this.run(key, run)
      .catch((err) => {
        if (!run.cancelled) logger.error("Failed to sync cloud data.", err);
        return false;
      })
      .then((reached) => {
        const current = this.runs.get(name) === run;
        if (current) this.runs.delete(name);
        if (
          !reached &&
          current &&
          this.isConfigured() &&
          !this.timers.has(name)
        ) {
          this.syncAfter(key, run.outdated ? DEBOUNCE_MS : RETRY_MS);
        }
        return reached;
      });
    this.runs.set(name, run);
    return run.promise;
  }

  private async run(key: Key, run: Run): Promise<boolean> {
    // Another tab may be busy with the same data. That is soon over.
    for (let i = 0; i < 5; i++) {
      run.outdated = false;
      const reached = await this.runOnce(key, run).catch((err) => {
        if (run.outdated) return false;
        throw err;
      });
      if (!run.outdated || run.cancelled) return reached;
      await new Promise((resolve) =>
        setTimeout(resolve, 200 + Math.random() * 300)
      );
    }
    return false;
  }

  private async runOnce(key: Key, run: Run): Promise<boolean> {
    await this.adoptLegacy(key);

    // Signing in fails without a connection. Try again now there may be one.
    if (this.authSettled && !this.user && this.isConfigured()) {
      this.ready = this.connect();
    }
    await waitAtMost(this.ready, REQUEST_TIMEOUT_MS);
    const app = getFirebaseApp();
    const uid = this.user?.uid;
    if (!app || !uid || run.cancelled) return false;
    // Another tab changed the account and this one has not heard of it yet.
    if ((store.get(LAST_USER_KEY) ?? uid) !== uid) return false;

    const name = keyName(key);
    const session = this.getSession();
    const start = await this.storage.read(key, session);
    const { local } = start;
    // As of the same moment: leave out what has been undone by now.
    const tracked = new Set(local.trackedCategoryIds);
    const noted = this.getChanges(key);
    const changes = pickChanges(
      noted,
      (type, id, change) =>
        change.startsWith("+") ===
        (type === "locations" ? !!local.locations[id] : tracked.has(id))
    );

    const db = getFirestore(app);
    const ref = this.docRef(db, uid, key);
    // Firestore repeats this if another device writes at the same time, so two
    // devices can't overwrite each other.
    const request = runTransaction(db, async (transaction) => {
      const snapshot = await transaction.get(ref);
      if (run.cancelled) throw new Error("Cloud sync cancelled");

      const stored = snapshot.exists()
        ? (snapshot.data() as CloudDocument)
        : null;
      const cloud = normalizeSyncData(stored ?? {});
      const lineage = stored?.lineage ?? nanoid();
      const uploads = stored?.uploads ?? [];

      // An earlier upload can have arrived without this device hearing of it.
      const arrived = start.attempts.findLast(({ id }) => uploads.includes(id));
      const { base, lineage: baseLineage } = arrived
        ? { base: arrived.local, lineage: arrived.lineage }
        : start;

      let merged = local;
      const replace =
        !!start.replaced && arrived?.replaced !== start.replaced;
      if (stored && replace) {
        merged = replaceSyncData(local, cloud);
      } else if (stored) {
        // What an upload already did can have been undone elsewhere since.
        const outdated =
          !stored.lineage && start.replacedNotes.length > 0
            ? withoutReplacedNotes(cloud, start.replacedNotes)
            : cloud;
        let theirs = applyChanges(
          outdated,
          newChanges(changes, arrived?.changes)
        );
        if (base && baseLineage !== lineage) {
          theirs = mergeSyncData(
            null,
            theirs,
            withoutDeleted(base, stored.deleted ?? [])
          );
        }
        merged = mergeSyncData(base, local, theirs);
      }

      // A replacement is always written, also if the cloud is the same already.
      // An older upload that is still on its way can then no longer arrive.
      if (!stored?.lineage || replace || diffSyncData(cloud, merged).any) {
        const id = `${session}/${nanoid(10)}`;
        const allowed = await this.storage.beginUpload(
          key,
          session,
          start,
          { id, local, changes, lineage, replaced: start.replaced },
          arrived?.id
        );
        if (!allowed) {
          run.outdated = true;
          throw new Error("Another tab changed the data first");
        }
        if (run.cancelled) throw new Error("Cloud sync cancelled");
        transaction.set(ref, {
          ...merged,
          lineage,
          deleted: updateDeleted(stored?.deleted ?? [], cloud, merged),
          uploads: uploads
            .filter((upload) => !upload.startsWith(`${session}/`))
            .concat(id)
            .slice(-MAX_DEVICES),
          updatedAt: serverTimestamp(),
        });
        return { merged, lineage, settled: id };
      }
      return { merged, lineage, settled: arrived?.id };
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error("Cloud sync timed out")),
        REQUEST_TIMEOUT_MS
      );
    });
    let synced: Awaited<typeof request>;
    try {
      synced = await Promise.race([request, timeout]);
    } catch (err) {
      // A transaction that is still running must not write anything later.
      if (!run.outdated) run.cancelled = true;
      throw err;
    } finally {
      clearTimeout(timer);
    }
    if (run.cancelled) return false;

    const changed = await this.storage.finish(
      key,
      session,
      start,
      {
        base: synced.merged,
        // Changed during the sync, maybe before this device had it.
        local: applyChanges(
          synced.merged,
          newChanges(this.getChanges(key), noted)
        ),
        lineage: synced.lineage,
      },
      synced.settled
    );
    if (changed === null) {
      run.outdated = true;
      return false;
    }
    if (changed) this.changed.add(name);

    // Anything changed since then is still to be synced.
    store.set(
      this.changesName(key),
      JSON.stringify({
        session,
        ...newChanges(this.getChanges(key), noted),
      })
    );
    return true;
  }

  // Syncs right away instead of debouncing. Used after linking or signing into
  // an account, so whatever is on this device goes up without waiting for the
  // next edit.
  public async syncNow(key: Key): Promise<void> {
    // One that is already running may have started before the latest change.
    await this.runs.get(keyName(key))?.promise;
    await this.sync(key);
  }

  // For writes that replace the whole local copy (import, clear). The cloud copy
  // of the account in use follows. Any other account the user signs in to later
  // is still combined with what is here.
  public async replace(
    keys: Key[],
    write: () => Promise<void>
  ): Promise<void> {
    const names = keys.map(keyName);
    for (const name of names) {
      this.replacing.add(name);
      this.cancel(name);
      this.late.delete(name);
    }
    try {
      await this.storage.replace(keys, this.getSession(), write);
      for (const key of keys) store.remove(this.changesName(key));
    } finally {
      for (const name of names) this.replacing.delete(name);
      // Also if it failed: a sync that was cancelled above is still due.
      if (this.isConfigured()) {
        for (const key of keys) {
          void this.sync(key);
        }
      }
    }
  }

  // Debounced so a burst of local writes (marking several locations in a
  // row) collapses into one sync instead of one per action.
  public scheduleSync(key: Key): void {
    if (!this.isConfigured()) return;
    const uid = store.get(LAST_USER_KEY);
    if (uid) store.remove(this.legacyName(key, uid));
    this.syncAfter(key, DEBOUNCE_MS);
  }

  private syncAfter(key: Key, delay: number) {
    const name = keyName(key);
    clearTimeout(this.timers.get(name));
    this.timers.set(
      name,
      setTimeout(() => {
        this.timers.delete(name);
        void this.syncNow(key);
      }, delay)
    );
  }
}
