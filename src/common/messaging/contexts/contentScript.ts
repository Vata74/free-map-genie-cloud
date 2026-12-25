import ContentScriptAdapter from "../adapters/contentScript";
import DedupeAdapter from "../core/adapters/dedupe";
import { setGlobalAdapter } from "../core/adapter";

const adapter = new DedupeAdapter(new ContentScriptAdapter());

self.window?.addEventListener("pagehide", (event) => {
  // A page kept for the Back button is reused as is, so stay connected.
  if (event.persisted) return;
  adapter.disconnect();
});

setGlobalAdapter(adapter);

export default adapter;
