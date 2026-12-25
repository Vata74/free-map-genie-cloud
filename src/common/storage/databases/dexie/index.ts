import Dexie from "dexie";
import async from "@/common/async";

import { Repositories } from "./repositories";
import { ExportHelper } from "./exportHelper";

import type { Database } from "../database";
import type { Key } from "../../key";
import type { UserData } from "../../format";
import { findMissing } from "../../cloud/merge";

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

  // Adds what `cloud` has and this device lacks. Reading and writing in one
  // transaction keeps other tabs, imports and new marks from slipping between.
  public async mergeData(
    key: Key,
    cloud: UserData,
    cloudFilters: Record<number, boolean> = {}
  ) {
    return this.dexie.transaction(
      "rw",
      [
        this.locations.table,
        this.categories.table,
        this.categoryFilters.table,
        this.presets.table,
        this.presetsOrdering.table,
        this.notes.table,
      ],
      async () => {
        const local = await this.getData(key);
        const missing = findMissing(cloud, local);
        const scope = { game_id: key.gameId, user_id: key.userId };

        await this.locations.table.bulkPut(
          missing.locations.map((id) => ({ ...scope, id }))
        );
        await this.categories.table.bulkPut(
          missing.trackedCategoryIds.map((id) => ({ ...scope, id }))
        );

        for (const note of missing.notes) {
          // The id may be taken by another game or profile on this device.
          const taken = await this.notes.table.get(note.id);
          const { id, ...rest } = note;
          if (taken) await this.notes.add(key, rest);
          else await this.notes.table.add({ ...rest, id, ...scope });
        }

        const presetIds = missing.presetIds;
        for (const { id, title, categories } of missing.presets) {
          presetIds.set(id, await this.presets.add(key, { title, categories }));
        }

        const known = new Set([
          ...local.presets.map((preset) => preset.id),
          ...presetIds.values(),
        ]);
        const ordering = [
          ...new Set([
            ...local.presetOrdering,
            // Negative ids are MapGenie's own presets. Any other id without a
            // preset is a leftover that could belong to another game here.
            ...cloud.presetOrdering
              .map((id) => presetIds.get(id) ?? id)
              .filter((id) => id < 0 || known.has(id)),
          ]),
        ];
        if (ordering.length > local.presetOrdering.length) {
          await this.presetsOrdering.set(key, ordering);
        }

        const localFilters = await this.categoryFilters.get(key);
        await this.categoryFilters.set(key, { ...cloudFilters, ...localFilters });

        return (
          missing.locations.length +
            missing.trackedCategoryIds.length +
            missing.notes.length +
            missing.presets.length >
          0
        );
      }
    );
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
    await this.presetsOrdering.set(
      key,
      ordering.map((id) => ids[presets.findIndex((p) => p.id === id)] ?? id)
    );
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
