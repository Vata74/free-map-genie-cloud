import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Debounce and retry timers must not keep the test process alive, or run into
// the cloud of a later test.
const realSetTimeout = globalThis.setTimeout;
const longTimers = [];
globalThis.setTimeout = (fn, ms, ...args) => {
  const timer = realSetTimeout(fn, ms, ...args);
  if (ms >= 3000) longTimers.push(timer.unref());
  return timer;
};
globalThis.logger = { log() {}, warn() {}, error() {}, debug() {} };

const mocks = {
  "firebase/firestore": `
    export const getFirestore = () => ({});
    export const doc = (_db, ...path) => path.join("/");
    export const runTransaction = (_db, update) => globalThis.cloud.transaction(update);
    export const serverTimestamp = () => 0;`,
  "@/common/firebase/app": "export const getFirebaseApp = () => ({});",
  "@/common/firebase/auth": `
    export const onUserChange = (callback) => globalThis.cloud.watchers.push(globalThis.inContext(callback));
    export const waitForAuthReady = () => globalThis.cloud.auth();
    export const signIn = async (uid) => ({ uid });
    export const signUp = signIn, signInWithGoogle = signIn, signOutUser = async () => ({ uid: "anonymous" });`,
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
const { mergeSyncData, diffSyncData, normalizeSyncData, isEmpty, presetKey, outstanding, updateReplacedNotes } =
  await load("../src/common/storage/cloud/merge.ts");

const never = () => new Promise(() => {});
const offline = async () => { throw new Error("offline"); };
const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));
const data = (ids = [], more = {}) => normalizeSyncData({
  locations: Object.fromEntries(ids.map((id) => [id, true])), ...more,
});
const ids = (value) => Object.keys(value.locations).map(Number);
const titles = (list) => list.map((item) => item.title).sort();
const note = (id, title = id, more = {}) => ({
  id, title, description: "", color: null, category: null, map_id: 1, user_id: 1,
  latitude: 1, longitude: 1, created_at: id, ...more,
});
// Plain objects, as they arrive after crossing the extension messaging.
const key = { userId: 1, gameId: 2 };
const ref = (uid = "u", gameId = 2) => `users/${uid}/profiles/1/games/${gameId}`;
const current = (value) => ({ ...value, lineage: "L" });

// A fake Firestore shared by all devices. Like the real one, a transaction
// starts over if the document changed since it was read.
const makeCloud = (docs = {}) => {
  longTimers.splice(0).forEach(clearTimeout);
  const cloud = {
    docs, watchers: [], writes: 0, versions: {},
    auth: async () => ({ uid: "u" }),
    transaction: async (update) => {
      for (let attempt = 0; attempt < 10; attempt++) {
        const reads = {}, writes = {};
        const result = await update({
          get: async (path) => {
            await new Promise(setImmediate);
            reads[path] = cloud.versions[path] ?? 0;
            const value = cloud.docs[path];
            return { exists: () => !!value, data: () => structuredClone(value) };
          },
          set: (path, value) => { writes[path] = structuredClone(value); },
        });
        await new Promise(setImmediate);
        if (Object.keys(reads).some((path) => (cloud.versions[path] ?? 0) !== reads[path])) continue;
        for (const [path, value] of Object.entries(writes)) {
          cloud.docs[path] = value;
          cloud.versions[path] = (cloud.versions[path] ?? 0) + 1;
          cloud.writes++;
        }
        return result;
      }
      throw new Error("too much contention");
    },
  };
  globalThis.cloud = cloud;
  return cloud;
};

