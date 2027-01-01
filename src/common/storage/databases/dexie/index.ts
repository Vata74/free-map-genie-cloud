import Dexie from "dexie";
import { nanoid } from "nanoid";
import async from "@/common/async";

import { Repositories } from "./repositories";
import { ExportHelper } from "./exportHelper";

import type { Database } from "../database";
import type { Key } from "../../key";
import type { UserData } from "../../format";
import {
  diffSyncData,
  mergeSyncData,
  outstanding,
  normalizeSyncData,
  presetKey,
  updateReplacedNotes,
  type SyncAttempt,
  type SyncData,
  type SyncStart,
} from "../../cloud/merge";

export class DexieDatabase implements Database {
  private readonly dexie = new Dexie("fmg:database");

  private readonly repositories = new Repositories(this.dexie);
  private readonly exportHelper = new ExportHelper(this.repositories);

  public get locations() {
    return this.repositories.locations;
  }

  public get categories() {
    return this.repositories.categories;
  }

  public get categoryFilters() {
    return this.repositories.categoryFilters;
  }

  public get presets() {
    return this.repositories.presets;
  }

  public get presetsOrdering() {
    return this.repositories.presetsOrdering;
  }

  public get notes() {
    return this.repositories.notes;
  }

  public get bookmarks() {
    return this.repositories.bookmarks;
  }

  public get profiles() {
    return this.repositories.profiles;
  }

  public get transaction() {
    return this.dexie.transaction.bind(this.dexie);
  }

  public async open() {}
  public async close() {}

  public async hasData(key: Key) {
    return async.some([
      this.locations.has(key),
      this.categories.has(key),
      this.presets.has(key),
      this.presetsOrdering.has(key),
      this.notes.has(key),
    ]);
  }

  public async getData(key: Key) {
    const [locations, trackedCategoryIds, presets, presetOrdering, notes] =
      await Promise.all([
        this.locations.getChecklist(key),
        this.categories.get(key),
        this.presets.get(key),
        this.presetsOrdering.get(key),
        this.notes.get(key),
      ]);

    return {
      locations,
      trackedCategoryIds,
      presets,
      presetOrdering,
      notes,
    };
  }

  public async setData(key: Key, data: UserData) {
    await this.dexie.transaction(
      "rw",
      this.locations.table,
      this.categories.table,
      this.presets.table,
      this.presetsOrdering.table,
      this.notes.table,
      async () => {
        const locationIds = Object.keys(data.locations)
          .map(Number)
          .filter((id) => data.locations[id]);

        await Promise.all([
          this.locations.set(key, locationIds),
          this.categories.set(key, data.trackedCategoryIds),
          this.setPresets(key, data.presets, data.presetOrdering),
          this.notes.set(key, data.notes),
        ]);
      }
    );
  }

  private get syncTables() {
    return [
      this.locations.table,
      this.categories.table,
      this.categoryFilters.table,
      this.presets.table,
      this.presetsOrdering.table,
      this.notes.table,
      this.repositories.cloudSync.table,
    ];
  }

  private async getSyncData(key: Key): Promise<SyncData> {
    const data = await this.getData(key);
    return { ...data, categoryFilters: await this.categoryFilters.get(key) };
  }

  // Adds `data` to what is already there.
  public async mergeData(key: Key, data: UserData) {
    await this.dexie.transaction("rw", this.syncTables, async () => {
      const local = await this.getSyncData(key);
      await this.applyDiff(
        key,
        local,
        mergeSyncData(null, local, normalizeSyncData(data))
      );
    });
  }

  // Everything a sync starts from, as of one moment.
  public async readForSync(key: Key, session: string): Promise<SyncStart> {
    return this.dexie.transaction("r", this.syncTables, async () => {
      const row = await this.repositories.cloudSync.get(key);
      const known = row?.session === session ? row : null;
      return {
        local: await this.getSyncData(key),
        rev: row?.rev ?? null,
        base: known?.base ?? null,
        lineage: known?.lineage ?? null,
        attempts: known?.attempts ?? [],
        replacedNotes: known?.replacedNotes ?? [],
        replaced: known?.token ?? null,
      };
    });
  }

  // Whether this device and the cloud ever had the same data.
  public async wasSynced(key: Key) {
    return !!(await this.repositories.cloudSync.get(key))?.base;
  }

  // Remembers an upload right before it is sent. Resolves to false if another
  // tab synced or replaced the data since `start`, so it must not be sent.
  public async beginUpload(
    key: Key,
    session: string,
    start: SyncStart,
    attempt: SyncAttempt,
    arrived?: string
  ) {
    const { cloudSync } = this.repositories;
    return this.dexie.transaction("rw", cloudSync.table, async () => {
      const row = await cloudSync.get(key);
      if ((row?.rev ?? null) !== start.rev) return false;

      const known = row?.session === session ? row : null;
      // What other tabs read before this lacks the upload, so it is outdated.
      const rev = nanoid();
      await cloudSync.set(key, {
        session,
        rev,
        base: start.base,
        lineage: start.lineage,
        replacedNotes: start.replacedNotes,
        // The last one known to have arrived stays until a sync is complete.
        attempts: [
          ...(known?.attempts ?? []).filter(({ id }) => id === arrived),
          ...outstanding(known?.attempts ?? [], arrived),
          attempt,
        ],
        token: known?.token ?? null,
      });
      start.rev = rev;
      return true;
    });
  }

