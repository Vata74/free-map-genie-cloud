import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Every load gets its own copy, or Node would reuse the first one.
let loads = 0;
const load = async (path, mocks = {}) => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(path, import.meta.url))],
    bundle: true, write: false, format: "esm", platform: "browser", target: "es2022",
    define: { "import.meta.env.ENTRYPOINT": '"page"' },
    plugins: [{
      name: "mocks",
      setup(b) {
        b.onResolve({ filter: /.*/ }, (a) => a.path in mocks ? { path: a.path, namespace: "mock" } : undefined);
        b.onLoad({ filter: /.*/, namespace: "mock" }, (a) => ({
          contents: mocks[a.path], loader: "js", resolveDir: fileURLToPath(new URL("..", import.meta.url)),
        }));
      },
    }],
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(`${result.outputFiles[0].text}\n// ${loads++}`).toString("base64")}`
  );
};

globalThis.logger = { log() {}, warn() {}, error() {}, debug() {} };

// Runs the real Firebase sign-in code the way a phone does. A script added to
// the page never answers, as in the extension's content script.
test("the cloud signs in on a phone without loading scripts into the page", async (t) => {
  const scripts = [];
  const element = () => ({ setAttribute() {}, style: {} });
  const define = (name, value) =>
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  define("window", globalThis);
  define("self", globalThis);
  define("addEventListener", () => {});
  define("removeEventListener", () => {});
  define("location", { protocol: "https:", href: "https://mapgenie.io/", hostname: "mapgenie.io" });
  define("navigator", {
    onLine: true, language: "en",
    userAgent: "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Mobile Safari/537.36",
  });
  define("document", {
    visibilityState: "visible", addEventListener() {}, removeEventListener() {},
    createElement: element,
    getElementsByTagName: () => [{ appendChild: (el) => scripts.push(el) }],
    head: { appendChild: (el) => scripts.push(el) },
  });
  const jwt = ["{}", JSON.stringify({ exp: 9999999999, iat: 1, sub: "u1" }), "x"]
    .map((part) => Buffer.from(part).toString("base64url")).join(".");
  define("fetch", async (url) => new Response(JSON.stringify(
    String(url).includes("accounts:lookup")
      ? { users: [{ localId: "u1" }] }
      : { idToken: jwt, refreshToken: "r", expiresIn: "3600", localId: "u1" }
  ), { status: 200, headers: { "Content-Type": "application/json" } }));

  const auth = await load("../src/common/firebase/auth.ts", {
    "./app": `
      import { initializeApp } from "firebase/app";
      const app = initializeApp({ apiKey: "k", authDomain: "a.test", projectId: "p", appId: "i" });
      export const getFirebaseApp = () => app;`,
  });
  let timer;
  const user = await Promise.race([
    auth.waitForAuthReady(),
    new Promise((resolve) => { timer = setTimeout(resolve, 5000, "still waiting"); }),
  ]);
  clearTimeout(timer);
  assert.equal(user?.uid, "u1");
  assert.equal(scripts.length, 0);
});

// Continues in the environment the test above set up.
const slowPhone = async (name) => {
  const calls = [];
  const token = (sub) => ["{}", JSON.stringify({ exp: 9999999999, iat: 1, sub }), "x"]
    .map((part) => Buffer.from(part).toString("base64url")).join(".");
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const json = (value) => new Response(JSON.stringify(value), { status: 200, headers: { "Content-Type": "application/json" } });
    if (String(url).includes("accounts:lookup")) {
      const { sub } = JSON.parse(Buffer.from(body.idToken.split(".")[1], "base64url"));
      return json({ users: [{ localId: sub }] });
    }
    const anonymous = !body.email && !body.postBody;
    if (anonymous) await new Promise((resolve) => setTimeout(resolve, 300));
    calls.push(anonymous ? "anonymous" : body.idToken ? "link" : "sign in");
    const id = anonymous || body.idToken ? "anon" : "person";
    return json({ idToken: token(id), refreshToken: "r", expiresIn: "3600", localId: id });
  };
  const auth = await load("../src/common/firebase/auth.ts", {
    "./app": `
      import { initializeApp } from "firebase/app";
      const app = initializeApp({ apiKey: "${name}", authDomain: "a.test", projectId: "p", appId: "i" }, "${name}");
      export const getFirebaseApp = () => app;`,
  });
  return { auth, calls };
};

test("a slow automatic session does not replace the account someone signs in to", async () => {
  const { auth, calls } = await slowPhone("slow1");
  const ready = auth.waitForAuthReady();
  assert.equal((await auth.signIn("a@example.com", "password")).uid, "person");
  await ready;
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal((await auth.waitForAuthReady()).uid, "person");
  assert.deepEqual(calls, ["anonymous", "sign in"]);
});

test("signing up or using Google while connecting keeps the data already backed up", async () => {
  const signUps = [(a) => a.signUp("a@example.com", "password"), (a) => a.signInWithGoogle("t")];
  for (const [i, run] of signUps.entries()) {
    const { auth, calls } = await slowPhone("slowlink" + i);
    auth.waitForAuthReady();
    assert.equal((await run(auth)).uid, "anon");
    assert.deepEqual(calls, ["anonymous", "link"]);
  }
});

// Same code with its limits cut to 0.2 seconds, and a Firebase that hangs.
const hangingAuth = async (firebase) => {
  globalThis.fakeFirebase = firebase;
  const source = await load("../src/common/firebase/auth.ts", {
    "./app": "export const getFirebaseApp = () => ({});",
    "firebase/auth": `
      const f = globalThis.fakeFirebase;
      export const initializeAuth = () => f.auth;
      export const signInAnonymously = (...a) => f.signInAnonymously(...a);
      export const signInWithEmailAndPassword = (...a) => f.signIn(...a);
      export const indexedDBLocalPersistence = 0, browserLocalPersistence = 0, browserSessionPersistence = 0;
      export const createUserWithEmailAndPassword = 0, linkWithCredential = 0, signInWithCredential = 0;
      export const EmailAuthProvider = 0, GoogleAuthProvider = 0, signOut = 0, onAuthStateChanged = 0;`,
  });
  return source;
};
const never = () => new Promise(() => {});
const quickly = async (run) => {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => real(fn, ms > 1000 ? 200 : ms, ...args);
  try { return await run(); } finally { globalThis.setTimeout = real; }
};
const person = { user: { uid: "person", email: "a", isAnonymous: false } };

test("a saved session that is slow to load is not replaced by a new one", () => quickly(async () => {
  let started = 0;
  const auth = await hangingAuth({
    auth: { currentUser: null, authStateReady: never },
    signInAnonymously: async () => { started++; return { user: { uid: "new" } }; },
    signIn: async () => person,
  });
  assert.equal(await auth.waitForAuthReady(), null);
  assert.equal(started, 0);
  // Signing in still works, without waiting for it all over again.
  const start = Date.now();
  assert.equal((await auth.signIn("a", "b")).uid, "person");
  assert.ok(Date.now() - start < 150);
}));

test("a request that never ends does not block signing in for good", () => quickly(async () => {
  const auth = await hangingAuth({
    auth: { currentUser: null, authStateReady: async () => {} },
    signInAnonymously: never,
    signIn: async () => person,
  });
  auth.waitForAuthReady();
  assert.equal((await auth.signIn("a", "b")).uid, "person");
}));

test("FMG controls load next to another extension's chrome.runtime", async () => {
  // What another extension leaves in the page: messaging and nothing else.
  globalThis.browser = { runtime: { connect() {}, sendMessage() {} } };
  const { BrowserUtils } = await load("../src/utils/browser.utils.ts", {
    "@/services/extension.service": `
      export default { use: () => ({ getURL: async (path) => "ext:/" + path }) };`,
  });
  assert.equal(await BrowserUtils.getCssUrl(), "ext://assets/page.css");
  globalThis.browser = { runtime: { getURL: (path) => "own:/" + path } };
  assert.equal(await BrowserUtils.getURL("/x"), "own://x");
});
