import { createEmptyUserData, type UserData } from "../format";

export type CategoryFilters = Record<number, boolean>;

// Everything that is synced for one game and profile.
export interface SyncData extends UserData {
  categoryFilters: CategoryFilters;
}

// What the user marked ("+") or unmarked ("-"), each with a value of its own: the
// same can be done again later, which is another change.
export interface ChangedIds {
  locations: Record<number, string>;
  categories: Record<number, string>;
}

// An upload, recognisable in the cloud by its id.
export interface SyncAttempt {
  id: string;
  // The local data it was made from, before the changes from the cloud.
  local: SyncData;
  // What the user had changed by then, see CloudSync.noteChange().
  changes: ChangedIds;
  lineage: string;
  replaced: string | null;
}

// What a sync starts from, see DexieDatabase.readForSync().
export interface SyncStart {
  local: SyncData;
  rev: string | null;
  // What this device and the cloud had in common after the last sync.
  base: SyncData | null;
  lineage: string | null;
  attempts: SyncAttempt[];
  // Note texts that were replaced by a newer one.
  replacedNotes: string[];
  // Identifies a replacement of the local data that the cloud has to follow.
  replaced: string | null;
}

type Note = UserData["notes"][number];
type Preset = UserData["presets"][number];

// Older copies can lack a field, which must not make the rest unreadable.
export const normalizeSyncData = (data: Partial<SyncData>): SyncData => {
  const empty = createEmptyUserData();
  return {
    locations: data.locations ?? empty.locations,
    trackedCategoryIds: data.trackedCategoryIds ?? empty.trackedCategoryIds,
    presets: data.presets ?? empty.presets,
    presetOrdering: data.presetOrdering ?? empty.presetOrdering,
    notes: data.notes ?? empty.notes,
    categoryFilters: data.categoryFilters ?? {},
  };
};

export const isEmpty = (data: UserData) =>
  Object.keys(data.locations).length === 0 &&
  data.trackedCategoryIds.length === 0 &&
  data.presets.length === 0 &&
  data.notes.length === 0;

// Preset ids are handed out by each device, so a preset is recognised by what
// it is. Presets can't be edited, only added and deleted.
export const presetKey = (preset: Preset) =>
  JSON.stringify([preset.title, [...preset.categories].sort((a, b) => a - b)]);

// Tells whether two notes are the same one, whatever their ids.
export const notePlace = (
  note: Pick<Note, "map_id" | "latitude" | "longitude" | "created_at">
) =>
  [note.map_id, note.latitude, note.longitude, note.created_at].join("|");

// Firestore returns fields in another order, and the user id is per device.
export const noteContent = (note: Note) =>
  JSON.stringify([
    note.map_id,
    note.title,
    note.description ?? null,
    note.color ?? null,
    note.category ?? null,
    note.latitude,
    note.longitude,
    note.created_at,
  ]);

// The same data with every item under an id that means the same on any device.
interface Indexed {
  locations: Map<number, true>;
  categories: Map<number, true>;
  notes: Map<string, Note>;
  presets: Map<string, Preset>;
  filters: Map<number, boolean>;
  // Preset keys, or the negative ids of MapGenie's own presets.
  order: (string | number)[];
}

const index = (data: SyncData): Indexed => {
  const presetKeys = new Map(
    data.presets.map((preset) => [preset.id, presetKey(preset)])
  );
  const order = data.presetOrdering
    .map((id) => (id < 0 ? id : presetKeys.get(id)))
    .filter((id) => id !== undefined);
  return {
    locations: new Map(
      Object.keys(data.locations)
        .filter((id) => data.locations[id])
        .map((id) => [Number(id), true])
    ),
    categories: new Map(data.trackedCategoryIds.map((id) => [id, true])),
    notes: new Map(data.notes.map((note) => [note.id, note])),
    presets: new Map(
      data.presets.map((preset) => [presetKey(preset), preset])
    ),
    filters: new Map(
      Object.entries(data.categoryFilters).map(([id, visible]) => [
        Number(id),
        visible,
      ])
    ),
    order: [...new Set(order)],
  };
};

