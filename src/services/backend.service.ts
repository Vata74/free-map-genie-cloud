import { nanoid } from "nanoid";
import { DexieDatabase } from "@/common/storage/databases";
import { Migrator } from "@/common/storage/migrator";
import { CloudSync } from "@/common/storage/cloud/sync";
import { isEmpty, notePlace, presetKey } from "@/common/storage/cloud/merge";
import { NotesRepositoryV1 } from "@/common/storage/databases/dexie/repositories/notes";
import { createService, type ProxiedObject } from "@/common/messaging";
import { getAuthToken, setAuthToken } from "@/common/mapgenie";
import { TRACKED_SET_TITLE, asSet, includesSet } from "@/common/mapgenie/sets";

import mapgenieService from "./mapgenie.service";

import { Key } from "@/common/storage";
import type { UserData } from "@/common/storage";
import type { Bookmark } from "@/common/bookmark";
import type { CloudUser } from "@/common/firebase/auth";

class BackendService {
  private readonly migrator = new Migrator();
  private readonly database = new DexieDatabase();

  private readonly mapgenie = mapgenieService.use();

  // Mirrors the Dexie-backed data to Firestore, keyed by game, so it
  // survives the local browser storage being cleared. See
  // src/common/storage/cloud/sync.ts for the sync strategy.
  private readonly cloudSync = new CloudSync(
    {
      read: (key, session) => this.database.readForSync(key, session),
      beginUpload: (...args) => this.database.beginUpload(...args),
      isEmpty: async (key) => isEmpty(await this.database.getData(key)),
      finish: (...args) => this.database.finishSync(...args),
      replace: (keys, session, write) =>
        this.database.replaceData(keys, session, write),
    }
  );

  public cloudIsConfigured() {
    return this.cloudSync.isConfigured();
  }

  public cloudGetUser(): Promise<CloudUser | null> {
    return this.cloudSync.getUser();
  }

  public async cloudSignUp(email: string, password: string) {
    const user = await this.cloudSync.signUp(email, password);
    this.uploadInBackground(this.pushAllLocalDataToCloud());
    return user;
  }

  public async cloudSignIn(email: string, password: string) {
    const user = await this.cloudSync.signIn(email, password);
    this.uploadInBackground(this.pushAllLocalDataToCloud());
    return user;
  }

  public async cloudSignInWithGoogle(accessToken: string) {
    const user = await this.cloudSync.signInWithGoogle(accessToken);
    this.uploadInBackground(this.pushAllLocalDataToCloud());
    return user;
  }

  // Right after linking/signing into a real account, push everything
  // already stored locally, for every profile and every game, instead of
  // waiting for the next edit. Otherwise data you already had before
  // linking would just sit unsynced until you happened to mark something
  // new. Each local profile (the real MapGenie account, plus any local
  // Guest profiles) gets its own branch in the cloud, so this never mixes
  // one profile's data into another's.
  private async pushAllLocalDataToCloud() {
    const profiles = await this.database.profiles.get();

    await Promise.all(
      profiles.map(async (profile) => {
        const games = await this.database.export(profile.id);
        await Promise.all(
          Object.keys(games).map((gameId) =>
            this.cloudSync.syncNow(new Key(Number(gameId), profile.id))
          )
        );
      })
    );
  }

  // Firestore only confirms a write once the server answers, which may never
  // happen on a blocked or offline network. The data is already saved locally,
  // so nobody should be left looking at a spinner because of it.
  private uploadInBackground(upload: Promise<unknown>) {
    upload.catch((err) => {
      logger.error("Failed to push cloud data.", err);
    });
  }

  public cloudSignOut() {
    return this.cloudSync.signOut();
  }

  public getAuthToken() {
    return getAuthToken();
  }

  public setAuthToken(token: string | null) {
    setAuthToken(token);
  }

  public async isLoggedIn() {
    if (this.getAuthToken()) return true;
    return (await this.database.profiles.getUser()) !== null;
  }

  public storageEstimate() {
    return navigator.storage.estimate();
  }

  public isStoragePersisted() {
    return navigator.storage.persisted();
  }

  public async storageRequestPersist() {
    const alreadyPersisted = await navigator.storage.persisted();
    if (alreadyPersisted) return true;

    return navigator.storage.persist();
  }

  public async migrate(domain: string, key: Key) {
    await this.migrator.migrate(domain, key);
  }

