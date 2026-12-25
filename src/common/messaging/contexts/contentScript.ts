import ContentScriptAdapter from "../adapters/contentScript";
import DedupeAdapter from "../core/adapters/dedupe";
import { setGlobalAdapter } from "../core/adapter";

const adapter = new DedupeAdapter(new ContentScriptAdapter());

self.window?.addEventListener("pagehide", (event) => {
  // A page kept for the Back button is reused as is, so stay connected.
  if (event.persisted) return;
  adapter.disconnect();
});

// Browsers close extension connections when they keep a page for the Back
// button, so a restored page has to start over.
self.window?.addEventListener("pageshow", (event) => {
  if (event.persisted && window.top === window) window.location.reload();
});

setGlobalAdapter(adapter);

export default adapter;
