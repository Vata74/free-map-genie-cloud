import { AbstractRepository } from "./abstract";

import type { Key } from "../../../key";
import type { SyncAttempt, SyncData } from "../../../cloud/merge";

// What this device knows about the cloud copy of one game and profile. It only
// counts for the sign-in (`session`) it was made in.
export interface CloudSyncModel {
  game_id: number;
  user_id: number;
  session: string;
  // Changes with every completed sync or replacement, so another tab can tell
  // that what it read is outdated.
  rev: string;
  // What the device and the cloud had in common after the last sync.
  base: SyncData | null;
  lineage: string | null;
  // Uploads whose answer has not arrived. They may have been stored anyway.
  attempts: SyncAttempt[];
  replacedNotes: string[];
  // Set while the cloud still has to follow a replacement of the local data.
  token: string | null;
}

export class CloudSyncRepository extends AbstractRepository<
  CloudSyncModel,
  [number, number]
> {
  public readonly tableName = "cloudSync";
  public readonly index = "[game_id+user_id]";

  public async get(key: Key) {
    return (await this.table.get([key.gameId, key.userId])) ?? null;
  }

  public async set(key: Key, row: Omit<CloudSyncModel, "game_id" | "user_id">) {
    await this.table.put({
      ...row,
      game_id: key.gameId,
      user_id: key.userId,
    });
  }
}