  public async updateUser(pageUser?: { id: number; name?: string }) {
    if (!this.getAuthToken()) {
      // Without a token the account can't be looked up, but the id the page
      // itself reports is enough to keep a local profile for it. With
      // neither, leave whatever is stored alone: we can't tell logged out
      // from a page that just doesn't expose the user.
      if (pageUser) {
        const existing = await this.database.profiles.getUser();
        const name =
          pageUser.name ??
          (existing?.id === pageUser.id ? existing.name : "MapGenie account");
        await this.database.profiles.replaceUser(pageUser.id, name);
      }
      return;
    }

    const userData = await this.mapgenie.fetchUser(1);

    await this.database.profiles.replaceUser(userData.id, userData.username);
  }

  public async importAccountData(
    key: Key,
    data: {
      locations: number[];
      trackedCategoryIds: number[];
      notes: MG.Note[];
      sets: { title: string; categories: number[] }[];
    }
  ) {
    await this.cloudSync.replace([key], () =>
      this.database.setData(key, {
        locations: Object.fromEntries(data.locations.map((id) => [id, true])),
        trackedCategoryIds: data.trackedCategoryIds,
        notes: data.notes,
        presets: data.sets.map((set, i) => ({ ...set, id: i + 1 })),
        presetOrdering: data.sets.map((_, i) => i + 1),
      })
    );
  }

  public async import(games: Record<number, UserData>) {
    const user = await this.database.profiles.getActive();
    if (user === null) {
      throw new Error("No active user profile found");
    }

    await this.cloudSync.replace(
      Object.keys(games).map((gameId) => new Key(Number(gameId), user.id)),
      () => this.database.import(user.id, games)
    );
  }

  public async export(userId: number, gameId?: number) {
    const games = await this.database.export(userId, gameId);

    return { userId, games };
  }

  public async exportActiveUser(gameId?: number) {
    const user = await this.database.profiles.getActive();
    if (user === null) {
      throw new Error("No active user profile found");
    }
    return this.export(user.id, gameId);
  }

  public async getData(key: Key) {
    await this.cloudSync.refresh(key);
    try {
      await this.moveTrackedCategoriesToSet(key);
    } catch (err) {
      logger.error("Could not move the tracked categories to a set.", err);
    }
    return this.database.getData(key);
  }

  // MapGenie no longer shows tracked categories on their own, only in sets.
  // Resolves to whether there was anything to move.
  private async moveTrackedCategoriesToSet(key: Key) {
    if (!(await this.canAddSets(key))) return false;
    const { categories, presets, presetsOrdering } = this.database;
    const moved = await this.database.transaction(
      "rw",
      categories.table,
      presets.table,
      presetsOrdering.table,
      async () => {
        const tracked = await categories.get(key);
        if (tracked.length === 0) return tracked;

        // A slow sync can bring in more of them after the first ones moved.
        const known = (await presets.get(key)).find(
          (preset) => preset.title === TRACKED_SET_TITLE
        );
        if (known) {
          await presets.table.update(known.id, {
            categories: [...new Set([...known.categories, ...tracked])],
          });
        } else {
          const id = await presets.add(key, {
            title: TRACKED_SET_TITLE,
            categories: tracked,
          });
          const order = await presetsOrdering.get(key);
          await presetsOrdering.set(key, [...order, id]);
        }
        await categories.clear(key);
        return tracked;
      }
    );
    if (moved.length === 0) return false;
    this.cloudSync.noteChange(key, "categories", moved, false);
    this.cloudSync.scheduleSync(key);
    return true;
  }

  // Another device may have made the same sets already, and changed or deleted
  // them since. Adding them before hearing from the cloud would undo that.
  private async canAddSets(key: Key) {
    return (
      this.cloudSync.isCurrent(key) || !(await this.database.wasSynced(key))
    );
  }

  // Resolves to the sets that were added, or null if it is too early to tell.
  // In one transaction, or two tabs would both add them.
  public async addAccountSets(
    key: Key,
    sets: { title: string; categories: number[] }[]
  ): Promise<MG.CategorySet[] | null> {
    if (!(await this.canAddSets(key))) return null;

    const { presets, presetsOrdering } = this.database;
    const added = await this.database.transaction(
      "rw",
      presets.table,
      presetsOrdering.table,
      async () => {
        const stored = await presets.get(key);
        const order = await presetsOrdering.get(key);
        const result: MG.CategorySet[] = [];
        for (const set of sets) {
          if (includesSet(stored, set)) continue;
          const id = await presets.add(key, set);
          stored.push({ ...set, id });
          result.push(asSet({ ...set, id }));
        }
        if (result.length > 0) {
          const ids = result.map(({ id }) => id);
          await presetsOrdering.set(key, [...order, ...ids]);
        }
        return result;
      }
    );
    if (added.length > 0) this.cloudSync.scheduleSync(key);
    return added;
  }

