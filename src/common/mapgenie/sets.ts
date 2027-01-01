// In November 2026 MapGenie replaced both presets and tracked categories with
// "sets": a title with a list of categories. That is what a preset already was,
// so sets are kept in the preset storage. Saves, exports and the cloud copy stay
// the same, and the presets people had show up as sets.

type StoredPreset = Omit<MG.Preset, "order">;

// Where the categories tracked before sets existed end up.
export const TRACKED_SET_TITLE = "Tracked Categories";

export const UNLIMITED_SETS: MG.SetLimits = {
  max_sets: null,
  max_categories: null,
};

export const asSet = ({
  id,
  title,
  categories,
}: Pick<StoredPreset, "id" | "title" | "categories">): MG.CategorySet => ({
  id,
  title,
  category_ids: [...categories],
  heatmap_ids: [],
  is_default: false,
});

export const asSets = (
  presets: StoredPreset[],
  ordering: number[]
): MG.CategorySet[] => {
  const place = new Map(ordering.map((id, i) => [id, i]));
  const placeOf = (id: number) => place.get(id) ?? ordering.length;
  return [...presets]
    .sort((a, b) => placeOf(a.id) - placeOf(b.id))
    .map(asSet);
};

// Another device may have copied this set before and added to it since.
export const includesSet = (
  sets: Pick<StoredPreset, "title" | "categories">[],
  { title, categories }: Pick<StoredPreset, "title" | "categories">
) =>
  sets.some(
    (set) =>
      set.title === title &&
      categories.every((id) => set.categories.includes(id))
  );

// What can be stored of the sets that MapGenie itself keeps for the account.
export const getAccountPresets = (
  sets: MG.CategorySet[] | null | undefined
): { title: string; categories: number[] }[] =>
  (Array.isArray(sets) ? sets : [])
    .filter((set) => !set.is_default && set.category_ids?.length > 0)
    .map((set) => ({ title: set.title, categories: [...set.category_ids] }));