// Stands in for DexieDatabase. `values` and `games` survive a reload.
const makeDevice = (local = data()) => {
  const device = {
    values: new Map(), games: new Map([["2", { local: structuredClone(local), row: null }]]),
    nextPreset: 1,
    game: (k = key) => {
      if (!device.games.has(String(k.gameId))) device.games.set(String(k.gameId), { local: data(), row: null });
      return device.games.get(String(k.gameId));
    },
    get local() { return device.game().local; },
    set local(value) { device.game().local = value; },
  };
  return device;
};
const apply = (device, local, to) => {
  const diff = diffSyncData(local, to);
  for (const id of diff.removeLocations) delete local.locations[id];
  for (const id of diff.addLocations) local.locations[id] = true;
  local.trackedCategoryIds = local.trackedCategoryIds
    .filter((id) => !diff.removeCategories.includes(id)).concat(diff.addCategories);
  local.notes = local.notes
    .filter((n) => !diff.removeNotes.includes(n.id) && !diff.putNotes.some((p) => p.id === n.id))
    .concat(diff.putNotes);
  local.presets = local.presets.filter((p) => !diff.removePresets.includes(p.id));
  for (const p of diff.addPresets) local.presets.push({ ...p, id: 100 + device.nextPreset++ });
  if (diff.order) {
    const byKey = new Map(local.presets.map((p) => [presetKey(p), p.id]));
    local.presetOrdering = diff.order.map((id) => typeof id === "number" ? id : byKey.get(id));
  }
  if (diff.filters) local.categoryFilters = diff.filters;
  return diff.progress;
};
let revs = 0;
const newRev = () => `r${++revs}`;
const storageOf = (device) => ({
  isEmpty: async (k) => isEmpty(device.game(k).local),
  read: async (k, session) => {
    const { local, row } = device.game(k);
    const known = row?.session === session ? row : null;
    return structuredClone({
      local, rev: row?.rev ?? null, base: known?.base ?? null, lineage: known?.lineage ?? null,
      attempts: known?.attempts ?? [], replacedNotes: known?.replacedNotes ?? [], replaced: known?.token ?? null,
    });
  },
  beginUpload: async (k, session, start, attempt, arrived) => {
    const game = device.game(k);
    if ((game.row?.rev ?? null) !== start.rev) return false;
    const known = game.row?.session === session ? game.row : { attempts: [], token: null };
    const rev = newRev();
    game.row = {
      session, rev, base: start.base, lineage: start.lineage, replacedNotes: start.replacedNotes, token: known.token,
      attempts: [
        ...known.attempts.filter(({ id }) => id === arrived), ...outstanding(known.attempts, arrived), structuredClone(attempt),
      ],
    };
    start.rev = rev;
    return true;
  },
  finish: async (k, session, start, synced, settled) => {
    const game = device.game(k);
    if ((game.row?.rev ?? null) !== start.rev) return null;
    const changed = apply(device, game.local, mergeSyncData(start.local, game.local, synced.local));
    const attempts = game.row?.session === session ? outstanding(game.row.attempts, settled) : [];
    game.row = { session, rev: newRev(), base: structuredClone(synced.base), lineage: synced.lineage, attempts, token: null,
      replacedNotes: updateReplacedNotes(start.replacedNotes, start.base, synced.base) };
    return changed;
  },
  replace: async (keys, session, write) => {
    await write();
    for (const k of keys) device.game(k).row = { session, rev: newRev(), base: null, lineage: null, attempts: [], replacedNotes: [], token: newRev() };
  },
});
// Everything a device does, also at the same time as others, sees its own
// localStorage.
const active = new AsyncLocalStorage();
globalThis.inContext = (fn) => AsyncLocalStorage.bind(fn);
globalThis.localStorage = {
  getItem: (name) => active.getStore().values.get(name) ?? null,
  setItem: (name, value) => { active.getStore().values.set(name, value); },
  get length() { return active.getStore().values.size; },
  key: (i) => [...active.getStore().values.keys()][i] ?? null,
  removeItem: (name) => { active.getStore().values.delete(name); },
};
const open = (device) => {
  const own = (fn) => (...args) => active.run(device, () => fn(...args));
  const sync = own(() => new CloudSync(storageOf(device)))();
  for (const name of ["syncNow", "refresh", "replace", "signIn", "signOut", "scheduleSync", "noteChange", "setUser"]) {
    sync[name] = own(sync[name].bind(sync));
  }
  // The upload arrives, but its answer does not.
  sync.nowLost = async () => {
    const online = globalThis.cloud.transaction;
    globalThis.cloud.transaction = async (update) => { await online(update); throw new Error("lost"); };
    await sync.now();
    globalThis.cloud.transaction = online;
  };
  const act = (fn) => { fn(); sync.scheduleSync(key); };
  return Object.assign(sync, {
    mark: (...list) => act(() => {
      for (const id of list) device.local.locations[id] = true;
      sync.noteChange(key, "locations", list, true);
    }),
    unmark: (...list) => act(() => {
      for (const id of list) delete device.local.locations[id];
      sync.noteChange(key, "locations", list, false);
    }),
    now: () => sync.syncNow(key),
    load: () => sync.refresh(key),
  });
};

test("an unreachable cloud never holds the local data for long", async () => {
  for (const [local, limit] of [[data(), 3000], [data([1]), 2000]]) {
    for (const broken of [{ auth: never }, { transaction: never }]) {
      Object.assign(makeCloud(), broken);
      const sync = open(makeDevice(local));
      let start = Date.now();
      await sync.load();
      assert.ok(Date.now() - start < limit);
      if (isEmpty(local)) continue;
      start = Date.now();
      await sync.load();
      assert.ok(Date.now() - start < 200, "waits only once");
    }
  }
});

test("a new device gets the cloud copy", async () => {
  makeCloud({ [ref()]: current(data([7, 8], { categoryFilters: { 5: false } })) });
  const device = makeDevice();
  await open(device).load();
  assert.deepEqual(ids(device.local), [7, 8]);
  assert.deepEqual(device.local.categoryFilters, { 5: false });
});

test("a sync that starts before the account is known still happens", async () => {
  for (const start of ["load", "now"]) {
    const cloud = makeCloud({ [ref()]: current(data([7])) });
    cloud.auth = async () => { await tick(100); return { uid: "u" }; };
    const device = makeDevice();
    const sync = open(device);
    await sync[start]();
    assert.deepEqual(ids(device.local), [7]);
  }
});

test("two devices with progress keep each other's marks", async () => {
  const cloud = makeCloud();
  const pc = makeDevice(data([1])), phone = makeDevice(data([2]));
  const a = open(pc), b = open(phone);
  await a.now(); await b.now(); await a.now();
  a.mark(3); b.mark(4);
  await Promise.all([a.now(), b.now()]);
  await a.now(); await b.now();
  for (const copy of [pc.local, phone.local, cloud.docs[ref()]]) assert.deepEqual(ids(copy), [1, 2, 3, 4]);
});

