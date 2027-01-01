import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// The long limits in the code must not keep the test process alive.
for (const name of ["setTimeout", "setInterval"]) {
  const real = globalThis[name];
  globalThis[name] = (fn, ms, ...args) => {
    const timer = real(fn, ms, ...args);
    if (ms >= 3000) timer.unref();
    return timer;
  };
}

async function loadModule(relativePath, mocks = {}) {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(relativePath, import.meta.url))],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "es2022",
    tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
    plugins: [{
      name: "test-boundaries",
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, (args) => {
          if (args.path in mocks) return { path: args.path, namespace: "mock" };
        });
        builder.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({
          contents: mocks[args.path], loader: "js",
        }));
      },
    }],
  });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);
}

const urls = await loadModule("../src/common/mapgenie/scriptUrl.ts");
const { activateBlockedMapgenieScript } = await loadModule(
  "../src/common/mapgenie/index.ts",
  {
    "@/common/dom": "export const waitForBody = async () => {};",
    "./ads": "export default {};",
    "./page": "export {};",
    "./links": "export {};",
    "./data": "export {};",
  }
);
const { MapPage } = await loadModule("../src/contexts/page/pages/map/index.ts", {
  "../page": "export class Page {}",
  "./ui": "export class UI {}",
  "@/common/client": "export class Client {}",
  "@/common/mapgenie": "export class MapgenieScriptStalledError extends Error {} export const activateBlockedMapgenieScript = async () => true; export const mapDataUtils = {}; export const fixMapLinks = async () => {}; export const getNativeProfiles = () => []; export const getActiveNativeProfileId = () => null;",
  "@/common/object": "export const waitForProperty = async (obj, key) => obj[key];",
  "@/common/mapgenie/mapLoadError": "export const showMapLoadError = () => {}; export const showProMarkersNotice = () => {}; export const showLateDataNotice = () => {};",
  "@/common/mapgenie/mapDataResponse": "export const prepareMapDataResponseOverride = () => {};",
  "@/common/mapgenie/proMarkers": "export const fetchProLocations = async () => [];",
  "@/common/mapgenie/sets": "export const UNLIMITED_SETS = { max_sets: null, max_categories: null };",
  "lazy-get-decorator": "export const LazyGetter = () => () => {};",
});

test("old and hashed scripts are blocked, but their ready URLs are allowed", () => {
  for (const name of ["map", "TarkovQuestToolWidget"]) {
    const rule = new RegExp(urls.getBlockedScriptPattern(name));
    for (const suffix of [".js?id=old", ".f6f9bbcc.js", ".next-build.js?v=2", ".js"]) {
      const src = `https://cdn.mapgenie.io/js/${name}${suffix}`;
      assert.equal(urls.isMapgenieScript(src, name), true, src);
      assert.equal(rule.test(src), true, src);
      const ready = urls.getReadyScriptUrl(src);
      assert.equal(rule.test(ready), false, ready);
      assert.equal(urls.getReadyScriptUrl(ready), ready);
      assert.equal(urls.isMapgenieScript(ready, name), true);
    }
    for (const src of [
      `https://example.com/js/${name}.js`,
      `https://cdn.mapgenie.io/js/${name}.js.map`,
      `https://cdn.mapgenie.io/js/${name}-other.js`,
      `https://cdn.mapgenie.io/js/vendor/${name}.js`,
    ]) {
      assert.equal(urls.isMapgenieScript(src, name), false, src);
      assert.equal(rule.test(src), false, src);
    }
  }
});

test("script activation locates hashed and legacy URLs and preserves query data", async () => {
  globalThis.window = {};
  let inserted;
  for (const suffix of [".f6f9bbcc.js", ".js?id=old"]) {
    const original = `https://cdn.mapgenie.io/js/map${suffix}`;
    globalThis.document = {
      querySelectorAll: () => [{ src: "https://cdn.mapgenie.io/js/vendor.js" }, { src: original }],
      createElement: () => {
        const handlers = {};
        return { handlers, addEventListener: (type, fn) => { handlers[type] = fn; } };
      },
      body: { appendChild: (script) => { inserted = script; script.handlers.load(); } },
    };
    assert.equal(await activateBlockedMapgenieScript("map"), true);
    assert.equal(inserted.src, urls.getReadyScriptUrl(original));
    assert.equal(inserted.async, false);
  }
  // A map that was not blocked is already running, and must not start twice.
  inserted = undefined;
  window.mapManager = {};
  assert.equal(await activateBlockedMapgenieScript("map"), true);
  assert.equal(inserted, undefined);
  delete window.mapManager;
  globalThis.document.querySelectorAll = () => [];
  assert.equal(await activateBlockedMapgenieScript("map"), false);
});

function fixture({ loaded = true, legacy = false } = {}) {
  const listeners = new Map();
  const visual = [];
  const actions = [];
  const saved = { 1: true, 2: true, 3: false, 999: true };
  const state = {
    map: { [legacy ? "locationById" : "locationsById"]: { 1: {}, 2: {}, 3: {} } },
    user: { foundLocations: { 1: true }, foundLocationsCount: 1 },
  };
  const map = {
    loaded: () => loaded,
    on: (event, fn) => { listeners.set(event, fn); },
    off: (event) => { listeners.delete(event); },
  };
  globalThis.logger = { log() {}, warn() {} };
  globalThis.window = {
    setTimeout, clearTimeout,
    user: { locations: saved },
    mapData: { locations: [] },
    mapManager: { map, setLocationFound: (id, found) => visual.push([id, found]), updateFoundLocationsStyle() {} },
    store: {
      getState: () => state,
      dispatch: (action) => {
        actions.push(action);
        for (const id of action.meta.locationIds) {
          state.user.foundLocations[id] = true;
          state.user.foundLocationsCount++;
        }
      },
    },
  };
  return { page: new MapPage(), state, saved, visual, actions, listeners };
}

