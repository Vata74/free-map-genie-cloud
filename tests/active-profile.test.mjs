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
      b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
        contents: "export default { use: () => ({}) };", loader: "js",
      }));
    },
  }],
});
const { Client } = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
);
const guest = (active) =>
  Client.prototype.getActiveGuestId.call({
    backend: { getActiveProfile: async () => active },
  });

test("a page shows the MapGenie account that is signed in, not the previous one", async () => {
  assert.equal(await guest({ id: 111, name: "before", active: true }), undefined);
  assert.equal(await guest(null), undefined);
});

test("a guest profile chosen in the popup stays active", async () => {
  assert.equal(await guest({ id: -1, name: "Guest 1", active: true }), -1);
});