test("unmarking and deleting reach the other device", async () => {
  const cloud = makeCloud();
  const pc = makeDevice(data([1, 2], { trackedCategoryIds: [5], notes: [note("n")], presets: [{ id: 1, title: "p", categories: [1] }], presetOrdering: [1] }));
  const phone = makeDevice();
  const a = open(pc), b = open(phone);
  await a.now(); await b.load();
  assert.deepEqual(titles(phone.local.presets), ["p"]);
  b.unmark(1);
  Object.assign(phone.local, { trackedCategoryIds: [], notes: [], presets: [], presetOrdering: [] });
  await b.now(); await a.load();
  for (const copy of [pc.local, phone.local, cloud.docs[ref()]]) {
    assert.deepEqual(ids(copy), [2]);
    assert.deepEqual([copy.trackedCategoryIds, copy.notes, copy.presets, copy.presetOrdering], [[], [], [], []]);
  }
});

test("a note edited on one device wins over deleting or not touching it on the other", async () => {
  makeCloud();
  const pc = makeDevice(data([], { notes: [note("x"), note("y")] })), phone = makeDevice();
  const a = open(pc), b = open(phone);
  await a.now(); await b.load();
  pc.local.notes = pc.local.notes.map((n) => ({ ...n, title: `${n.title} edited` }));
  phone.local.notes = phone.local.notes.filter((n) => n.id !== "x");
  await b.now(); await a.now(); await b.now();
  assert.deepEqual(titles(pc.local.notes), ["x edited", "y edited"]);
  assert.deepEqual(titles(phone.local.notes), ["x edited", "y edited"]);
});

test("presets keep their local ids, and their order follows the last change", async () => {
  makeCloud();
  const presets = [{ id: 1, title: "one", categories: [1] }, { id: 2, title: "two", categories: [2, 3] }];
  const pc = makeDevice(data([], { presets, presetOrdering: [1, -7, 2] }));
  const phone = makeDevice(data([], { presets: [{ id: 9, title: "two", categories: [3, 2] }], presetOrdering: [9] }));
  const a = open(pc), b = open(phone);
  await a.now(); await b.now(); await a.now(); await b.now();
  assert.deepEqual(titles(phone.local.presets), ["one", "two"]);
  assert.ok(phone.local.presets.some((p) => p.id === 9));
  assert.deepEqual(pc.local.presets, presets);
  pc.local.presetOrdering = [2, 1, -7];
  await a.now(); await b.now();
  const names = new Map(phone.local.presets.map((p) => [p.id, p.title]));
  assert.deepEqual(phone.local.presetOrdering.map((id) => names.get(id) ?? id), ["two", "one", -7]);
});

test("a set that is edited replaces the old one on the other device, in its place", async () => {
  makeCloud();
  const presets = [{ id: 1, title: "one", categories: [1] }, { id: 2, title: "two", categories: [2] }];
  const pc = makeDevice(data([], { presets, presetOrdering: [1, 2] })), phone = makeDevice();
  const a = open(pc), b = open(phone);
  await a.now(); await b.load();
  for (const change of [{ categories: [1, 5, 6] }, { title: "renamed" }, { title: "one", categories: [1] }]) {
    Object.assign(pc.local.presets[0], change);
    await a.now(); await b.now(); await a.now();
    const { title, categories } = pc.local.presets[0];
    for (const device of [pc, phone]) {
      const byId = new Map(device.local.presets.map((p) => [p.id, [p.title, p.categories]]));
      assert.deepEqual(device.local.presetOrdering.map((id) => byId.get(id)), [[title, categories], ["two", [2]]]);
      assert.equal(byId.size, 2);
    }
    assert.equal(pc.local.presets[0].id, 1);
  }
});

test("it is known whether the cloud was heard when a page opened", async () => {
  const cloud = makeCloud(), sync = open(makeDevice(data([1])));
  const online = cloud.transaction;
  cloud.transaction = offline;
  await sync.load();
  assert.equal(sync.isCurrent(key), false);

  // Slower than a page waits for.
  cloud.transaction = async (update) => { await tick(2000); return online(update); };
  const slow = open(makeDevice(data([1])));
  await slow.load();
  assert.equal(slow.isCurrent(key), false);
  await slow.waitForLateData(key);
  assert.equal(slow.isCurrent(key), true);

  cloud.transaction = offline;
  await slow.load();
  assert.equal(slow.isCurrent(key), false);
});

test("the same note under another id is not duplicated", async () => {
  makeCloud();
  const pc = makeDevice(data([], { notes: [note("a", "t", { created_at: "same" })] }));
  const phone = makeDevice(data([], { notes: [note("b", "t", { created_at: "same" })] }));
  const a = open(pc), b = open(phone);
  await a.now(); await b.now(); await a.now(); await b.now();
  assert.equal(pc.local.notes.length, 1);
  assert.equal(phone.local.notes.length, 1);
});

test("a copy uploaded by an older version never deletes anything here", async () => {
  const cloud = makeCloud();
  const pc = makeDevice(data([1, 2, 3]));
  const a = open(pc);
  await a.now();
  cloud.docs[ref()] = data([1, 9]);
  await a.now();
  assert.deepEqual(ids(pc.local), [1, 2, 3, 9]);
  assert.deepEqual(ids(cloud.docs[ref()]), [1, 2, 3, 9]);
});

