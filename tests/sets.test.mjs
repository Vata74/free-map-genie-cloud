import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

globalThis.logger = { log() {}, warn() {}, error() {}, debug() {} };

const result = await build({
  entryPoints: [fileURLToPath(new URL("../src/common/client.ts", import.meta.url))],
  bundle: true, write: false, format: "esm", platform: "node", target: "es2022",
  plugins: [{
    name: "mocks",
    setup(b) {
      b.onResolve({ filter: /^@\/services\// }, (a) => ({ path: a.path, namespace: "mock" }));
      b.onLoad({ filter: /.*/, namespace: "mock" }, (a) => ({
        contents: a.path.includes("backend")
          ? "export default { use: () => globalThis.backend };"
          : "export default { use: () => ({ fetchGame: async () => ({ maps: [{ id: 1 }, { id: 2 }] }) }), provide() {} };",
        loader: "js",
      }));
    },
  }],
});
const { Client } = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
);

const set = (id, title, category_ids, more = {}) => ({ id, title, category_ids, heatmap_ids: [], is_default: false, ...more });

const setup = async ({ sets = [], userId = 7, presets = [], presetOrdering = [], mapData, early } = {}) => {
  const calls = [], saved = new Map();
  let handler, next = 50;
  globalThis.backend = {
    addPreset: async (_key, preset, order) => { calls.push(["add", preset, order]); return { ...preset, id: next++, order: order.length }; },
    addAccountSets: async (_key, list) => { calls.push(["account", list]); return early ? null : list.map((s) => set(next++, s.title, s.categories)); },
    updateSet: async (_key, current, change) => { calls.push(["update", current.id, change]); return current; },
    deleteSet: async (_key, current) => { calls.push(["delete", current.id]); },
    reorderPresets: async (_key, ids) => { calls.push(["reorder", ids]); },
    getData: async () => ({ locations: {}, trackedCategoryIds: [], notes: [], presets, presetOrdering }),
    importAccountData: async (_key, data) => { calls.push(["import", data.sets]); },
  };
  globalThis.window = {
    setTimeout, clearTimeout,
    location: { origin: "https://mapgenie.io" },
    localStorage: { getItem: (k) => saved.get(k) ?? null, setItem: (k, v) => saved.set(k, v) },
    user: { id: userId, realId: 7 }, game: { id: 268 }, mapData: { map: { id: 1, game_id: 268 }, presets: [] },
    store: { getState: () => ({ user: { sets } }) },
    axios: {
      interceptors: { request: { use: (fn) => { handler = fn; } } },
      get: async () => ({ data: mapData }),
    },
  };
  const client = new Client();
  client.loginFromMap();
  await client.installInterceptor();
  const send = async (method, url, data) => {
    const config = await handler({ method, url, data });
    return config.adapter ? (await config.adapter()).data : "sent to MapGenie";
  };
  return { client, calls, send };
};

test("everything done with sets is saved here and not on MapGenie's servers", async () => {
  const sets = [set(1, "a", [1, 2]), set(2, "b", [])];
  const { calls, send } = await setup({ sets });
  assert.deepEqual(await send("post", "/api/v1/user/games/268/sets", { title: "c", category_ids: [1, 2, 3] }), set(50, "c", [1, 2, 3]));
  await send("put", "/api/v1/user/sets/2", { title: "B" });
  await send("post", "/api/v1/user/sets/1/categories", { category_ids: [3, 4] });
  await send("delete", "/api/v1/user/sets/1/categories/2");
  assert.deepEqual(await send("post", "/api/v1/user/games/268/sets/reorder", { ids: [2, 1] }), [sets[1], sets[0]]);
  assert.equal(await send("delete", "/api/v1/user/sets/1"), undefined);
  await assert.rejects(send("post", "/api/v1/user/sets/1/heatmaps", { heatmap_ids: [1] }));
  await assert.rejects(send("delete", "/api/v1/user/sets/1/heatmaps/1"));
  assert.deepEqual(calls, [
    ["add", { title: "c", categories: [1, 2, 3] }, [1, 2]],
    ["update", 2, { title: "B" }],
    ["update", 1, { add: [3, 4] }],
    ["update", 1, { remove: [2] }],
    ["reorder", [2, 1]],
    ["delete", 1],
  ]);
});

test("switching to a profile of MapGenie's own opens the page again", async () => {
  const { send } = await setup();
  const state = { user: { sets: [], activeProfileId: null } };
  let notify, reloads = 0;
  Object.assign(window.localStorage, { removeItem() {} });
  globalThis.localStorage = window.localStorage;
  window.location.reload = () => { reloads++; };
  window.store = { getState: () => state, subscribe: (fn) => { notify = fn; return () => {}; } };
  assert.equal(await send("post", "/api/v1/user/games/268/profiles/active", { profile_id: 31 }), "sent to MapGenie");
  notify();
  assert.equal(reloads, 0);
  state.user.activeProfileId = 31;
  notify();
  assert.equal(reloads, 1);
});

test("saved presets show up as sets, in their order", async () => {
  const { client } = await setup({
    presets: [1, 2, 3].map((id) => ({ id, title: `p${id}`, categories: [id] })),
    presetOrdering: [3, -9, 1],
  });
  const data = await client.getData();
  assert.deepEqual(data.sets, [set(3, "p3", [3]), set(1, "p1", [1]), set(2, "p2", [2])]);
});

test("the sets kept on MapGenie's servers are copied once, and only to that account", async () => {
  const account = [set(900, "Tracking", [1, 2]), set(901, "a", [5]), set(902, "empty", []), set(903, "theirs", [1], { is_default: true })];
  const { client, calls } = await setup();
  assert.deepEqual(await client.adoptAccountSets(undefined), []);
  assert.deepEqual(await client.adoptAccountSets(account), [set(50, "Tracking", [1, 2]), set(51, "a", [5])]);
  assert.deepEqual(await client.adoptAccountSets(account), []);
  assert.equal(calls.length, 1);

  // Without an answer from the cloud yet, it is tried again next time.
  const offline = await setup({ early: true });
  for (let i = 0; i < 2; i++) assert.deepEqual(await offline.client.adoptAccountSets(account), []);
  assert.equal(offline.calls.length, 2);

  const guest = await setup({ userId: -1 });
  assert.deepEqual(await guest.client.adoptAccountSets(account), []);
  assert.equal(guest.calls.length, 0);
});

test("importing from the MapGenie account brings its sets once", async () => {
  const { client, calls } = await setup({ mapData: { locations: {}, sets: [set(900, "Tracking", [1, 2])] } });
  await client.importFromMapgenieAccount();
  assert.deepEqual(calls, [["import", [{ title: "Tracking", categories: [1, 2] }]]]);
});
