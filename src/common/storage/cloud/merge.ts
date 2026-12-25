import { createEmptyUserData, type UserData } from "../format";

const noteKey = (note: UserData["notes"][number]) =>
  [note.map_id, note.latitude, note.longitude, note.created_at].join("|");

const presetKey = (preset: UserData["presets"][number]) =>
  JSON.stringify([preset.title, [...preset.categories].sort((a, b) => a - b)]);

// Older copies can lack a field, which must not make the rest unreadable.
export const normalizeUserData = (data: Partial<UserData>): UserData => {
  const empty = createEmptyUserData();
  return {
    locations: data.locations ?? empty.locations,
    trackedCategoryIds: data.trackedCategoryIds ?? empty.trackedCategoryIds,
    presets: data.presets ?? empty.presets,
    presetOrdering: data.presetOrdering ?? empty.presetOrdering,
    notes: data.notes ?? empty.notes,
  };
};

// What the cloud has and this device doesn't. Ids are not comparable between
// devices (imports hand out new ones), so notes and presets are also matched
// by content. Nothing that is already on the device is changed or renumbered:
// an open map keeps using those ids.
export const findMissing = (cloud: UserData, local: UserData) => {
  const noteIds = new Set(local.notes.map((note) => note.id));
  const noteKeys = new Set(local.notes.map(noteKey));
  const localPresets = new Map(
    local.presets.map((preset) => [presetKey(preset), preset.id])
  );

  // Cloud preset id -> the id of the same preset on this device.
  const presetIds = new Map<number, number>();
  const presets = cloud.presets.filter((preset) => {
    const existing = localPresets.get(presetKey(preset));
    if (existing === undefined) return true;
    presetIds.set(preset.id, existing);
    return false;
  });

  return {
    locations: Object.keys(cloud.locations)
      .filter((id) => cloud.locations[id] && !local.locations[id])
      .map(Number),
    trackedCategoryIds: cloud.trackedCategoryIds.filter(
      (id) => !local.trackedCategoryIds.includes(id)
    ),
    notes: cloud.notes.filter(
      (note) => !noteIds.has(note.id) && !noteKeys.has(noteKey(note))
    ),
    presets,
    presetIds,
  };
};