test("an older version can edit notes without them being reverted or deletions undone", async () => {
  const cloud = makeCloud();
  const pc = makeDevice(data([1], { notes: [note("x", "old"), note("y")] }));
  const a = open(pc);
  await a.now();
  cloud.docs[ref()] = data([1], { notes: [note("x", "EDITED"), note("y")] });
  pc.local.notes = pc.local.notes.filter((n) => n.id !== "y");
  await a.now();
  for (const copy of [pc.local, cloud.docs[ref()]]) assert.deepEqual(titles(copy.notes), ["EDITED"]);
});

test("a tab follows a sign-in made in another tab", async () => {
  const cloud = makeCloud({ [ref("a")]: current(data([1, 2])) });
  const device = makeDevice();
  const other = open(device), tab = open(device);
  await tick();
  await other.signIn("a");
  cloud.auth = async () => ({ uid: "a" });
  cloud.watchers.forEach((callback) => callback({ uid: "a" }));
  await tab.replace([key], async () => { device.local = data([3]); });
  await open(device).load();
  await tab.now();
  assert.deepEqual(ids(cloud.docs[ref("a")]), [3]);
});

test("changes made offline are combined once the cloud is back", async () => {
  for (const reload of [false, true]) {
    const cloud = makeCloud({ [ref()]: current(data([1, 2, 3])) });
    const online = cloud.transaction;
    cloud.transaction = offline;
    const device = makeDevice();
    let sync = open(device);
    await sync.load();
    sync.mark(9, 2); sync.unmark(2);
    await sync.now();
    assert.equal(cloud.writes, 0);
    assert.equal(sync.timers.size, 1, "tries again later");
    cloud.transaction = online;
    if (reload) sync = open(device);
    await sync.now();
    assert.deepEqual(ids(cloud.docs[ref()]), [1, 3, 9]);
    assert.deepEqual(ids(device.local), [1, 3, 9]);
  }
});

test("marks made while a sync is running are kept, and the page is told", async () => {
  const cloud = makeCloud({ [ref()]: current(data([7])) });
  const online = cloud.transaction;
  let answer;
  cloud.transaction = async (update) => { await new Promise((resolve) => { answer = resolve; }); return online(update); };
  const device = makeDevice();
  const sync = open(device);
  await sync.load();
  sync.mark(1);
  const late = sync.waitForLateData(key);
  answer();
  assert.equal(await late, true);
  assert.deepEqual(ids(device.local), [1, 7]);
  cloud.transaction = online;
  await sync.now();
  assert.deepEqual(ids(cloud.docs[ref()]), [1, 7]);
  await sync.load();
  assert.equal(await sync.waitForLateData(key), false);
});

test("a cancelled or timed out sync writes nothing later", async () => {
  const cloud = makeCloud({ [ref()]: current(data([7])) });
  const online = cloud.transaction;
  let answer;
  cloud.transaction = async (update) => { await new Promise((resolve) => { answer = resolve; }); return online(update); };
  const device = makeDevice(data([1]));
  const sync = open(device);
  const running = sync.now();
  await tick();
  const finish = answer;
  await sync.signIn("b");
  finish();
  await running;
  await tick();
  assert.equal(cloud.writes, 0);
  assert.deepEqual(ids(device.local), [1]);
});

test("an import replaces the cloud copy, also in the middle of a sync", async () => {
  const cloud = makeCloud({ [ref()]: current(data([7, 8])) });
  const device = makeDevice();
  const sync = open(device);
  await sync.load();
  const running = sync.now();
  await sync.replace([key], async () => { device.local = data([1]); });
  await running; await sync.now();
  assert.deepEqual(ids(device.local), [1]);
  assert.deepEqual(ids(cloud.docs[ref()]), [1]);
});

test("a failed import changes nothing", async () => {
  const cloud = makeCloud({ [ref()]: current(data([7])) });
  const device = makeDevice();
  const sync = open(device);
  await assert.rejects(sync.replace([key], offline));
  await sync.load();
  assert.deepEqual(ids(device.local), [7]);
  assert.deepEqual(ids(cloud.docs[ref()]), [7]);
});

test("clearing a game empties it everywhere, even if it was never synced", async () => {
  const cloud = makeCloud({ [ref()]: current(data([7])) });
  const online = cloud.transaction;
  const pc = makeDevice(), phone = makeDevice(data([5]));
  const a = open(pc);
  await a.load();
  cloud.transaction = offline;
  let b = open(phone);
  await tick();
  await b.replace([key], async () => { phone.local = data(); });
  cloud.transaction = online;
  b = open(phone);
  await b.load(); await a.load();
  for (const copy of [pc.local, phone.local, cloud.docs[ref()]]) assert.deepEqual(ids(copy), []);
});

test("clearing or importing never touches an account opened later", async () => {
  const cloud = makeCloud({ [ref("a")]: current(data([1, 2])) });
  const online = cloud.transaction;
  cloud.transaction = offline;
  const device = makeDevice(data([5]));
  const sync = open(device);
  await sync.replace([key], async () => { device.local = data([9]); });
  cloud.transaction = online;
  await sync.signIn("a"); await sync.now();
  assert.deepEqual(ids(cloud.docs[ref("a")]), [1, 2, 9]);
});