  // Stores the result of a sync that began with `start`. Reading and writing in
  // one transaction keeps whatever the user did meanwhile. Resolves to whether
  // progress changed, or null if another tab was first and the result no longer
  // applies.
  public async finishSync(
    key: Key,
    session: string,
    start: SyncStart,
    synced: { base: SyncData; local: SyncData; lineage: string },
    settled?: string
  ): Promise<boolean | null> {
    return this.dexie.transaction("rw", this.syncTables, async () => {
      const { cloudSync } = this.repositories;
      const row = await cloudSync.get(key);
      if ((row?.rev ?? null) !== start.rev) return null;

      const local = await this.getSyncData(key);
      const changed = await this.applyDiff(
        key,
        local,
        mergeSyncData(start.local, local, synced.local)
      );
      await cloudSync.set(key, {
        session,
        rev: nanoid(),
        base: synced.base,
        lineage: synced.lineage,
        replacedNotes: updateReplacedNotes(
          start.replacedNotes,
          start.base,
          synced.base
        ),
        attempts:
          row?.session === session ? outstanding(row.attempts, settled) : [],
        token: null,
      });
      return changed;
    });
  }

  // For writes that replace the whole local copy (import, clear).
  public async replaceData(
    keys: Key[],
    session: string,
    write: () => Promise<void>
  ) {
    await this.dexie.transaction("rw", this.syncTables, async () => {
      await write();
      for (const key of keys) {
        await this.repositories.cloudSync.set(key, {
          session,
          rev: nanoid(),
          base: null,
          lineage: null,
          attempts: [],
          replacedNotes: [],
          token: nanoid(),
        });
      }
    });
  }

  private async applyDiff(key: Key, from: SyncData, to: SyncData) {
    const diff = diffSyncData(from, to);
    const scope = { game_id: key.gameId, user_id: key.userId };

    await this.locations.deleteIds(key, diff.removeLocations);
    await this.locations.table.bulkPut(
      diff.addLocations.map((id) => ({ ...scope, id }))
    );
    for (const id of diff.removeCategories) {
      await this.categories.setTracked(key, id, false);
    }
    await this.categories.table.bulkPut(
      diff.addCategories.map((id) => ({ ...scope, id }))
    );

    await this.notes.table.bulkDelete(diff.removeNotes);
    for (const note of diff.putNotes) {
      // The id may be taken by another game or profile on this device.
      const existing = await this.notes.table.get(note.id);
      const taken =
        existing &&
        (existing.game_id !== key.gameId || existing.user_id !== key.userId);
      await this.notes.table.put({
        ...note,
        ...scope,
        id: taken ? nanoid(7) : note.id,
      });
    }

    await this.presets.table.bulkDelete(diff.removePresets);
    for (const { title, categories } of diff.addPresets) {
      await this.presets.add(key, { title, categories });
    }
    if (diff.order) {
      const ids = new Map(
        (await this.presets.get(key)).map((preset) => [
          presetKey(preset),
          preset.id,
        ])
      );
      await this.presetsOrdering.set(
        key,
        diff.order
          .map((id) => (typeof id === "number" ? id : ids.get(id)))
          .filter((id) => id !== undefined)
      );
    }

    if (diff.filters) await this.categoryFilters.set(key, diff.filters);
    return diff.progress;
  }

  private async setPresets(
    key: Key,
    presets: Omit<MG.Preset, "order">[],
    ordering: number[]
  ) {
    const ids = await this.presets.set(key, presets);
    logger.debug(
      "Preset IDs after set:",
      ids,
      ordering,
      ordering.map((id) => ids[presets.findIndex((p) => p.id === id)] ?? id)
    );
    // Negative ids are MapGenie's own. Any other id that is not in here belongs
    // to a preset that was deleted, and could be the new id of another one.
    await this.presetsOrdering.set(key, [
      ...new Set(
        ordering
          .map((id) =>
            id < 0 ? id : ids[presets.findIndex((p) => p.id === id)]
          )
          .filter((id) => id !== undefined)
      ),
    ]);
  }

  public async removeData(key: Key) {
    await this.dexie.transaction(
      "rw",
      this.locations.table,
      this.categories.table,
      this.presets.table,
      this.presetsOrdering.table,
      this.notes.table,
      async () => {
        await Promise.all([
          this.locations.clear(key),
          this.categories.clear(key),
          this.presets.clear(key),
          this.presetsOrdering.clear(key),
          this.notes.clear(key),
        ]);
      }
    );
  }

  public async import(userId: number, games: Record<Id, UserData>) {
    await this.dexie.transaction(
      "rw",
      this.locations.table,
      this.categories.table,
      this.presets.table,
      this.presetsOrdering.table,
      this.notes.table,
      async () => {
        for (const [gameId, data] of Object.entries(games)) {
          const key = {
            gameId: Number(gameId),
            userId,
          };
          await this.setData(key, data);
        }
      }
    );
  }

  public async export(userId: number, gameId?: number) {
    return this.exportHelper.export(userId, gameId);
  }
}
