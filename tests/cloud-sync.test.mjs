import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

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
    export const signIn = async () => ({ uid: "u" });
    export const signUp = signIn, signInWithGoogle = signIn, signOutUser = signIn;`,
};
const result = await build({
  entryPoints: [fileURLToPath(new URL("../src/common/storage/cloud/sync.ts", import.meta.url))],
  bundle: true, write: false, format: "esm", platform: "node", target: "es2022",
  plugins: [{
    name: "mocks",
    setup(b) {
      b.onResolve({ filter: /.*/ }, (a) => a.path in mocks ? { path: a.path, namespace: "mock" } : undefined);
      b.onLoad({ filter: /.*/, namespace: "mock" }, (a) => ({ contents: mocks[a.path], loader: "js" }));
    },
  }],
});
const { CloudSync } = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
);

const never = () => new Promise(() => {});
const data = (ids = []) => ({
  locations: Object.fromEntries(ids.map((id) => [id, true])),
  trackedCategoryIds: [], presets: [], presetOrdering: [], notes: [],
});
const key = { userId: 1, gameId: 2, toString: () => "1:2" };
const setup = ({ local = data(), auth = async () => ({ uid: "u" }), getDoc }) => {
  const state = { local, filters: {}, pushed: [] };
  globalThis.cloud = {
    auth, getDoc,
    setDoc: async (_ref, value) => { state.pushed.push(value); },
  };
  state.sync = new CloudSync(
    async () => state.local, async (_k, v) => { state.local = v; },
    async () => state.filters, async (_k, v) => { state.filters = v; }
  );
  return state;
};
const snapshot = (value) => ({ exists: () => value !== null, data: () => value });

test("an unreachable cloud never holds the local data for more than 3 s", async () => {
  for (const options of [{ auth: never, getDoc: never }, { getDoc: never }]) {
    const { sync } = setup(options);
    const start = Date.now();
    await sync.pullIfNeeded(key);
    assert.ok(Date.now() - start < 3000);
  }
});

test("local data does not wait for the cloud at all", async () => {
  const { sync } = setup({ local: data([1]), auth: never, getDoc: never });
  const start = Date.now();
  await sync.pullIfNeeded(key);
  assert.ok(Date.now() - start < 200);
});

test("a new device still gets its cloud copy", async () => {
  const state = setup({ getDoc: async () => snapshot({ ...data([7, 8]), categoryFilters: { 5: false } }) });
  await state.sync.pullIfNeeded(key);
  assert.deepEqual(state.local.locations, { 7: true, 8: true });
  assert.deepEqual(state.filters, { 5: false });
});

test("a late cloud copy is merged with new marks instead of being overwritten", async () => {
  let answer;
  const state = setup({ getDoc: () => new Promise((resolve) => { answer = () => resolve(snapshot(data([7]))); }) });
  await state.sync.pullIfNeeded(key);
  state.local = data([1]);
  const push = state.sync.push(key);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(state.pushed.length, 0);
  answer();
  await push;
  assert.deepEqual(state.local.locations, { 1: true, 7: true });
  assert.deepEqual(state.pushed[0].locations, { 1: true, 7: true });
});

test("a failed pull does not upload an empty device over the cloud copy", async () => {
  const state = setup({ getDoc: async () => { throw new Error("offline"); } });
  await state.sync.pullIfNeeded(key);
  await state.sync.push(key);
  assert.equal(state.pushed.length, 0);
});

test("deleting a game's data is not undone by the cloud copy", async () => {
  const state = setup({ getDoc: async () => snapshot(data([7])) });
  await state.sync.pushNow(key);
  assert.deepEqual(state.local.locations, {});
  assert.deepEqual(state.pushed[0].locations, {});
});