test("unmarking everything stays that way, but a lost database is restored", async () => {
  for (const [lost, expected] of [[false, []], [true, [1, 2]]]) {
    const cloud = makeCloud();
    const device = makeDevice(data([1, 2]));
    let sync = open(device);
    await sync.now();
    if (lost) device.games.clear();
    else sync.unmark(1, 2);
    sync = open(device);
    await sync.load();
    assert.deepEqual(ids(device.local), expected);
    assert.deepEqual(ids(cloud.docs[ref()]), expected);
  }
});

test("signing in combines, and coming back to an account does too", async () => {
  const cloud = makeCloud({ [ref("a")]: current(data([1, 2])) });
  const device = makeDevice(data([9]));
  const sync = open(device);
  await sync.now();
  await sync.signIn("a"); await sync.now();
  assert.deepEqual(ids(cloud.docs[ref("a")]), [1, 2, 9]);
  await sync.signOut();
  cloud.docs[ref("a")] = current(data([1, 2, 3, 9]));
  sync.mark(10);
  await sync.signIn("a"); await sync.now();
  assert.deepEqual(ids(cloud.docs[ref("a")]), [1, 2, 3, 9, 10]);
});

test("each game is synced on its own", async () => {
  makeCloud({ [ref()]: current(data([1])), [ref("u", 3)]: current(data([5])) });
  const device = makeDevice();
  const sync = open(device);
  await sync.refresh({ userId: 1, gameId: 2 });
  await sync.refresh({ userId: 1, gameId: 3 });
  assert.deepEqual(ids(device.game({ gameId: 2 }).local), [1]);
  assert.deepEqual(ids(device.game({ gameId: 3 }).local), [5]);
});

test("nothing is uploaded when nothing changed", async () => {
  const cloud = makeCloud();
  const pc = makeDevice(data([1], { notes: [note("n")], presets: [{ id: 4, title: "p", categories: [2, 1] }], presetOrdering: [4, -1], categoryFilters: { 3: false } }));
  const phone = makeDevice();
  const a = open(pc), b = open(phone);
  await a.now(); await b.load(); await a.load(); await b.load();
  assert.equal(cloud.writes, 1);
});

test("a cloud copy with missing fields is still restored", async () => {
  makeCloud({ [ref()]: { locations: { 1: true, 2: false } } });
  const device = makeDevice();
  await open(device).load();
  assert.deepEqual(ids(device.local), [1]);
});

// Found in review.
const pair = async (local) => {
  const cloud = makeCloud();
  const pc = makeDevice(local), phone = makeDevice();
  const a = open(pc), b = open(phone);
  await a.now(); await b.load();
  return { cloud, pc, phone, a, b };
};
const allHave = (list, ...copies) => copies.forEach((copy) => assert.deepEqual(ids(copy), list));

test("an old copy taken over by a new device deletes nothing elsewhere", async () => {
  const { cloud, pc, a } = await pair(data([1, 2]));
  cloud.docs[ref()] = data([1, 9]);
  const fresh = makeDevice();
  await open(fresh).load();
  await a.now();
  allHave([1, 2, 9], pc.local, cloud.docs[ref()]);
});

test("retrying a clear or import that did arrive keeps what came after it", async () => {
  for (const [to, expected] of [[[], [7]], [[5], [5, 7]]]) {
    const { cloud, pc, phone, a, b } = await pair(data([1, 2]));
    const online = cloud.transaction;
    cloud.transaction = async (update) => { await online(update); throw new Error("lost"); };
    await a.replace([key], async () => { pc.local = data(to); });
    await tick(50);
    cloud.transaction = online;
    await b.load(); b.mark(7); await b.now();
    await a.now(); await b.now();
    allHave(expected, pc.local, phone.local, cloud.docs[ref()]);
  }
});

test("a delayed sync in one tab does not undo what another tab did", async () => {
  for (const later of ["import", "unmark"]) {
    const cloud = makeCloud();
    const device = makeDevice(data([1, 2]));
    const a = open(device), b = open(device);
    await a.now();
    const online = cloud.transaction;
    let go;
    cloud.transaction = async (update) => { await new Promise((resolve) => { go = resolve; }); return online(update); };
    a.mark(3);
    const slow = a.now();
    await tick();
    cloud.transaction = online;
    if (later === "import") await b.replace([key], async () => { device.local = data([9]); });
    else b.unmark(2);
    await b.now();
    go(); await slow;
    if (later === "unmark") b.mark(2);
    await b.now(); await a.now();
    allHave(later === "import" ? [9] : [1, 2, 3], device.local, cloud.docs[ref()]);
  }
});

test("reversing a change whose upload got no answer works", async () => {
  const { cloud, pc, phone, a, b } = await pair(data([1, 2]));
  a.unmark(2); a.mark(3);
  await a.nowLost();
  a.mark(2); a.unmark(3);
  await a.now(); await b.now();
  allHave([1, 2], pc.local, phone.local, cloud.docs[ref()]);
});

test("a first upload without an answer does not delete what the cloud had", async () => {
  const { cloud } = await pair(data([102]));
  const device = makeDevice(data([1]));
  const sync = open(device);
  await sync.nowLost(); await sync.now();
  allHave([102, 1].sort((x, y) => x - y), device.local, cloud.docs[ref()]);
});

