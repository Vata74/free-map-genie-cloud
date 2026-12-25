import { createService, type ProxyInstance } from "@/common/messaging";
import { getPageType } from "@/common/mapgenie";

import type { Bookmark, ImageUrl } from "@/common/bookmark";
import type { Page } from "@/contexts/page/pages/page";

type PartialBookmark = {
  title: string | null;
  url: string | null;
  preview: ImageUrl | null;
  icon?: ImageUrl | null;
};

const validateBookmark: (
  bookmark: PartialBookmark
) => asserts bookmark is Omit<Bookmark, "pageType" | "createdAt"> = (
  bookmark
) => {
  const missing = (["url", "title", "preview"] as const)
    .filter((name) => !bookmark[name])
    .join(", ");

  if (missing) {
    logger.error(
      "Missing required meta tags for bookmark creation, missing: " + missing,
      window.location.href
    );

    throw new Error(
      "Missing required meta tags for bookmark creation, missing: " + missing
    );
  }
};

const getPageInfoFromHead = (): PartialBookmark => {
  const urlMeta = document.head.querySelector<HTMLMetaElement>(
    "meta[property='og:url']"
  );

  const iconLink = document.head.querySelector<HTMLLinkElement>(
    "link[rel='apple-touch-icon']"
  );

  const titleMeta = document.head.querySelector<HTMLMetaElement>(
    "meta[property='og:title']"
  );

  const imageMeta = document.head.querySelector<HTMLMetaElement>(
    "meta[property='og:image']"
  );

  return {
    url: urlMeta?.content || null,
    title: titleMeta?.content || null,
    preview: imageMeta?.content || null,
    icon: iconLink?.href || null,
  };
};

const getPreviewForMap = (preview: ImageUrl | null): ImageUrl | null => {
  if ((window.mapData?.maps?.length ?? 0) <= 1) {
    return preview;
  }

  const map = window.mapData!.map;
  const game = window.game!;
  const url = `https://cdn.mapgenie.io/images/games/${game.slug}/maps/${map.slug}.jpg`;

  const fallback = typeof preview === "string" ? preview : preview?.fallback;

  return fallback ? { url, fallback } : null;
};

export interface PageState {
  failed: boolean;
  page: Page;
}

export class PageService {
  // Provided before the page has finished starting, so `failed` can change.
  constructor(private readonly state: PageState) {}

  public async createBookmark(): Promise<Bookmark> {
    // Only needs the page's own metadata, so it works even if the map failed.
    let { url, title, preview, icon } = getPageInfoFromHead();

    const params = new URLSearchParams(window.location.search);
    const fmgMapId = params.get("fmgMapId");

    // The map's own details make a nicer bookmark, but it may not have loaded,
    // or the page may still hold the original map instead of the requested one.
    const map = window.mapData?.map;
    const game = window.game;
    if (map && game && (fmgMapId === null || Number(fmgMapId) === map.id)) {
      preview = getPreviewForMap(preview);
      title =
        game.title !== map.title ? game.title + " | " + map.title : game.title;
    }

    // Append fmgMapId to URL if present
    if (fmgMapId) {
      url = `${url}?fmgMapId=${fmgMapId}`;
    }

    const bookmark = { url, preview, title, icon };
    validateBookmark(bookmark);

    const pageType = await getPageType();

    return {
      ...bookmark,
      pageType: pageType,
      createdAt: new Date().toISOString(),
    };
  }

  public async getInfo(): Promise<Record<string, any>> {
    if (this.state.failed) {
      return {
        state: "crashed",
      };
    }

    const info = await this.state.page.info();
    return {
      pageType: await getPageType(),
      state: "running",
      ...info,
    };
  }

  public async ping() {
    return "pong";
  }

  public async getPageType() {
    return getPageType();
  }
}

const pageService = createService({
  context: PageService,
  namespace: "PageService",
  heartbeatTimeout: import.meta.env.SERVICE_TIMEOUT,
});

namespace pageService {
  export type Instance = ProxyInstance<typeof PageService>;
}

export default pageService;