// One item at a time: whichever side changed it since `base` wins. If both
// did, an edit wins over a deletion and otherwise this device wins. Without a
// base nothing can be called deleted, so everything is kept.
const mergeMaps = <K, V>(
  base: Map<K, V> | undefined,
  local: Map<K, V>,
  cloud: Map<K, V>,
  same: (a: V, b: V) => boolean = (a, b) => a === b
): Map<K, V> => {
  const merged = new Map<K, V>();
  for (const id of new Set([...local.keys(), ...cloud.keys()])) {
    const known = base?.has(id) ?? false;
    const before = base?.get(id) as V;
    if (local.has(id) && cloud.has(id)) {
      const mine = local.get(id) as V;
      merged.set(
        id,
        known && same(mine, before) ? (cloud.get(id) as V) : mine
      );
      continue;
    }
    const only = (local.has(id) ? local.get(id) : cloud.get(id)) as V;
    if (!known || !same(only, before)) merged.set(id, only);
  }
  return merged;
};

const sameList = <T>(a: T[], b: T[]) =>
  a.length === b.length && a.every((item, i) => item === b[i]);

const mergeOrder = (
  base: Indexed | undefined,
  local: Indexed,
  cloud: Indexed,
  presets: Map<string, Preset>
) => {
  const useLocal = base
    ? !sameList(local.order, base.order)
    : local.order.length > 0;
  const [first, second] = useLocal ? [local, cloud] : [cloud, local];
  return [...new Set([...first.order, ...second.order])].filter(
    (id) => typeof id === "number" || presets.has(id)
  );
};

const toData = (indexed: Indexed): SyncData => {
  // The ids only have to be unique within this copy.
  const ids = new Map([...indexed.presets.keys()].map((key, i) => [key, i + 1]));
  return {
    locations: Object.fromEntries(indexed.locations),
    trackedCategoryIds: [...indexed.categories.keys()],
    presets: [...indexed.presets].map(([key, { title, categories }]) => ({
      id: ids.get(key)!,
      title,
      categories,
    })),
    presetOrdering: indexed.order.map((id) =>
      typeof id === "number" ? id : ids.get(id)!
    ),
    notes: [...indexed.notes.values()],
    categoryFilters: Object.fromEntries(indexed.filters),
  };
};

// The same note can have another id here, for example after an import. Use the
// one from the cloud, which other devices already know.
const adoptNoteIds = ({ notes }: Indexed, cloud: Indexed) => {
  const cloudIds = new Map(
    [...cloud.notes.values()].map((note) => [notePlace(note), note.id])
  );
  for (const [localId, note] of [...notes]) {
    if (cloud.notes.has(localId)) continue;
    const id = cloudIds.get(notePlace(note));
    if (id === undefined || notes.has(id)) continue;
    notes.delete(localId);
    notes.set(id, { ...note, id });
  }
};

// The local copy as it is, for when it takes the place of the one in the cloud.
export const replaceSyncData = (local: SyncData, cloud: SyncData): SyncData => {
  const l = index(local);
  adoptNoteIds(l, index(cloud));
  return toData(l);
};

// Combines the changes of this device and of the cloud since `base`, the copy
// both had the last time they were in sync (null if that is unknown).
export const mergeSyncData = (
  base: SyncData | null,
  local: SyncData,
  cloud: SyncData
): SyncData => {
  const b = base ? index(base) : undefined;
  const l = index(local);
  const c = index(cloud);

  adoptNoteIds(l, c);
  if (b) adoptNoteIds(b, c);

  const presets = mergeMaps(b?.presets, l.presets, c.presets, () => true);
  return toData({
    locations: mergeMaps(b?.locations, l.locations, c.locations),
    categories: mergeMaps(b?.categories, l.categories, c.categories),
    notes: mergeMaps(
      b?.notes,
      l.notes,
      c.notes,
      (x, y) => noteContent(x) === noteContent(y)
    ),
    presets,
    filters: mergeMaps(b?.filters, l.filters, c.filters),
    order: mergeOrder(b, l, c, presets),
  });
};

const missingFrom = <K, V>(
  from: Map<K, V>,
  other: Map<K, V>,
  same: (a: V, b: V) => boolean = () => true
) =>
  [...from.keys()].filter(
    (id) => !other.has(id) || !same(from.get(id) as V, other.get(id) as V)
  );