test("unmarking under one account never removes from another", async () => {
  const cloud = makeCloud({ [ref("b")]: current(data([1, 3])) });
  const device = makeDevice(data([1, 2]));
  const sync = open(device);
  await sync.now();
  sync.unmark(1);
  await sync.signIn("b"); await sync.now();
  allHave([1, 2, 3], cloud.docs[ref("b")]);
  await sync.signOut();
  sync.unmark(3);
  await sync.signIn("b"); await sync.now();
  allHave([1, 2, 3], cloud.docs[ref("b")]);
});

test("clearing a map includes marks this device had not received yet", async () => {
  const { cloud, pc, a, b } = await pair(data([1, 2]));
  b.mark(3); await b.now();
  pc.local.locations = { 1: true };
  a.unmark(2, 3);
  await a.now();
  allHave([1], pc.local, cloud.docs[ref()]);
});

test("the last mark can be unmarked while another tab syncs", async () => {
  const cloud = makeCloud();
  const device = makeDevice(data([1]));
  const a = open(device), b = open(device);
  await a.now();
  const running = a.now();
  b.unmark(1);
  await running; await b.now();
  allHave([], device.local, cloud.docs[ref()]);
});

test("a note imported on two devices can be edited and deleted", async () => {
  for (const [change, expected] of [[(n) => [{ ...n, title: "edited" }], ["edited"]], [() => [], []]]) {
    const cloud = makeCloud();
    const pc = makeDevice(data([], { notes: [note("a", "t", { created_at: "s" })] }));
    const phone = makeDevice(data([], { notes: [note("b", "t", { created_at: "s" })] }));
    const a = open(pc), b = open(phone);
    await a.now(); await b.now();
    pc.local.notes = change(pc.local.notes[0]);
    await a.now(); await b.now();
    for (const copy of [pc.local, phone.local, cloud.docs[ref()]]) assert.deepEqual(titles(copy.notes), expected);
  }
});

test("only changing filters does not make devices overwrite each other", async () => {
  const { cloud, pc, phone, a, b } = await pair(data([], { categoryFilters: { 1: true } }));
  phone.local.categoryFilters = { 1: false };
  await b.now();
  const { writes } = cloud;
  for (let i = 0; i < 3; i++) { await a.load(); await b.load(); }
  assert.equal(cloud.writes, writes);
  assert.deepEqual(pc.local.categoryFilters, { 1: false });
});

test("a failed import does not drop an upload that was under way", async () => {
  const cloud = makeCloud();
  const device = makeDevice();
  const sync = open(device);
  await sync.now();
  sync.mark(4);
  const running = sync.now();
  await assert.rejects(sync.replace([key], offline));
  await running; await tick(50);
  allHave([4], cloud.docs[ref()]);
});

// Stops a transaction right before the upload is sent, or before its answer.
const pause = (cloud, when) => {
  const online = cloud.transaction;
  let go, reached;
  const waiting = new Promise((resolve) => { reached = resolve; });
  const gate = new Promise((resolve) => { go = resolve; });
  cloud.transaction = async (update) => {
    cloud.transaction = online;
    const stop = async () => { reached(); await gate; };
    if (when === "read") await stop();
    let stopped = false;
    const result = await online(async (transaction) => {
      const value = await update(transaction);
      if (when === "write" && !stopped) { stopped = true; await stop(); }
      return value;
    });
    if (when === "answer") await stop();
    return result;
  };
  return { waiting, go };
};

test("a mark removed and set again during a sync stays", async () => {
  for (const when of ["read", "write", "answer"]) {
    const { cloud, pc, a } = await pair(data([7]));
    a.mark(1);
    const { waiting, go } = pause(cloud, when);
    const running = a.now();
    await waiting;
    a.unmark(7); go(); await tick(1); a.mark(7);
    await running; await a.now();
    allHave([1, 7], pc.local, cloud.docs[ref()]);
  }
});

test("a deletion survives an upload of another tab that arrives late", async () => {
  const { cloud, pc, a } = await pair(data([1]));
  const other = open(pc);
  pc.local.notes = [note("n")];
  const { waiting, go } = pause(cloud, "write");
  const running = a.now();
  await waiting;
  pc.local.notes = [];
  await other.now();
  go(); await running; await a.now(); await other.now();
  assert.deepEqual([pc.local.notes, cloud.docs[ref()].notes], [[], []]);
});

test("a deletion after an old copy was taken over reaches everyone", async () => {
  const { cloud, pc, phone, a, b } = await pair(data([1, 7], { notes: [note("n")] }));
  const { locations, notes } = cloud.docs[ref()];
  cloud.docs[ref()] = { locations, notes };
  await b.now();
  b.unmark(7); phone.local.notes = [];
  await b.now(); await a.now(); await b.now();
  allHave([1], pc.local, phone.local, cloud.docs[ref()]);
  assert.deepEqual(pc.local.notes, []);
});

test("clearing a map works after an upload got no answer", async () => {
  const { cloud, pc, a, b } = await pair(data([1]));
  b.mark(8); await b.now();
  a.mark(7); await a.nowLost();
  a.unmark(7, 8);
  await a.now();
  allHave([1], pc.local, cloud.docs[ref()]);
});

