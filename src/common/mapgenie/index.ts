import { waitForBody } from "@/common/dom";
import {
  getReadyScriptUrl,
  isMapgenieScript,
  type MapgenieScriptName,
} from "./scriptUrl";

export { default as MapgenieAdBlocker } from "./ads";

export * from "./page";
export * from "./links";
export * from "./nativeProfiles";
export * as mapDataUtils from "./data";

/**
 * This function reloads a blocked mapgenie script.
 * The background script blocks certain mapgenie scripts from loading.
 * We simply append ready to the script URL and re-insert it into the DOM.
 * The background script will allow it to load this time.
 */
// The script neither loaded nor failed in time. It may still run later.
export class MapgenieScriptStalledError extends Error {}

export const activateBlockedMapgenieScript = async (name: MapgenieScriptName) => {
  await waitForBody();

  const ogScript = Array.from(
    document.querySelectorAll<HTMLScriptElement>("script[src]")
  ).find((script) => isMapgenieScript(script.src, name));

  if (!ogScript) {
    return false;
  }

  const src = getReadyScriptUrl(ogScript.src);

  let stalled = false;
  const load = () =>
    new Promise<void>((resolve, reject) => {
      setTimeout(() => {
        stalled = true;
        reject(
          new MapgenieScriptStalledError(`MapGenie script did not answer: ${src}`)
        );
      }, 60000);

      const script = document.createElement("script");
      script.src = src;
      script.async = false;
      script.addEventListener("load", () => resolve(), { once: true });
      script.addEventListener(
        "error",
        () => {
          script.remove();
          reject(new Error(`Failed to load MapGenie script: ${src}`));
        },
        { once: true }
      );

      document.body.appendChild(script);
    });

  try {
    await load();
  } catch (error) {
    // A stalled script may still run later, and it must not run twice.
    if (stalled) throw error;

    // One dropped request should not cost the whole map.
    logger.warn("MapGenie script failed to load, trying once more.", error);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await load();
  }

  return true;
};

export const getAuthToken = () => {
  return (
    document.querySelector<HTMLMetaElement>('meta[name="auth-token"]')
      ?.content || null
  );
};

export const setAuthToken = (token: string | null) => {
  let authToken = document.querySelector<HTMLMetaElement>(
    'meta[name="auth-token"]'
  );
  if (!authToken) {
    authToken = document.createElement("meta");
    authToken.name = "auth-token";
    document.head.appendChild(authToken);
  }
  authToken.content = token || "";
};