// Every item as one string, to keep a record of what was deleted.
const itemNames = (data: SyncData) => {
  const { locations, categories, notes, presets } = index(data);
  return new Set([
    ...[...locations.keys()].map((id) => `l${id}`),
    ...[...categories.keys()].map((id) => `c${id}`),
    ...[...notes.keys()].map((id) => `n${id}`),
    ...[...presets.keys()].map((id) => `p${id}`),
  ]);
};

export const updateDeleted = (
  deleted: string[],
  before: SyncData,
  after: SyncData
) => {
  const present = itemNames(after);
  return [...new Set([...deleted, ...itemNames(before)])].filter(
    (name) => !present.has(name)
  );
};

export const withoutDeleted = (data: SyncData, deleted: string[]): SyncData => {
  const names = new Set(deleted);
  return {
    ...data,
    locations: Object.fromEntries(
      Object.entries(data.locations).filter(([id]) => !names.has(`l${id}`))
    ),
    trackedCategoryIds: data.trackedCategoryIds.filter(
      (id) => !names.has(`c${id}`)
    ),
    notes: data.notes.filter((note) => !names.has(`n${note.id}`)),
    presets: data.presets.filter(
      (preset) => !names.has(`p${presetKey(preset)}`)
    ),
  };
};

// Note texts that `after` replaced, added to the ones known already.
export const updateReplacedNotes = (
  known: string[],
  before: SyncData | null,
  after: SyncData
) => {
  const current = new Map(after.notes.map((note) => [note.id, noteContent(note)]));
  const replaced = (before?.notes ?? []).filter(
    (note) => current.has(note.id) && current.get(note.id) !== noteContent(note)
  );
  const present = new Set(current.values());
  return [...new Set([...known, ...replaced.map(noteContent)])]
    .filter((content) => !present.has(content))
    .slice(-200);
};

// An older version uploads its own copy, also of notes edited elsewhere since.
export const withoutReplacedNotes = (
  data: SyncData,
  replaced: string[]
): SyncData => ({
  ...data,
  notes: data.notes.filter((note) => !replaced.includes(noteContent(note))),
});

// Uploads that may still arrive once the one called `settled` is known to have.
export const outstanding = (attempts: SyncAttempt[], settled?: string) =>
  attempts.slice(attempts.findIndex(({ id }) => id === settled) + 1).slice(-3);

// The writes that turn `from` into `to`, leaving everything else untouched: an
// open map keeps using the ids that are already on the device.
export const diffSyncData = (from: SyncData, to: SyncData) => {
  const a = index(from);
  const b = index(to);
  const sameNote = (x: Note, y: Note) => noteContent(x) === noteContent(y);

  const diff = {
    addLocations: missingFrom(b.locations, a.locations),
    removeLocations: missingFrom(a.locations, b.locations),
    addCategories: missingFrom(b.categories, a.categories),
    removeCategories: missingFrom(a.categories, b.categories),
    putNotes: missingFrom(b.notes, a.notes, sameNote).map(
      (id) => b.notes.get(id)!
    ),
    removeNotes: missingFrom(a.notes, b.notes),
    addPresets: missingFrom(b.presets, a.presets).map(
      (key) => b.presets.get(key)!
    ),
    removePresets: from.presets
      .filter((preset) => !b.presets.has(presetKey(preset)))
      .map((preset) => preset.id),
    // Preset keys again, the ids are only known once they are stored.
    order: sameList(a.order, b.order) ? null : b.order,
    filters:
      missingFrom(b.filters, a.filters, Object.is).length +
        missingFrom(a.filters, b.filters).length >
      0
        ? to.categoryFilters
        : null,
  };

  const progress =
    diff.addLocations.length +
      diff.removeLocations.length +
      diff.addCategories.length +
      diff.removeCategories.length +
      diff.putNotes.length +
      diff.removeNotes.length +
      diff.addPresets.length +
      diff.removePresets.length >
    0;

  return { ...diff, progress, any: progress || !!diff.order || !!diff.filters };
};