  public async waitForLateCloudData(key: Key) {
    const changed = await this.cloudSync.waitForLateData(key);
    const moved = await this.moveTrackedCategoriesToSet(key);
    return changed || moved;
  }

  // Backs the "Copy progress from the current profile" checkbox when
  // creating a MapGenie native profile (see common/mapgenie/nativeProfiles.ts).
  public async copyProfileData(fromKey: Key, toKey: Key) {
    await this.cloudSync.refresh(fromKey);
    // A copy has to be complete, so here it is worth the wait.
    await this.cloudSync.waitForLateData(fromKey);
    const data = await this.database.getData(fromKey);
    await this.database.setData(toKey, data);
    this.cloudSync.scheduleSync(toKey);
  }

  public async removeData(key: Key) {
    await this.cloudSync.replace([key], () =>
      this.database.removeData(key)
    );
  }

  public async markLocationFound(key: Key, locationId: number, found: boolean) {
    await this.database.locations.setFound(key, locationId, found);
    this.cloudSync.noteChange(key, "locations", [locationId], found);
    this.cloudSync.scheduleSync(key);
  }

  public async deleteLocations(key: Key, locationIds: number[]) {
    this.cloudSync.noteChange(key, "locations", locationIds, false);
    await this.database.locations.deleteIds(key, locationIds);
    this.cloudSync.scheduleSync(key);
  }

  public async trackCategory(key: Key, categoryId: number, track: boolean) {
    await this.database.categories.setTracked(key, categoryId, track);
    this.cloudSync.noteChange(key, "categories", [categoryId], track);
    this.cloudSync.scheduleSync(key);
  }

  public async getCategoryFilters(key: Key) {
    return this.database.categoryFilters.get(key);
  }

  public async setCategoryFilters(key: Key, filters: Record<number, boolean>) {
    await this.database.categoryFilters.set(key, filters);
    this.cloudSync.scheduleSync(key);
  }

  public async addNote(key: Key, note: Omit<MG.Note, "id" | "created_at">) {
    const created_at = new Date().toISOString();
    const id = await this.database.notes.add(key, { ...note, created_at });
    const user_id = key.userId;
    this.cloudSync.scheduleSync(key);
    return { ...note, user_id, created_at, id };
  }

  // `current` is the note as the page knows it. If another device deleted it in
  // the meantime, editing it brings it back.
  public async updateNote(
    key: Key,
    id: string,
    updates: Partial<MG.Note>,
    current?: MG.Note
  ) {
    // In one transaction, or a sync could delete the note halfway.
    const { table } = this.database.notes;
    await this.database.transaction("rw", table, async () => {
      const existing = await this.findNote(key, id, current);
      if (existing) {
        await this.database.notes.update(existing.id, updates);
      } else if (current) {
        await this.database.notes.table.put({
          ...NotesRepositoryV1.asNote({
            ...current,
            ...updates,
            id,
            game_id: key.gameId,
            user_id: key.userId,
          }),
          game_id: key.gameId,
          user_id: key.userId,
        });
      } else {
        throw new Error("This note no longer exists");
      }
    });
    this.cloudSync.scheduleSync(key);
  }

  public async deleteNote(key: Key, noteId: string, current?: MG.Note) {
    const { table } = this.database.notes;
    await this.database.transaction("rw", table, async () => {
      const note = await this.findNote(key, noteId, current);
      if (note) await this.database.notes.delete(note.id);
    });
    this.cloudSync.scheduleSync(key);
  }

  // A sync can give a note the id that other devices use, while an open page
  // still knows it by the old one.
  private async findNote(key: Key, id: string, current?: MG.Note) {
    const note = await this.database.notes.table.get(id);
    if (note || !current) return note;
    const place = notePlace(current);
    return (await this.database.notes.get(key)).find(
      (other) => notePlace(other) === place
    );
  }

  private scheduleSyncFor(
    row?: { game_id: number; user_id: number }
  ) {
    if (!row) return;
    this.cloudSync.scheduleSync(new Key(row.game_id, row.user_id));
  }

  public async addPreset(
    key: Key,
    preset: Omit<MG.Preset, "id" | "order">,
    ordering: number[]
  ) {
    return this.database.transaction(
      "rw",
      this.database.presets.table,
      this.database.presetsOrdering.table,
      async () => {
        const order = ordering.length;
        const id = await this.database.presets.add(key, preset);

        await this.reorderPresets(key, [...ordering, id]);

        this.cloudSync.scheduleSync(key);
        return { ...preset, order, id };
      }
    );
  }

