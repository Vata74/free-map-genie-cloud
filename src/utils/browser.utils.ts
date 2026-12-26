import extensionService from "@/services/extension.service";

import type { Browser, PublicPathLike } from "wxt/browser";

// Another installed extension can give the page a chrome.runtime of its own,
// which only has the functions for sending messages.
const hasExtensionApi = () => typeof browser?.runtime?.getURL === "function";

export class BrowserUtils {
  private static extension: extensionService.Instance;

  public static async getActiveTab(): Promise<Browser.tabs.Tab | undefined> {
    const [tab] = await browser.tabs.query({
      active: true,
      currentWindow: true,
    });
    return tab;
  }

  public static async getActiveTabId() {
    const tab = await this.getActiveTab();
    return tab?.id;
  }

  // Some Android browsers have no "selected tab" for the popup and reject
  // tabs.update() without an id, so fall back to a new tab.
  public static async openInActiveTab(url: string) {
    try {
      const id = await this.getActiveTabId();
      if (id !== undefined) {
        await browser.tabs.update(id, { url });
        return;
      }
    } catch (err) {
      logger.warn("Could not reuse the active tab, opening a new one.", err);
    }
    await browser.tabs.create({ url });
  }

  public static async getURL(path: string) {
    if (hasExtensionApi()) {
      return browser.runtime.getURL(path);
    }
    this.extension ??= extensionService.use();
    return this.extension.getURL(path);
  }

  public static async getCssUrl() {
    if (hasExtensionApi()) {
      return browser.runtime.getURL(
        `/content-scripts/${import.meta.env.ENTRYPOINT}.css`
      );
    }
    return this.getURL(`/assets/${import.meta.env.ENTRYPOINT}.css`);
  }
}

export const injectStyle = async (path: PublicPathLike) => {
  return new Promise<void>((resolve, reject) => {
    $("<link />", {
      rel: "stylesheet",
      href: browser.runtime.getURL(path),
    })
      .appendTo("head")
      .on("load", () => resolve())
      .on("error", (e: any) => reject(e));
  });
};