test("restore styles for all saved markers without double counting or cross-map leakage", async () => {
  for (const legacy of [false, true]) {
    const f = fixture({ legacy });
    await f.page.syncSavedLocationsToMap();
    assert.deepEqual(f.visual, [[1, true], [2, true]]);
    assert.deepEqual(f.actions[0].meta.locationIds, [2]);
    assert.equal(f.state.user.foundLocationsCount, 2);
    await f.page.syncSavedLocationsToMap();
    assert.equal(f.actions.length, 1);
    assert.equal(f.state.user.foundLocationsCount, 2);
    assert.deepEqual(f.saved, { 1: true, 2: true, 3: false, 999: true });
  }
});

test("restoration waits for map load and removes its listeners", async () => {
  const f = fixture({ loaded: false });
  const pending = f.page.syncSavedLocationsToMap();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.visual.length, 0);
  assert.equal(f.actions.length, 0);
  f.listeners.get("load")();
  await pending;
  assert.deepEqual(f.visual, [[1, true], [2, true]]);
  assert.equal(f.listeners.size, 0);
});

test("style timeout removes listeners and leaves stored data unchanged", async () => {
  const f = fixture({ loaded: false });
  await assert.rejects(f.page.waitForMapStyle(5), /timed out/);
  assert.equal(f.listeners.size, 0);
  assert.equal(f.actions.length, 0);
  assert.deepEqual(f.saved, { 1: true, 2: true, 3: false, 999: true });
});

test("late map data restores saved and imported records after each page reload", async () => {
  for (const legacy of [false, true]) {
    for (let reload = 0; reload < 2; reload++) {
      const f = fixture({ loaded: false, legacy });
      const saved = { locations: { 1: true, 2: true, 3: false, 999: true },
        notes: [], presets: [], trackedCategoryIds: [] };
      const original = structuredClone(saved);
      window.mapData.map = { id: 10 };
      window.mapData.categories = {};
      f.state.map = {};
      f.state.user.foundLocations = {};
      f.state.user.foundLocationsCount = 0;
      f.page.client = { migrate: async () => {}, getData: async () => structuredClone(saved) };
      await f.page.loadUserData();
      assert.deepEqual(window.user.locations, {});
      f.page.lockProData();
      f.state.user.foundLocations = window.user.locations;
      const pending = f.page.syncSavedLocationsToMap();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(f.actions.length, 0);
      f.state.map[legacy ? "locationById" : "locationsById"] = { 1: {}, 2: {}, 3: {} };
      window.mapManager.map.loaded = () => true;
      f.listeners.get("load")();
      await pending;
      assert.deepEqual(f.visual, [[1, true], [2, true]]);
      assert.deepEqual(window.user.locations, { 1: true, 2: true });
      assert.equal(f.state.user.foundLocationsCount, 2);
      await f.page.syncSavedLocationsToMap();
      assert.equal(f.state.user.foundLocationsCount, 2);
      assert.deepEqual(saved, original);
    }
  }
});

test("an explicitly empty runtime map does not restore stale page markers", async () => {
  const f = fixture();
  window.mapData.locations = [{ id: 1 }, { id: 2 }];
  f.state.map.locationsById = {};
  await f.page.syncSavedLocationsToMap();
  assert.deepEqual(f.visual, []);
  assert.deepEqual(f.actions, []);
});

// Issue 102: on a slow connection the saved data missed the 5 s limit, and the
// missing values were locked as undefined, which crashed the whole page.
test("saved data that arrives after the boot limit does not crash the page", async () => {
  const f = fixture();
  window.user.locations = undefined;
  window.user.trackedCategoryIds = undefined;
  window.mapData.map = { id: 10 };
  window.mapData.categories = {};
  delete window.mapData.notes;
  delete window.mapData.presets;
  f.state.map.locationsById = { 1: {}, 2: {}, 3: {} };
  f.state.user.foundLocations = {};
  f.page.savedLocationsForRestore = undefined;

  let arrive, adopted;
  f.page.client = {
    migrate: async () => {},
    waitForLateData: async () => false,
    adoptAccountSets: async (sets) => { adopted = sets; return []; },
    getData: () => new Promise((resolve) => {
      arrive = () => resolve({ locations: { 1: true, 2: true }, notes: [], presets: [], sets: [], trackedCategoryIds: [] });
    }),
  };
  f.page.userDataLoading = f.page.loadUserData();
  f.page.userDataLate = true;
  await new Promise((resolve) => setImmediate(resolve));

  f.page.lockProData();
  assert.deepEqual(window.user.locations, {});
  assert.deepEqual(window.user.trackedCategoryIds, []);
  assert.deepEqual(window.mapData.notes, []);
  assert.deepEqual(window.mapData.presets, []);

  // MapGenie fills in the sets of the account while it starts.
  const accountSets = [{ id: 900, title: "Tracking", category_ids: [1] }];
  window.user.sets = accountSets;
  assert.deepEqual(window.user.sets, []);

  await f.page.restoreSavedLocations();
  assert.deepEqual(f.visual, []);

  // Marked by the user while the saved data was still on its way.
  window.user.locations[3] = true;
  arrive();
  await f.page.userDataLoading;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(f.visual, [[1, true], [2, true]]);
  assert.deepEqual(window.user.locations, { 1: true, 2: true, 3: true });
  assert.deepEqual(adopted, accountSets);
});