  public async deletePreset(presetId: number) {
    const preset = await this.database.presets.table.get(presetId);
    await this.database.presets.delete(presetId);
    await this.database.presetsOrdering.delete(presetId);
    this.scheduleSyncFor(preset);
  }

  // `current` is the set as the page knows it. If another device deleted it in
  // the meantime, editing it brings it back.
  public async updateSet(
    key: Key,
    current: MG.CategorySet,
    change: { title?: string; add?: number[]; remove?: number[] },
    shownIds: number[]
  ): Promise<MG.CategorySet> {
    const { presets, presetsOrdering } = this.database;
    const updated = await this.database.transaction(
      "rw",
      presets.table,
      presetsOrdering.table,
      async () => {
        const stored = await this.findSet(key, current, shownIds);
        const before = stored?.categories ?? current.category_ids;
        const removed = new Set(change.remove);
        const next = {
          title: change.title ?? stored?.title ?? current.title,
          categories: [...new Set([...before, ...(change.add ?? [])])].filter(
            (id) => !removed.has(id)
          ),
        };
        if (stored) {
          await presets.table.update(stored.id, next);
        } else {
          const id = await presets.add(key, next);
          const order = await presetsOrdering.get(key);
          await presetsOrdering.set(key, [...order, id]);
        }
        return next;
      }
    );
    this.cloudSync.scheduleSync(key);
    return asSet({ ...updated, id: current.id });
  }

  public async deleteSet(
    key: Key,
    current: MG.CategorySet,
    shownIds: number[]
  ) {
    const { presets, presetsOrdering } = this.database;
    await this.database.transaction(
      "rw",
      presets.table,
      presetsOrdering.table,
      async () => {
        const stored = await this.findSet(key, current, shownIds);
        if (!stored) return;
        await presets.delete(stored.id);
        await presetsOrdering.delete(stored.id);
      }
    );
    this.cloudSync.scheduleSync(key);
  }

  // A sync or another tab can have stored the same set under another id, but not
  // under the id of another set that the page shows.
  private async findSet(
    key: Key,
    current: MG.CategorySet,
    shownIds: number[]
  ) {
    const sets = await this.database.presets.get(key);
    const name = presetKey({ ...current, categories: current.category_ids });
    // The page can show a set of MapGenie's own, whose id means another set here.
    const isSame = (set: (typeof sets)[number]) =>
      set.id === current.id &&
      (set.title === current.title ||
        set.categories.some((id) => current.category_ids.includes(id)));
    return (
      sets.find(isSame) ??
      sets.find(
        (set) => presetKey(set) === name && !shownIds.includes(set.id)
      )
    );
  }

  public async reorderPresets(key: Key, ordering: number[]) {
    // The page may have opened before all presets were loaded. Keep the order
    // of the ones it doesn't know about.
    // It can also still show some that were deleted in another tab.
    const { presets, presetsOrdering } = this.database;
    await this.database.transaction(
      "rw",
      presets.table,
      presetsOrdering.table,
      async () => {
        const stored = await presetsOrdering.get(key);
        const ids = new Set((await presets.get(key)).map(({ id }) => id));
        await presetsOrdering.set(
          key,
          [...new Set([...ordering, ...stored])].filter(
            (id) => id < 0 || ids.has(id)
          )
        );
      }
    );
    this.cloudSync.scheduleSync(key);
  }

  public async getBookmarks() {
    return this.database.bookmarks.get();
  }

  public async addBookmark(bookmark: Omit<Bookmark, "createdAt">) {
    const createdAt = new Date().toISOString();
    await this.database.bookmarks.add({ ...bookmark, createdAt });
  }

  public async deleteBookmark(url: string) {
    await this.database.bookmarks.delete(url);
  }

  public async getActiveProfile() {
    return this.database.profiles.getActive();
  }

  public async getProfiles() {
    return this.database.profiles.get();
  }

  public async addGuestProfile() {
    return this.database.profiles.addGuest();
  }

  public async deleteGuestProfile() {
    await this.database.profiles.deleteGuest();
    return this.database.profiles.get();
  }

  public async setActiveProfile(id: number) {
    await this.database.profiles.setActive(id);
  }
}

const backendService = createService({
  context: BackendService,
  namespace: "BackendService",
  heartbeatTimeout: import.meta.env.SERVICE_TIMEOUT,
});

namespace backendService {
  export type Instance = ProxiedObject<BackendService>;
}

export default backendService;