test("many failed uploads do not repeat a clear that did arrive", async () => {
  const { cloud, pc, a, b } = await pair(data([1, 2]));
  const online = cloud.transaction;
  cloud.transaction = async (update) => { await online(update); throw new Error("lost"); };
  await a.replace([key], async () => { pc.local = data(); });
  await tick(50);
  cloud.transaction = online;
  await b.load(); b.mark(9); await b.now();
  a.mark(10);
  cloud.transaction = async (update) => {
    await update({ get: async (path) => ({ exists: () => true, data: () => structuredClone(cloud.docs[path]) }), set() {} });
    throw new Error("not stored");
  };
  for (let i = 0; i < 6; i++) await a.now();
  cloud.transaction = online;
  await a.now();
  allHave([9, 10], pc.local, cloud.docs[ref()]);
});

test("what is unmarked while signed out stays in the account", async () => {
  const cloud = makeCloud();
  const device = makeDevice(data([1, 2]));
  const sync = open(device);
  await sync.now();
  sync.setUser(null);
  sync.unmark(1);
  sync.setUser({ uid: "u" });
  await sync.now();
  allHave([1, 2], cloud.docs[ref()]);
});

test("updating a second device does not undo what the first already changed", async () => {
  for (const later of ["nothing", "note edit"]) {
    // Both were in sync under the previous version.
    const old = data([1, 7], { notes: [note("n", "Cave")] });
    const cloud = makeCloud({ [ref()]: structuredClone(old) });
    const pc = makeDevice(old), phone = makeDevice(old);
    for (const device of [pc, phone]) {
      device.values.set("fmg:cloud:uid", "u");
      device.values.set("fmg:cloud:u:game_2::user_1", "seen");
    }
    const a = open(pc);
    await a.now();
    a.unmark(7); pc.local.notes = [note("n", "Hidden entrance")];
    await a.now();
    const b = open(phone);
    if (later === "note edit") { phone.local.notes = [note("n", "Mine")]; b.scheduleSync(key); }
    else await b.load();
    await b.now(); await a.now();
    if (later === "nothing") allHave([1], pc.local, phone.local, cloud.docs[ref()]);
    const title = later === "nothing" ? "Hidden entrance" : "Mine";
    for (const copy of [pc.local, phone.local]) assert.deepEqual(titles(copy.notes), [title]);
  }
});

test("a tab does not take the upload of another tab for a remote change", async () => {
  const { cloud, pc, a } = await pair(data([7]));
  const other = open(pc);
  a.unmark(7); pc.local.notes = [note("n")];
  const first = pause(cloud, "read");
  const running = a.now();
  await first.waiting;
  a.mark(7); pc.local.notes = [];
  const second = pause(cloud, "read");
  const theirs = other.now();
  await second.waiting;
  first.go(); await tick(5); second.go();
  await Promise.all([running, theirs]);
  await a.now(); await other.now();
  allHave([7], pc.local, cloud.docs[ref()]);
  assert.deepEqual(pc.local.notes, []);
});

test("clearing a map during a download includes what is still arriving", async () => {
  for (const when of ["read", "write", "answer"]) {
    const { cloud, pc, a, b } = await pair(data([7]));
    b.mark(8); await b.now();
    a.mark(1);
    const { waiting, go } = pause(cloud, when);
    const running = a.now();
    await waiting;
    a.unmark(7, 8);
    go(); await running; await a.now();
    allHave([1], pc.local, cloud.docs[ref()]);
  }
});

test("a clear wins over an older upload of another tab, also if the cloud was empty", async () => {
  const { cloud, pc, a } = await pair(data());
  const other = open(pc);
  a.mark(7);
  const { waiting, go } = pause(cloud, "write");
  const running = a.now();
  await waiting;
  await other.replace([key], async () => { pc.local = data(); });
  await other.now();
  go(); await running; await a.now();
  allHave([], pc.local, cloud.docs[ref()]);
});

test("two tabs opened at once on a new device both show the progress", async () => {
  makeCloud({ [ref()]: data([1, 2]) });
  const device = makeDevice();
  const seen = await Promise.all([open(device), open(device)].map(async (tab) => {
    await tab.load();
    return ids(device.local);
  }));
  assert.deepEqual(seen, [[1, 2], [1, 2]]);
});

test("each removal counts once", async () => {
  // Removed again after another device had marked it again.
  let { cloud, pc, a, b } = await pair(data([1, 7]));
  a.unmark(7); await a.nowLost();
  await b.now(); b.mark(7); await b.now();
  a.unmark(7); await a.now();
  allHave([1], pc.local, cloud.docs[ref()]);
  // Not removed again, although the list was not empty when the sync ended.
  ({ cloud, pc, a, b } = await pair(data([1, 7])));
  a.unmark(7);
  const { waiting, go } = pause(cloud, "answer");
  const running = a.now();
  await waiting;
  a.mark(2); go(); await running;
  await b.now(); b.mark(7); await b.now();
  await a.now();
  allHave([1, 2, 7], pc.local, cloud.docs[ref()]);
});

test("sync starts by itself once signing in works again", async () => {
  const cloud = makeCloud();
  cloud.auth = async () => null;
  const device = makeDevice(data([1]));
  const sync = open(device);
  await sync.now();
  cloud.auth = async () => ({ uid: "u" });
  await sync.now();
  allHave([1], cloud.docs[ref()]);
});

const legacy = (local) => {
  const device = makeDevice(local);
  device.values.set("fmg:cloud:uid", "u");
  device.values.set("fmg:cloud:u:game_2::user_1", "seen");
  return device;
};

