import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const result = await build({
  entryPoints: [fileURLToPath(new URL("../src/contexts/page/pages/account.ts", import.meta.url))],
  bundle: true, write: false, format: "esm", platform: "node", target: "es2022",
});
const { AccountPage } = await import(
  `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`
);

const open = ({ upgrade = true, basic = true } = {}) => {
  const page = { label: basic ? "Free" : "PRO", style: basic ? "is-basic" : "is-pro", note: "Upgrade for more", button: true };
  const badge = {
    classList: { replace: (_from, to) => { page.style = to; } },
    set textContent(text) { page.label = text; },
  };
  const note = { set textContent(text) { page.note = text; } };
  const panel = {
    querySelector: (selector) =>
      selector === ".account-badge.is-basic" ? (basic ? badge : null) : note,
  };
  const link = {
    closest: (selector) =>
      selector === ".account-panel" ? panel : { remove: () => { page.button = false; } },
  };
  globalThis.document = { querySelector: () => (upgrade ? link : null) };
  new AccountPage().start();
  return page;
};

test("the account page of a game shows PRO instead of Free and no upgrade button", () => {
  assert.deepEqual(open(), { label: "PRO", style: "is-pro", note: "Unlocked by Free Map Genie.", button: false });
});

test("other account pages and accounts that are Pro already stay as they are", () => {
  assert.deepEqual(open({ upgrade: false }), { label: "Free", style: "is-basic", note: "Upgrade for more", button: true });
  assert.equal(open({ basic: false }).note, "Upgrade for more");
});
