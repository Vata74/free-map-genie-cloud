import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Retry timers must not keep the test process alive.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const timer = realSetTimeout(fn, ms, ...args);
  if (ms >= 3000) timer.unref();
  return timer;
};
globalThis.logger = { log() {}, warn() {}, error() {}, debug() {} };

const mocks = {
  "firebase/firestore": `
    export const getFirestore = () => ({});
    export const doc = (_db, ...path) => path.join("/");
    export const getDoc = (ref) => globalThis.cloud.getDoc(ref);
    export const setDoc = (ref, data) => globalThis.cloud.setDoc(ref, data);
    export const serverTimestamp = () => 0;`,
  "@/common/firebase/app": "export const getFirebaseApp = () => ({});",
  "@/common/firebase/auth": `
    export const waitForAuthReady = () => globalThis.cloud.auth();
    export const signIn = async (uid) => ({ uid });
    export const signUp = signIn, signInWithGoogle = signIn, signOutUser = signIn;`,
};
const load = async (path) => {
  const result = await build({
  entryPoints: [fileURLToPath(new URL(path, import.meta.url))],
  bundle: true, write: false, format: "esm", platform: "node", target: "es2022",
  plugins: [{
    name: "mocks",
    setup(b) {
      b.onResolve({ filter: /.*/ }, (a) => a.path in mocks ? { path: a.path, namespace: "mock" } : undefined);
      b.onLoad({ filter: /.*/, namespace: "mock" }, (a) => ({ contents: mocks[a.path], loader: "js" }));
    },
  }],
});
  return import(
    `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
  );
};
const { CloudSync } = await load("../src/common/storage/cloud/sync.ts");
const { findMissing, normalizeUserData } = await load("../src/common/storage/cloud/merge.ts");

const never = () => new Promise(() => {});
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const data = (ids = []) => ({
  locations: Object.fromEntries(ids.map((id) => [id, true])),
  trackedCategoryIds: [], presets: [], presetOrdering: [], notes: [],
});
const ids = (value) => Object.keys(value.locations).map(Number);
// Plain objects, as they arrive after crossing the extension messaging.
const key = { userId: 1, gameId: 2 };
const snapshot = (value) => ({ exists: () => value !== null, data: () => structuredClone(value) });

// A fake cloud shared by any number of devices, tabs or reloads.
const makeCloud = (docs = {}) => {
  const cloud = {
    docs, writes: 0,
    auth: async () => ({ uid: "u" }),
    getDoc: async (ref) => snapshot(cloud.docs[ref] ?? null),
    setDoc: async (ref, value) => { cloud.writes++; cloud.docs[ref] = structuredClone(value); },
  };
  globalThis.cloud = cloud;
  return cloud;
};
const ref = (uid = "u") => `users/${uid}/profiles/1/games/2`;

// `storage` survives a reload, like the browser's own storage.
const makeDevice = (local = data()) => {
  const values = new Map();
  globalThis.localStorage = {
    get length() { return values.size; },
    key: (index) => [...values.keys()][index] ?? null,
    getItem: (name) => values.get(name) ?? null,
    setItem: (name, value) => { values.set(name, value); },
    removeItem: (name) => { values.delete(name); },
  };
  return { local, filters: {} };
};
const open = (device) =>
  new CloudSync(
    async () => structuredClone(device.local),
    async () => device.filters,
    async (_key, cloud, filters) => {
      const missing = findMissing(cloud, device.local);
      for (const id of missing.locations) device.local.locations[id] = true;
      device.local.notes.push(...missing.notes);
      device.local.presets.push(...missing.presets);
      device.filters = { ...filters, ...device.filters };
      return missing.locations.length + missing.notes.length + missing.presets.length > 0;
    }
  );

test("an unreachable cloud never holds the local data for more than 3 s", async () => {
  for (const auth of [never, async () => ({ uid: "u" })]) {
    makeCloud();
    Object.assign(globalThis.cloud, { auth, getDoc: never });
    const sync = open(makeDevice());
    const start = Date.now();
    await sync.pullIfNeeded(key);
    assert.ok(Date.now() - start < 3000);
  }
});

test("local data does not wait for the cloud at all", async () => {
  Object.assign(makeCloud(), { auth: never, getDoc: never });
  const start = Date.now();
  await open(makeDevice(data([1]))).pullIfNeeded(key);
  assert.ok(Date.now() - start < 200);
});

test("a new device gets its cloud copy", async () => {
  makeCloud({ [ref()]: { ...data([7, 8]), categoryFilters: { 5: false } } });
  const device = makeDevice();
  await open(device).pullIfNeeded(key);
  assert.deepEqual(ids(device.local), [7, 8]);
  assert.deepEqual(device.filters, { 5: false });
});

test("marking something after a failed pull does not overwrite the cloud", async () => {
  for (const reload of [false, true]) {
    const cloud = makeCloud({ [ref()]: data([1, 2, 3]) });
    const device = makeDevice();
    const online = cloud.getDoc;
    cloud.getDoc = async () => { throw new Error("offline"); };
    let sync = open(device);
    await sync.pullIfNeeded(key);
    device.local.locations[9] = true;
    await sync.push(key);
    assert.equal(cloud.writes, 0);

    cloud.getDoc = online;
    if (reload) sync = open(device);
    await sync.push(key);
    assert.deepEqual(ids(cloud.docs[ref()]), [1, 2, 3, 9]);
    assert.deepEqual(ids(device.local), [1, 2, 3, 9]);
  }
});

test("a push that did not reach the cloud is scheduled again", async () => {
  makeCloud().getDoc = async () => { throw new Error("offline"); };
  const sync = open(makeDevice(data([1])));
  await sync.push(key);
  assert.equal(sync.pushTimers.size, 1);
});

test("a late cloud copy is merged, and the page is told about it", async () => {
  const cloud = makeCloud();
  let answer;
  cloud.getDoc = () => new Promise((resolve) => { answer = () => resolve(snapshot(data([7]))); });
  const device = makeDevice();
  const sync = open(device);
  await sync.pullIfNeeded(key);
  device.local.locations[1] = true;
  const push = sync.push(key);
  const late = sync.waitForLateData(key);
  await tick();
  assert.equal(cloud.writes, 0);
  answer();
  await push;
  assert.equal(await late, true);
  assert.deepEqual(ids(cloud.docs[ref()]), [1, 7]);
});

test("two tabs pulling at once do not duplicate notes or presets", async () => {
  const note = { id: "n", map_id: 1, latitude: 1, longitude: 2, created_at: "x", title: "t" };
  makeCloud({ [ref()]: { ...data(), notes: [note], presets: [{ id: 1, title: "p", categories: [2, 1] }] } });
  const device = makeDevice();
  await Promise.all([open(device).pullIfNeeded(key), open(device).pullIfNeeded(key)]);
  assert.equal(device.local.notes.length, 1);
  assert.equal(device.local.presets.length, 1);
});

test("an import or a clear during a pull replaces the cloud copy", async () => {
  for (const imported of [[1], []]) {
    const cloud = makeCloud({ [ref()]: data([7, 8]) });
    let answer;
    cloud.getDoc = () => new Promise((resolve) => { answer = () => resolve(snapshot(data([7, 8]))); });
    const device = makeDevice();
    const sync = open(device);
    const pull = sync.pullIfNeeded(key);
    await tick();
    await sync.replace([key], async () => { device.local = data(imported); });
    answer();
    await pull;
    await tick();
    assert.deepEqual(ids(device.local), imported);
    assert.deepEqual(ids(cloud.docs[ref()]), imported);
  }
});

test("a failed import leaves the cloud copy alone", async () => {
  const cloud = makeCloud({ [ref()]: data([7]) });
  const device = makeDevice();
  const sync = open(device);
  await assert.rejects(sync.replace([key], async () => { throw new Error("bad file"); }));
  await sync.pullIfNeeded(key);
  await sync.push(key);
  assert.deepEqual(ids(cloud.docs[ref()]), [7]);
});

test("deleting everything stays deleted when the page reloads before the upload", async () => {
  const cloud = makeCloud();
  const device = makeDevice(data([1]));
  let sync = open(device);
  await sync.push(key);
  assert.deepEqual(ids(cloud.docs[ref()]), [1]);

  device.local = data();
  sync.noteChange(key, "locations", [1], false);
  sync.schedulePush(key);
  sync = open(device);
  await sync.pullIfNeeded(key);
  assert.deepEqual(ids(device.local), []);
  await sync.push(key);
  assert.deepEqual(ids(cloud.docs[ref()]), []);
});

test("an empty device still receives what another device saved later", async () => {
  const cloud = makeCloud({ [ref()]: data() });
  const device = makeDevice();
  await open(device).pullIfNeeded(key);
  cloud.docs[ref()] = data([4]);
  await open(device).pullIfNeeded(key);
  assert.deepEqual(ids(device.local), [4]);
});

test("signing in combines the account's progress with this device", async () => {
  const cloud = makeCloud({ [ref("b")]: data([1, 2]) });
  const device = makeDevice(data([9]));
  const sync = open(device);
  await sync.push(key);
  await sync.signIn("b");
  await sync.pushNow(key);
  assert.deepEqual(ids(cloud.docs[ref("b")]), [1, 2, 9]);
});

test("an answer for the previous account is dropped", async () => {
  const cloud = makeCloud();
  let answer;
  cloud.getDoc = (path) => path === ref("b")
    ? Promise.resolve(snapshot(null))
    : new Promise((resolve) => { answer = () => resolve(snapshot(data([7]))); });
  const device = makeDevice();
  const sync = open(device);
  const pull = sync.pullIfNeeded(key);
  await tick();
  await sync.signIn("b");
  device.local.locations[1] = true;
  await sync.pushNow(key);
  answer();
  await pull;
  assert.deepEqual(ids(device.local), [1]);
  assert.deepEqual(ids(cloud.docs[ref("b")]), [1]);
});

test("a change made during an upload is still marked as pending", async () => {
  const cloud = makeCloud();
  const device = makeDevice(data([1]));
  const sync = open(device);
  await sync.push(key);
  cloud.setDoc = async () => { sync.schedulePush(key); };
  await sync.push(key);
  assert.equal(sync.getState(key), "dirty");
});

test("a cloud copy with missing fields is still restored", async () => {
  makeCloud({ [ref()]: { locations: { 1: true } } });
  const device = makeDevice();
  await open(device).pullIfNeeded(key);
  assert.deepEqual(ids(device.local), [1]);
  assert.deepEqual(normalizeUserData({}).notes, []);
});

test("each game is synced on its own", async () => {
  const cloud = makeCloud({ [ref()]: data([1]), "users/u/profiles/1/games/3": data([5]) });
  const locals = { 2: data(), 3: data() };
  makeDevice();
  const sync = new CloudSync(
    async (k) => structuredClone(locals[k.gameId]),
    async () => ({}),
    async (k, value) => { Object.assign(locals[k.gameId].locations, value.locations); return true; }
  );
  await sync.pullIfNeeded({ userId: 1, gameId: 2 });
  await sync.pullIfNeeded({ userId: 1, gameId: 3 });
  assert.deepEqual(ids(locals[2]), [1]);
  assert.deepEqual(ids(locals[3]), [5]);
  sync.schedulePush({ userId: 1, gameId: 2 });
  sync.schedulePush({ userId: 1, gameId: 3 });
  assert.equal(sync.pushTimers.size, 2);
  assert.equal(cloud.writes, 0);
});

test("unmarking while the cloud is pending is not undone by the merge", async () => {
  const cloud = makeCloud({ [ref()]: data([7, 8]) });
  const online = cloud.getDoc;
  cloud.getDoc = async () => { throw new Error("offline"); };
  const device = makeDevice();
  let sync = open(device);
  await sync.pullIfNeeded(key);
  sync.noteChange(key, "locations", [7, 8], true);
  sync.noteChange(key, "locations", [7], false);
  device.local.locations[9] = true;
  cloud.getDoc = online;
  sync = open(device);
  await sync.push(key);
  assert.deepEqual(ids(cloud.docs[ref()]), [8, 9]);
});

const offline = async () => { throw new Error("offline"); };

test("a device that opened a game empty does not overwrite later progress", async () => {
  const cloud = makeCloud();
  const online = cloud.getDoc;
  const device = makeDevice();
  let sync = open(device);
  await sync.pullIfNeeded(key);
  cloud.docs[ref()] = data([1, 2, 3]);

  for (const reload of [true, false]) {
    if (reload) sync = open(device);
    cloud.getDoc = offline;
    await sync.pullIfNeeded(key);
    device.local.locations[9] = true;
    sync.schedulePush(key);
    cloud.getDoc = online;
    await sync.push(key);
    assert.deepEqual(ids(cloud.docs[ref()]), [1, 2, 3, 9]);
  }
});

test("a lost local database is restored, not uploaded as empty", async () => {
  const cloud = makeCloud();
  const device = makeDevice(data([1]));
  let sync = open(device);
  await sync.push(key);
  device.local.locations[2] = true;
  sync.schedulePush(key);
  device.local = data();
  sync = open(device);
  await sync.pullIfNeeded(key);
  await sync.push(key);
  assert.deepEqual(ids(device.local), [1]);
  assert.deepEqual(ids(cloud.docs[ref()]), [1]);
});

test("coming back to an account merges what other devices added", async () => {
  const cloud = makeCloud();
  const device = makeDevice(data([1]));
  const sync = open(device);
  await sync.signIn("a");
  await sync.pushNow(key);
  await sync.signIn("b");
  cloud.docs[ref("a")] = data([1, 2, 3]);
  device.local.locations[9] = true;
  await sync.signIn("a");
  await sync.pushNow(key);
  assert.deepEqual(ids(cloud.docs[ref("a")]), [1, 2, 3, 9]);
});

test("the late data notice is not repeated on the next load", async () => {
  const cloud = makeCloud();
  let answer;
  cloud.getDoc = () => new Promise((resolve) => { answer = () => resolve(snapshot(data([7]))); });
  const device = makeDevice();
  const sync = open(device);
  await sync.pullIfNeeded(key);
  answer();
  assert.equal(await sync.waitForLateData(key), true);
  await sync.pullIfNeeded(key);
  assert.equal(await sync.waitForLateData(key), false);
});