test("an older version does not bring back the old text of a note", async () => {
  const old = data([1], { notes: [note("n", "Cave"), note("m", "old")] });
  const cloud = makeCloud({ [ref()]: structuredClone(old) });
  const pc = legacy(old);
  const a = open(pc);
  await a.load();
  pc.local.notes = [note("n", "Hidden entrance"), note("m", "old")];
  a.scheduleSync(key); await a.now();
  cloud.docs[ref()] = data([1, 5], { notes: [note("n", "Cave"), note("m", "edited there")] });
  await a.now();
  allHave([1, 5], pc.local, cloud.docs[ref()]);
  for (const copy of [pc.local, cloud.docs[ref()]]) assert.deepEqual(titles(copy.notes), ["Hidden entrance", "edited there"]);
});

test("deletions right after updating count, also without a connection", async () => {
  const old = data([1, 2], { notes: [note("n")], presets: [{ id: 1, title: "p", categories: [1] }], presetOrdering: [1] });
  const cloud = makeCloud({ [ref()]: structuredClone(old) });
  const online = cloud.transaction, { auth } = cloud;
  Object.assign(cloud, { transaction: offline, auth: never });
  const pc = legacy(old);
  let a = open(pc);
  await a.load();
  a.unmark(2); Object.assign(pc.local, { notes: [], presets: [], presetOrdering: [] });
  a.scheduleSync(key);
  Object.assign(cloud, { transaction: online, auth });
  a = open(pc);
  await a.now();
  for (const copy of [pc.local, cloud.docs[ref()]]) {
    allHave([1], copy);
    assert.deepEqual([copy.notes, copy.presets], [[], []]);
  }
});

test("marking something from an outdated tab counts", async () => {
  const { cloud, pc, phone, a, b } = await pair(data([1]));
  a.mark(7); await a.now();
  await b.now(); b.unmark(7); await b.now();
  open(pc).mark(7);
  await a.now(); await b.now();
  allHave([1, 7], pc.local, phone.local, cloud.docs[ref()]);
});

test("what an account knew before signing out does not count after coming back", async () => {
  makeCloud({ [ref("a")]: data([1], { notes: [note("n", "Cave")] }) });
  const device = makeDevice(data([1], { notes: [note("n", "Hidden entrance")] }));
  device.values.set("fmg:cloud:uid", "u");
  device.values.set("fmg:cloud:a:game_2::user_1", "seen");
  const sync = open(device);
  await tick();
  await sync.signIn("a"); await sync.now();
  assert.deepEqual(titles(device.local.notes), ["Hidden entrance"]);
});

// The real check: random marks, unmarks, syncs, reloads and dropped answers on
// three devices. Each id is only ever touched by one device, so its final state
// is known, and all copies have to end up with exactly that.
test("random use on three devices never loses or revives anything", async () => {
  let seed = 7;
  const random = (n) => ((seed = (seed * 48271) % 2147483647) >> 8) % n;
  for (let round = 0; round < 40; round++) {
    const cloud = makeCloud();
    const devices = [makeDevice(), makeDevice(), makeDevice()];
    const syncs = devices.map(open);
    const expected = new Set();
    for (let step = 0; step < 40; step++) {
      const i = random(3), id = 1 + i * 100 + random(6);
      switch (random(6)) {
        case 0: case 1: syncs[i].mark(id); expected.add(id); break;
        case 2: syncs[i].unmark(id); expected.delete(id); break;
        case 3: await syncs[i].now(); break;
        case 4: await Promise.all(syncs.map((sync) => sync.syncNow(key))); break;
        case 5:
          await syncs[i].nowLost();
          if (random(2)) syncs[i] = open(devices[i]);
      }
    }
    for (let pass = 0; pass < 2; pass++) for (const sync of syncs) await sync.now();
    const want = [...expected].sort((a, b) => a - b);
    for (const copy of [cloud.docs[ref()], ...devices.map((d) => d.local)]) assert.deepEqual(ids(copy), want, `round ${round}`);
  }
});

test("random use of the same marks on two devices with two tabs always converges", async () => {
  let seed = 11;
  const random = (n) => ((seed = (seed * 48271) % 2147483647) >> 8) % n;
  for (let round = 0; round < 40; round++) {
    const cloud = makeCloud();
    const devices = [makeDevice(), makeDevice()];
    const tabs = devices.flatMap((device) => [open(device), open(device)]);
    const pending = [];
    for (let step = 0; step < 25; step++) {
      const tab = tabs[random(4)], id = 1 + random(4);
      switch (random(5)) {
        case 0: tab.mark(id); break;
        case 1: tab.unmark(id); break;
        case 2: await tab.now(); break;
        case 3: pending.push(tab.now()); break;
        case 4: await tick(0);
      }
    }
    await Promise.all(pending);
    for (let pass = 0; pass < 3; pass++) for (const tab of tabs) await tab.now();
    // The last thing done, with everything in sync, is what counts.
    tabs[0].mark(1); tabs[1].unmark(2); await tabs[0].now(); await tabs[2].now();
    const [one, two] = devices.map((device) => ids(device.local));
    assert.deepEqual(one, two, `round ${round}`);
    assert.deepEqual(one, ids(cloud.docs[ref()]), `round ${round}`);
    assert.ok(one.includes(1) && !one.includes(2), `round ${round}`);
  }
});
