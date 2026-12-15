(function initContentScript(global) {
  const {
    DEFAULT_SETTINGS,
    getPageScope,
    readSettings,
    subscribeToSettingsChanges,
  } = global.YAWTSettings;

  const ROOT_SELECTOR = [
    "ytd-rich-item-renderer",
    "ytd-compact-video-renderer",
    "ytd-video-renderer",
    "ytd-grid-video-renderer",
    "ytd-rich-grid-media",
    "ytd-playlist-video-renderer",
    "ytd-playlist-panel-video-renderer",
    "yt-lockup-view-model",
  ].join(", ");

  const WATCHED_SEGMENT_SELECTORS = [
    "yt-thumbnail-overlay-progress-bar-view-model .ytThumbnailOverlayProgressBarHostWatchedProgressBarSegment",
    "ytw-thumbnail-overlay-resume-playback-renderer .ytwThumbnailOverlayResumePlaybackRendererThumbnailOverlayResumePlaybackProgress",
    "ytd-thumbnail-overlay-resume-playback-renderer #progress",
  ];
  const WATCHED_SEGMENT_SELECTOR = WATCHED_SEGMENT_SELECTORS.join(", ");
  const CONTENT_LINK_SELECTOR = 'a[href*="/watch?"]';
  const SHORTS_LINK_SELECTOR = 'a[href*="/shorts/"]';
  const SHORTS_ROOT_SELECTOR = [
    "ytd-rich-item-renderer",
    "ytd-rich-grid-media",
    "ytd-video-renderer",
    "ytd-grid-video-renderer",
    "ytd-reel-item-renderer",
    "yt-lockup-view-model",
    "ytm-shorts-lockup-view-model-v2",
    "ytm-shorts-lockup-view-model",
    "yt-shorts-lockup-view-model",
  ].join(", ");
  const WATCH_PAGE_PLAYLIST_SELECTOR = "ytd-playlist-panel-renderer#playlist";
  const WATCH_PAGE_SUGGESTIONS_SELECTOR = "ytd-watch-next-secondary-results-renderer";
  const MANAGED_ATTRIBUTE = "data-yawt-managed";
  const HIDDEN_ATTRIBUTE = "data-yawt-hidden";
  const SHORTS_METADATA_ATTRIBUTE = "data-yawt-shorts-metadata";
  const SHORTS_VIDEO_ID_ATTRIBUTE = "data-yawt-shorts-video-id";
  const SHORTS_CHANNEL_NAME_CLASS = "yawt-shorts-channel-name";
  const SHORTS_EXTRA_METADATA_CLASS = "yawt-shorts-extra-metadata";
  const SHORTS_DURATION_CLASS = "yawt-shorts-duration";
  const SHORTS_DURATION_TEXT_CLASS = "yawt-shorts-duration-text";
  const SHORTS_SHELF_LINK_CLASS = "yawt-shorts-shelf-link";
  const SHORTS_SHELF_TITLE_ATTRIBUTE = "data-yawt-native-shorts-shelf-title";
  const SHORTS_METADATA_ELEMENTS = [
    SHORTS_CHANNEL_NAME_CLASS,
    SHORTS_EXTRA_METADATA_CLASS,
    SHORTS_DURATION_CLASS,
    SHORTS_DURATION_TEXT_CLASS,
  ].map((className) => "." + className).join(", ");
  const CHANNEL_HOME_PATH = /^\/(@[^/]+|(?:channel|user|c)\/[^/]+)(?:\/featured)?\/?$/;
  const SHORTS_AGE_ATTRIBUTE = "data-yawt-shorts-age";
  const SHORTS_METADATA_FETCH_CONCURRENCY = 2;
  const STYLE_ELEMENT_ID = "yawt-extension-style";
  const SUPPORTED_PAGE_SCOPES = new Set([
    "home",
    "subscriptions",
    "video",
    "playlist",
    "watchPlaylist",
    "searchResults",
    "channelVideos",
  ]);

  let activeSettings = { ...DEFAULT_SETTINGS };
  let watchedShortPercents = {};
  let playbackSample = null;
  let playbackVideoId = null;
  let lastPlaybackWriteAt = 0;
  let scanTimerId = null;
  let scanFrameId = null;
  const candidateRoots = new Set();
  const hiddenRoots = new Set();
  const shortsRoots = new Set();
  const ownTextNodes = new WeakSet();
  const dirtyRoots = new Set();
  const discoveryQueue = [];
  let refreshIterator = null;
  let shortsRefreshIterator = null;
  const metadataRoots = new Set();
  const visibleShortsRoots = new Set();
  const shortsRootsByVideoId = new Map();
  let rootVideoIds = new WeakMap();
  let shortsVisibilityObserver = null;
  let syncCheckPending = false;
  let mutationTurn = true;
  let workTurn = 0;
  const mutationBatches = [];
  let shelfPending = false;
  const SCAN_BUDGET_MS = 8;
  const CANDIDATE_SELECTOR = ROOT_SELECTOR + ", " + SHORTS_ROOT_SELECTOR;
  let lastSeenUrl = global.location.href;
  let currentPageScope = getPageScope();
  let pageRevealActive = false;
  let activeShortsMetadataFetchCount = 0;
  let cachedInnertubeClientConfig = null;
  let historySyncStarted = false;
  let historySyncRunning = false;
  let historyRangeSyncPending = false;
  const shortsMetadataCache = new Map();
  const shortsSubheadDecorations = new WeakMap();
  const pendingShortsMetadataVideoIds = new Set();
  const shortsMetadataQueue = [];

  function ensureStyles() {
    if (document.getElementById(STYLE_ELEMENT_ID)) {
      return;
    }

    const styleElement = document.createElement("style");
    styleElement.id = STYLE_ELEMENT_ID;
    styleElement.textContent = `
      [${HIDDEN_ATTRIBUTE}="true"] {
        display: none !important;
      }

      .${SHORTS_CHANNEL_NAME_CLASS},
      .${SHORTS_EXTRA_METADATA_CLASS} {
        color: var(--yt-spec-text-secondary, #aaa);
        display: block;
        font-family: Roboto, Arial, sans-serif;
        font-size: 1.2rem;
        font-weight: 400;
        line-height: 1.6rem;
        margin-top: 2px;
      }

      a.${SHORTS_CHANNEL_NAME_CLASS} {
        width: fit-content;
        max-width: 100%;
      }

      a.${SHORTS_CHANNEL_NAME_CLASS},
      .${SHORTS_SHELF_LINK_CLASS} {
        color: var(--yt-spec-call-to-action, #065fd4);
        text-decoration: underline;
        text-underline-offset: 2px;
        overflow-wrap: anywhere;
      }

      html[dark] a.${SHORTS_CHANNEL_NAME_CLASS},
      html[dark] .${SHORTS_SHELF_LINK_CLASS} {
        color: var(--yt-spec-call-to-action, #8ab4f8);
      }

      [${SHORTS_SHELF_TITLE_ATTRIBUTE}] {
        display: none !important;
      }

      .${SHORTS_DURATION_CLASS} {
        position: absolute;
        inset: auto 7px 7px auto;
        z-index: 1;
        padding: 3px 5px;
        border-radius: 4px;
        background: #101218;
        color: #fff;
        font: 600 12px/1.2 Roboto, Arial, sans-serif;
        font-variant-numeric: tabular-nums;
        pointer-events: none;
      }

      .${SHORTS_DURATION_TEXT_CLASS} {
        position: absolute;
        width: 1px;
        height: 1px;
        overflow: hidden;
        clip-path: inset(50%);
        white-space: nowrap;
      }
    `;
    document.documentElement.appendChild(styleElement);
  }

  function clearRootState(root) {
    if (root.hasAttribute(HIDDEN_ATTRIBUTE)) root.removeAttribute(HIDDEN_ATTRIBUTE);
    if (root.hasAttribute(MANAGED_ATTRIBUTE)) root.removeAttribute(MANAGED_ATTRIBUTE);
  }

  function clearAllManagedState() {
    document.querySelectorAll(`[${MANAGED_ATTRIBUTE}="true"], [${HIDDEN_ATTRIBUTE}="true"]`).forEach((root) => {
      clearRootState(root);
    });
  }

  function clearAllShortsMetadataState() {
    clearShortsMetadataElements(document);
    document.querySelectorAll(`.${SHORTS_SHELF_LINK_CLASS}`).forEach((link) => link.remove());
    document.querySelectorAll(`[${SHORTS_SHELF_TITLE_ATTRIBUTE}]`).forEach((title) => {
      title.removeAttribute(SHORTS_SHELF_TITLE_ATTRIBUTE);
    });

    document.querySelectorAll(`[${SHORTS_AGE_ATTRIBUTE}]`).forEach(removeShortsSubheadAge);

    document.querySelectorAll(`[${SHORTS_METADATA_ATTRIBUTE}], [${SHORTS_VIDEO_ID_ATTRIBUTE}]`).forEach((root) => {
      root.removeAttribute(SHORTS_METADATA_ATTRIBUTE);
      root.removeAttribute(SHORTS_VIDEO_ID_ATTRIBUTE);
    });
  }

  function removeShortsSubheadAge(subhead) {
    const decoration = shortsSubheadDecorations.get(subhead);
    if (!decoration) {
      return;
    }

    decoration.suffix.remove();
    if (subhead.getAttribute("title") === decoration.appliedTitle) {
      if (decoration.originalTitle === null) {
        subhead.removeAttribute("title");
      } else {
        subhead.title = decoration.originalTitle;
      }
    }
    subhead.removeAttribute(SHORTS_AGE_ATTRIBUTE);
    shortsSubheadDecorations.delete(subhead);
  }

  function clearShortsMetadataElements(root) {
    root.querySelectorAll(SHORTS_METADATA_ELEMENTS).forEach((element) => element.remove());
  }

  function isElementVisibleInViewport(element) {
    if (!element.isConnected || element.hasAttribute(HIDDEN_ATTRIBUTE)) {
      return false;
    }

    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return false;
    }

    if (rect.bottom <= 0 || rect.right <= 0) {
      return false;
    }

    if (rect.top >= global.innerHeight || rect.left >= global.innerWidth) {
      return false;
    }

    const style = global.getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
  }

  function getShortsVideoId(root) {
    const link = root.querySelector(SHORTS_LINK_SELECTOR);
    if (!link?.href) {
      return null;
    }

    try {
      const shortsUrl = new URL(link.href, global.location.origin);
      const match = shortsUrl.pathname.match(/^\/shorts\/([^/?#]+)/);
      return match?.[1] ?? null;
    } catch (_error) {
      return null;
    }
  }

  function indexShortsVideo(root, videoId) {
    const oldId = rootVideoIds.get(root);
    if (oldId === videoId) return;
    if (oldId) {
      const roots = shortsRootsByVideoId.get(oldId);
      roots?.delete(root);
      if (!roots?.size) shortsRootsByVideoId.delete(oldId);
    }
    rootVideoIds.delete(root);
    if (videoId) {
      if (!shortsRootsByVideoId.has(videoId)) shortsRootsByVideoId.set(videoId, new Set());
      shortsRootsByVideoId.get(videoId).add(root);
      rootVideoIds.set(root, videoId);
    }
  }

  function forgetShortsRoot(root) {
    shortsVisibilityObserver?.unobserve(root);
    shortsRoots.delete(root);
    visibleShortsRoots.delete(root);
    metadataRoots.delete(root);
    indexShortsVideo(root, null);
    if (root.hasAttribute(SHORTS_VIDEO_ID_ATTRIBUTE) || root.hasAttribute(SHORTS_METADATA_ATTRIBUTE)) {
      removeShortsMetadata(root);
    }
  }

  function syncShortsMetadataRoot(root, pageScope) {
    const videoId = getShortsVideoId(root);
    indexShortsVideo(root, videoId);
    const oldId = root.getAttribute(SHORTS_VIDEO_ID_ATTRIBUTE);
    if (oldId && oldId !== videoId) removeShortsMetadata(root);
    if (!videoId || !visibleShortsRoots.has(root) || !isElementVisibleInViewport(root)) return;
    if (root.getAttribute(SHORTS_VIDEO_ID_ATTRIBUTE) !== videoId) {
      root.setAttribute(SHORTS_VIDEO_ID_ATTRIBUTE, videoId);
    }
    if (shortsMetadataCache.has(videoId)) {
      renderShortsMetadata(root, shortsMetadataCache.get(videoId), pageScope);
    } else {
      enqueueShortsMetadataFetch(videoId);
    }
  }

  function removeShortsMetadata(root) {
    root.removeAttribute(SHORTS_METADATA_ATTRIBUTE);
    root.removeAttribute(SHORTS_VIDEO_ID_ATTRIBUTE);
    clearShortsMetadataElements(root);
    root.querySelectorAll(`[${SHORTS_AGE_ATTRIBUTE}]`).forEach(removeShortsSubheadAge);
  }

  function renderShortsMetadata(root, metadata, pageScope) {
    if (!metadata) {
      removeShortsMetadata(root);
      return;
    }

    const publishedAgoText = formatShortsPublishedAgo(metadata.publishDate);
    const channelName = shouldRenderShortsChannelName(pageScope) ? metadata.channelName : null;

    if (root.getAttribute(SHORTS_METADATA_ATTRIBUTE) !== "true") root.setAttribute(SHORTS_METADATA_ATTRIBUTE, "true");
    renderShortsChannelName(root, channelName, metadata.channelUrl);
    renderShortsDuration(root, metadata.durationSeconds);
    renderShortsPublishedAgo(root, publishedAgoText);
  }

  function renderShortsChannelName(root, channelName, channelUrl) {
    let element = root.querySelector(`.${SHORTS_CHANNEL_NAME_CLASS}`);
    if (!channelName) {
      element?.remove();
      return;
    }

    const tag = channelUrl ? "a" : "span";
    if (element?.localName !== tag) {
      element?.remove();
      element = document.createElement(tag);
      element.className = SHORTS_CHANNEL_NAME_CLASS;
    }

    if (channelUrl) {
      setShortsLink(element, channelName, channelUrl);
    } else if (element.textContent !== channelName) {
      element.textContent = channelName;
    }

    if (element.isConnected) {
      return;
    }

    const subhead = getShortsMetadataSubhead(root);
    const title = root.querySelector("h3");
    const containingLink = (subhead ?? title)?.closest("a");
    if (containingLink && root.contains(containingLink)) {
      containingLink.insertAdjacentElement("afterend", element);
    } else if (subhead) {
      subhead.insertAdjacentElement("beforebegin", element);
    } else if (title) {
      title.insertAdjacentElement("afterend", element);
    } else {
      root.appendChild(element);
    }
  }

  function setShortsLink(link, channelName, channelUrl) {
    const label = `${channelName}’s Shorts`;
    if (link.textContent !== label) {
      link.textContent = label;
    }
    if (link.href !== channelUrl) {
      link.href = channelUrl;
    }
  }

  function syncChannelHomeShortsShelf() {
    const channelHome = global.location.pathname.match(CHANNEL_HOME_PATH);
    if (!channelHome) {
      return;
    }

    const channelUrl = `${global.location.origin}/${channelHome[1]}/shorts`;
    document.querySelectorAll('ytd-browse[page-subtype="channels"]:not([hidden])').forEach((browse) => {
      const channelName = browse.querySelector("h1.dynamicTextViewModelH1, ytd-c4-tabbed-header-renderer #channel-name")
        ?.textContent.trim();
      if (!channelName) {
        return;
      }

      browse.querySelectorAll("ytd-reel-shelf-renderer").forEach((shelf) => {
        const title = shelf.querySelector("h2 #title");
        let link = shelf.querySelector(`.${SHORTS_SHELF_LINK_CLASS}`);
        if (!title || title.querySelector("a") || title.closest("a") || !shelf.querySelector(SHORTS_LINK_SELECTOR)) {
          link?.remove();
          title?.removeAttribute(SHORTS_SHELF_TITLE_ATTRIBUTE);
          return;
        }

        if (link?.previousElementSibling !== title) {
          link?.remove();
          link = document.createElement("a");
          link.className = SHORTS_SHELF_LINK_CLASS;
          const { fontSize, fontWeight, lineHeight } = global.getComputedStyle(title);
          Object.assign(link.style, { fontSize, fontWeight, lineHeight });
          title.insertAdjacentElement("afterend", link);
        }
        setShortsLink(link, channelName, channelUrl);
        title.setAttribute(SHORTS_SHELF_TITLE_ATTRIBUTE, "");
      });
    });
  }

  function renderShortsDuration(root, durationSeconds) {
    const thumbnail = root.querySelector("yt-thumbnail-view-model, ytd-thumbnail");
    let badge = root.querySelector(`.${SHORTS_DURATION_CLASS}`);
    let description = root.querySelector(`.${SHORTS_DURATION_TEXT_CLASS}`);
    if (!thumbnail || !durationSeconds) {
      badge?.remove();
      description?.remove();
      return;
    }

    if (!badge) {
      badge = document.createElement("span");
      badge.className = SHORTS_DURATION_CLASS;
      badge.setAttribute("aria-hidden", "true");
    }
    if (badge.parentElement !== thumbnail) {
      thumbnail.appendChild(badge);
    }
    if (!description) {
      description = document.createElement("span");
      description.className = SHORTS_DURATION_TEXT_CLASS;
      root.appendChild(description);
    }

    const duration = formatShortsDuration(durationSeconds);
    if (badge.textContent !== duration) {
      badge.textContent = duration;
    }
    const descriptionText = `Duration ${duration}`;
    if (description.textContent !== descriptionText) {
      description.textContent = descriptionText;
    }
  }

  function formatShortsDuration(seconds) {
    const minutes = Math.floor(seconds / 60);
    return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
  }

  function renderShortsPublishedAgo(root, publishedAgoText) {
    const subhead = getShortsMetadataSubhead(root);
    const existingExtraMetadata = root.querySelector(`.${SHORTS_EXTRA_METADATA_CLASS}`);

    if (subhead) {
      existingExtraMetadata?.remove();
      renderShortsSubheadAge(subhead, publishedAgoText);
      return;
    }

    if (!publishedAgoText) {
      existingExtraMetadata?.remove();
      return;
    }

    renderShortsExtraMetadata(root, publishedAgoText);
  }

  function renderShortsExtraMetadata(root, publishedAgoText) {
    let element = root.querySelector(`.${SHORTS_EXTRA_METADATA_CLASS}`);
    if (!element) {
      element = document.createElement("div");
      element.className = SHORTS_EXTRA_METADATA_CLASS;
    }

    if (element.textContent !== publishedAgoText) {
      element.textContent = publishedAgoText;
      element.title = publishedAgoText;
    }

    if (element.isConnected) {
      return;
    }

    const channelNameElement = root.querySelector(`.${SHORTS_CHANNEL_NAME_CLASS}`);
    if (channelNameElement) {
      channelNameElement.insertAdjacentElement("afterend", element);
      return;
    }

    const title = root.querySelector("h3");
    if (title?.parentElement) {
      title.insertAdjacentElement("afterend", element);
      return;
    }

    root.appendChild(element);
  }

  function getShortsMetadataSubhead(root) {
    return root.querySelector(
      ".shortsLockupViewModelHostOutsideMetadataSubhead, .shortsLockupViewModelHostMetadataSubhead"
    );
  }

  function getShortsSubheadTextElement(subhead) {
    return subhead.querySelector(".ytAttributedStringHost, span[role='text'], span") ?? subhead;
  }

  function renderShortsSubheadAge(subhead, publishedAgoText) {
    const textElement = getShortsSubheadTextElement(subhead);
    let decoration = shortsSubheadDecorations.get(subhead);
    if (decoration && decoration.suffix.parentNode !== textElement) {
      removeShortsSubheadAge(subhead);
      decoration = undefined;
    }

    const nativeText = Array.from(textElement.childNodes)
      .filter((node) => node !== decoration?.suffix)
      .map((node) => node.textContent)
      .join("")
      .trim();
    if (!publishedAgoText || hasRelativePublishAge(nativeText)) {
      removeShortsSubheadAge(subhead);
      return;
    }

    const currentTitle = subhead.getAttribute("title");
    if (!decoration) {
      decoration = {
        suffix: document.createTextNode(""),
        originalTitle: currentTitle,
        appliedTitle: null,
      };
      shortsSubheadDecorations.set(subhead, decoration);
      ownTextNodes.add(decoration.suffix);
      subhead.setAttribute(SHORTS_AGE_ATTRIBUTE, "");
    } else if (currentTitle !== decoration.appliedTitle) {
      decoration.originalTitle = currentTitle;
    }

    const suffixText = nativeText ? ` • ${publishedAgoText}` : publishedAgoText;
    if (decoration.suffix.data !== suffixText) {
      decoration.suffix.data = suffixText;
    }
    if (decoration.suffix !== textElement.lastChild) {
      textElement.appendChild(decoration.suffix);
    }
    decoration.appliedTitle = nativeText + suffixText;
    if (currentTitle !== decoration.appliedTitle) {
      subhead.title = decoration.appliedTitle;
    }
  }

  function hasRelativePublishAge(text) {
    return /\b(?:second|minute|hour|day|week|month|year)s? ago\b|just now/i.test(text);
  }

  function shouldRenderShortsChannelName(pageScope) {
    return pageScope === "home" || pageScope === "subscriptions" || pageScope === "searchResults";
  }

  function enqueueShortsMetadataFetch(videoId) {
    if (shortsMetadataCache.has(videoId) || pendingShortsMetadataVideoIds.has(videoId)) {
      return;
    }

    pendingShortsMetadataVideoIds.add(videoId);
    shortsMetadataQueue.push(videoId);
    processShortsMetadataQueue();
  }

  function processShortsMetadataQueue() {
    while (
      activeShortsMetadataFetchCount < SHORTS_METADATA_FETCH_CONCURRENCY &&
      shortsMetadataQueue.length > 0
    ) {
      const videoId = shortsMetadataQueue.shift();
      activeShortsMetadataFetchCount += 1;

      fetchShortsMetadata(videoId)
        .then((metadata) => {
          shortsMetadataCache.set(videoId, metadata);
        })
        .catch((error) => {
          shortsMetadataCache.set(videoId, null);
          console.warn("Stop YouTube Reruns could not load Shorts metadata.", error);
        })
        .finally(() => {
          activeShortsMetadataFetchCount -= 1;
          pendingShortsMetadataVideoIds.delete(videoId);
          for (const root of shortsRootsByVideoId.get(videoId) ?? []) metadataRoots.add(root);
          scheduleScan();
          processShortsMetadataQueue();
        });
    }
  }

  async function fetchShortsMetadata(videoId) {
    const config = getInnertubeClientConfig();
    const playerMetadata = config
      ? await fetchShortsMetadataFromPlayer(videoId, config).catch(() => null)
      : null;
    if (playerMetadata?.publishDate && playerMetadata.channelName &&
        playerMetadata.channelUrl && playerMetadata.durationSeconds) {
      return playerMetadata;
    }

    let pageMetadata;
    try {
      pageMetadata = await fetchShortsMetadataFromPage(videoId);
    } catch (error) {
      if (playerMetadata) {
        return playerMetadata;
      }
      throw error;
    }

    return {
      publishDate: playerMetadata?.publishDate ?? pageMetadata?.publishDate,
      channelName: playerMetadata?.channelName ?? pageMetadata?.channelName,
      channelUrl: playerMetadata?.channelUrl ?? pageMetadata?.channelUrl,
      durationSeconds: playerMetadata?.durationSeconds ?? pageMetadata?.durationSeconds,
    };
  }

  function getInnertubeClientConfig() {
    if (cachedInnertubeClientConfig) {
      return cachedInnertubeClientConfig;
    }

    const scriptsText = Array.from(document.scripts)
      .map((script) => script.textContent || "")
      .join("\n");
    const apiKey = extractQuotedConfigValue(scriptsText, "INNERTUBE_API_KEY");
    const clientVersion = extractQuotedConfigValue(scriptsText, "INNERTUBE_CLIENT_VERSION");

    if (!apiKey || !clientVersion) {
      return null;
    }

    cachedInnertubeClientConfig = {
      apiKey,
      clientVersion,
      sessionIndex: extractConfigScalar(scriptsText, "SESSION_INDEX") ?? "0",
      delegatedSessionId: extractQuotedConfigValue(scriptsText, "DELEGATED_SESSION_ID"),
    };
    return cachedInnertubeClientConfig;
  }

  // Reads a ytcfg value that is either a bare number or a quoted string.
  function extractConfigScalar(text, key) {
    const match = new RegExp(String.raw`"${key}"\s*:\s*"?(\d+)"?`).exec(text);
    return match ? match[1] : null;
  }

  function extractQuotedConfigValue(text, key) {
    const marker = `"${key}":"`;
    const startIndex = text.indexOf(marker);
    if (startIndex < 0) {
      return null;
    }

    const valueStartIndex = startIndex + marker.length;
    const valueEndIndex = text.indexOf('"', valueStartIndex);
    return valueEndIndex > valueStartIndex ? text.slice(valueStartIndex, valueEndIndex) : null;
  }

  async function fetchShortsMetadataFromPlayer(videoId, config) {
    const response = await fetch(`/youtubei/v1/player?key=${encodeURIComponent(config.apiKey)}`, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: "WEB",
            clientVersion: config.clientVersion,
          },
        },
        videoId,
      }),
    });

    if (!response.ok) {
      return null;
    }

    const metadata = readShortsPlayerMetadata(await response.json(), videoId);
    return metadata && Object.values(metadata).some(Boolean) ? metadata : null;
  }

  function readShortsPlayerMetadata(response, videoId) {
    const details = response?.videoDetails;
    if (details?.videoId && details.videoId !== videoId) {
      return null;
    }

    const microformat = response?.microformat?.playerMicroformatRenderer;
    const publishDate = nonBlankString(microformat?.publishDate) ?? nonBlankString(microformat?.uploadDate);
    const channelName = nonBlankString(microformat?.ownerChannelName) ?? nonBlankString(details?.author);
    const channelUrl = getCreatorShortsUrl(microformat?.ownerProfileUrl, details?.channelId ?? microformat?.externalChannelId);
    const length = details?.lengthSeconds ?? microformat?.lengthSeconds;
    const seconds = typeof length === "number" || /^\d+$/.test(length) ? Number(length) : null;
    const durationSeconds = Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null;
    return { publishDate, channelName, channelUrl, durationSeconds };
  }

  function nonBlankString(value) {
    return typeof value === "string" ? value.trim() || null : null;
  }

  function getCreatorShortsUrl(profileUrl, channelId) {
    if (profileUrl) {
      try {
        const url = new URL(profileUrl, global.location.origin);
        const channelPath = url.pathname.match(/^\/(@[^/]+|channel\/UC[\w-]{22})\/?$/);
        if (url.hostname === "www.youtube.com" && /^https?:$/.test(url.protocol) && channelPath) {
          return `${global.location.origin}/${channelPath[1]}/shorts`;
        }
      } catch (_error) {
        // An invalid profile URL can still have a valid channel ID.
      }
    }

    return /^UC[\w-]{22}$/.test(channelId)
      ? `${global.location.origin}/channel/${channelId}/shorts`
      : null;
  }

  async function fetchShortsMetadataFromPage(videoId) {
    const response = await fetch(`/shorts/${encodeURIComponent(videoId)}`, {
      credentials: "same-origin",
    });

    if (!response.ok) {
      return null;
    }

    const pageHtml = await response.text();
    const metadata = readShortsPlayerMetadata(extractShortsPagePlayerResponse(pageHtml), videoId);
    if (!metadata) {
      return null;
    }

    const publishDate = metadata.publishDate ??
      extractJsonStringValue(pageHtml, "publishDate") ?? extractJsonStringValue(pageHtml, "uploadDate");
    const channelName = metadata.channelName ?? extractJsonStringValue(pageHtml, "ownerChannelName");
    return { ...metadata, channelName, publishDate };
  }

  function extractShortsPagePlayerResponse(pageHtml) {
    const assignment = /\bytInitialPlayerResponse\s*=\s*(?=\{)/.exec(pageHtml);
    if (!assignment) {
      return null;
    }

    const start = assignment.index + assignment[0].length;
    const end = pageHtml.indexOf("</script>", start);
    const script = pageHtml.slice(start, end === -1 ? undefined : end);
    let depth = 0;
    // Match each quoted string as one token so braces in video text are ignored.
    for (const token of script.matchAll(/"(?:[^"\\]|\\.)*"|[{}]/g)) {
      if (token[0] === "{") {
        depth += 1;
      } else if (token[0] === "}" && --depth === 0) {
        try {
          return JSON.parse(script.slice(0, token.index + 1));
        } catch (_error) {
          return null;
        }
      }
    }
    return null;
  }

  function extractJsonStringValue(text, key) {
    const pattern = new RegExp(String.raw`"${key}"\s*:\s*("(?:[^"\\]|\\.)*")`, "g");
    for (const match of text.matchAll(pattern)) {
      const value = nonBlankString(decodeJsonStringValue(match[1].slice(1, -1)));
      if (value) {
        return value;
      }
    }

    const markers = [`"${key}":"`, `\\"${key}\\":\\"`];

    for (const marker of markers) {
      const endMarker = marker.startsWith("\\") ? '\\"' : '"';
      let startIndex = text.indexOf(marker);
      while (startIndex !== -1) {
        const valueStartIndex = startIndex + marker.length;
        const valueEndIndex = text.indexOf(endMarker, valueStartIndex);
        if (valueEndIndex === -1) {
          break;
        }
        const value = nonBlankString(decodeJsonStringValue(text.slice(valueStartIndex, valueEndIndex)));
        if (value) {
          return value;
        }
        startIndex = text.indexOf(marker, valueEndIndex + endMarker.length);
      }
    }

    return null;
  }

  function decodeJsonStringValue(value) {
    try {
      return JSON.parse(`"${value}"`);
    } catch (_error) {
      return value;
    }
  }

  function formatShortsPublishedAgo(publishDate) {
    if (!publishDate) {
      return null;
    }

    const date = new Date(publishDate);
    if (Number.isNaN(date.getTime())) {
      return null;
    }

    const elapsedMs = Math.max(0, Date.now() - date.getTime());
    const elapsedSeconds = Math.floor(elapsedMs / 1000);
    const units = [
      ["year", 365 * 24 * 60 * 60],
      ["month", 30 * 24 * 60 * 60],
      ["week", 7 * 24 * 60 * 60],
      ["day", 24 * 60 * 60],
      ["hour", 60 * 60],
      ["minute", 60],
    ];

    for (const [unit, secondsPerUnit] of units) {
      if (elapsedSeconds >= secondsPerUnit) {
        const value = Math.floor(elapsedSeconds / secondsPerUnit);
        return `${value} ${unit}${value === 1 ? "" : "s"} ago`;
      }
    }

    return "1 minute ago";
  }

  function parseWatchedPercent(segment) {
    if (!segment) {
      return null;
    }

    const inlineWidth = segment.style.width?.trim();
    if (!inlineWidth) {
      return null;
    }

    if (!inlineWidth.endsWith("%")) {
      return null;
    }

    const numericValue = Number.parseFloat(inlineWidth.slice(0, -1));
    return Number.isFinite(numericValue) ? numericValue : null;
  }

  function getWatchedSegment(root) {
    for (const selector of WATCHED_SEGMENT_SELECTORS) {
      const segment = root.querySelector(selector);
      if (segment) {
        return segment;
      }
    }

    return null;
  }

  function isCurrentPlaylistItem(root) {
    if (!root.matches("ytd-playlist-panel-video-renderer")) {
      return false;
    }

    return (
      root.hasAttribute("selected") ||
      root.hasAttribute("current") ||
      root.getAttribute("aria-current") === "true"
    );
  }

  function shouldHideRoot(root, settings) {
    if (isCurrentPlaylistItem(root)) {
      return false;
    }

    const watchedSegment = getWatchedSegment(root);
    if (!watchedSegment) {
      return false;
    }

    if (settings.thresholdPercent === 0) {
      return true;
    }

    const watchedPercent = parseWatchedPercent(watchedSegment);
    if (watchedPercent === null) {
      return false;
    }

    return watchedPercent >= settings.thresholdPercent;
  }

  function isFilteringEnabledForRoot(root, settings, pageScope) {
    switch (pageScope) {
      case "home":
        return settings.enabledOnHome;
      case "subscriptions":
        return settings.enabledOnSubscriptions;
      case "playlist":
        return settings.enabledOnPlaylistPage;
      case "video":
        return root.closest(WATCH_PAGE_SUGGESTIONS_SELECTOR) ? settings.enabledOnVideoPage : false;
      case "watchPlaylist":
        if (root.closest(WATCH_PAGE_PLAYLIST_SELECTOR)) {
          return settings.enabledOnWatchPagePlaylist;
        }

        if (root.closest(WATCH_PAGE_SUGGESTIONS_SELECTOR)) {
          return settings.enabledOnVideoPage;
        }

        return false;
      case "searchResults":
        return settings.enabledOnSearchResults;
      case "channelVideos":
        return settings.enabledOnChannelVideos;
      default:
        return false;
    }
  }

  function applyVisibility(root, shouldHide) {
    if (root.getAttribute(MANAGED_ATTRIBUTE) !== "true") root.setAttribute(MANAGED_ATTRIBUTE, "true");

    if (shouldHide) {
      if (root.getAttribute(HIDDEN_ATTRIBUTE) !== "true") root.setAttribute(HIDDEN_ATTRIBUTE, "true");
      return;
    }

    if (root.hasAttribute(HIDDEN_ATTRIBUTE)) root.removeAttribute(HIDDEN_ATTRIBUTE);
  }

  function getPageStatus() {
    return {
      supported: SUPPORTED_PAGE_SCOPES.has(currentPageScope),
      hiddenCount: Array.from(hiddenRoots).filter((root) => root.isConnected && root.hasAttribute(HIDDEN_ATTRIBUTE)).length,
      revealActive: pageRevealActive,
      pageScope: currentPageScope,
    };
  }

  function shouldHideShort(root, settings) {
    const videoId = getShortsVideoId(root);
    const percent = videoId ? watchedShortPercents[videoId] : undefined;
    return typeof percent === "number" && percent >= settings.thresholdPercent;
  }

  function shortsPlayerVideoId(url = global.location.href) {
    try {
      const pathname = new URL(url, global.location.origin).pathname;
      const match = pathname.match(/^\/shorts\/([A-Za-z0-9_-]{11})\/?$/);
      return match?.[1] ?? null;
    } catch (_error) {
      return null;
    }
  }

  function findShortsVideo() {
    const scoped = Array.from(document.querySelectorAll(
      "ytd-shorts video, #shorts-player video, ytd-reel-video-renderer video",
    ));
    const positive = scoped.find((video) => video.videoWidth > 0);
    if (positive) {
      return positive;
    }
    if (scoped.length) {
      return scoped[0];
    }
    return Array.from(document.querySelectorAll("video")).find((video) => video.videoWidth > 0) ?? null;
  }

  function flushPlayback() {
    if (!activeSettings.enabledGlobally || !playbackVideoId || !playbackSample || playbackSample.percent < 1) {
      return;
    }
    const videoId = playbackVideoId;
    const percent = playbackSample.percent;
    watchedShortPercents[videoId] = Math.max(watchedShortPercents[videoId] ?? 0, percent);
    global.YAWTWatchedShorts.notePlayback(videoId, percent).catch((error) => {
      console.warn("Stop YouTube Reruns could not store Shorts playback.", error);
    });
  }

  function onShortsTimeUpdate(video) {
    if (!activeSettings.enabledGlobally) {
      return;
    }
    const videoId = shortsPlayerVideoId();
    if (!videoId || video !== findShortsVideo()) {
      return;
    }
    if (playbackVideoId && playbackVideoId !== videoId) {
      flushPlayback();
      playbackSample = null;
      playbackVideoId = null;
      return;
    }
    if (playbackVideoId !== videoId) {
      playbackVideoId = videoId;
      playbackSample = null;
    }
    const next = global.YAWTWatchedShorts.nextPlaybackPercent(
      playbackSample,
      video.currentTime,
      video.duration,
    );
    if (!next) {
      return;
    }
    const previousPercent = playbackSample?.percent ?? 0;
    playbackSample = next;
    if (!global.YAWTWatchedShorts.shouldWritePlayback({
      previousPercent,
      nextPercent: next.percent,
      thresholdPercent: activeSettings.thresholdPercent,
      elapsedMs: Date.now() - lastPlaybackWriteAt,
    })) {
      return;
    }
    lastPlaybackWriteAt = Date.now();
    watchedShortPercents[videoId] = Math.max(watchedShortPercents[videoId] ?? 0, next.percent);
    global.YAWTWatchedShorts.notePlayback(videoId, next.percent).catch((error) => {
      console.warn("Stop YouTube Reruns could not store Shorts playback.", error);
    });
    scheduleScan();
  }

  function enqueueDiscovery(root) {
    if (root.nodeType !== Node.ELEMENT_NODE) return;
    discoveryQueue.push({ root, walker: document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT), first: true });
  }

  function markAncestors(node) {
    let element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    while (element) {
      if (element.matches(CANDIDATE_SELECTOR)) dirtyRoots.add(element);
      element = element.parentElement;
    }
  }

  function processRoot(root) {
    if (!root.isConnected) {
      candidateRoots.delete(root);
      forgetShortsRoot(root);
      hiddenRoots.delete(root);
      clearRootState(root);
      return;
    }
    const regular = root.matches(ROOT_SELECTOR) && !root.parentElement?.closest(ROOT_SELECTOR) &&
      Boolean(root.querySelector(CONTENT_LINK_SELECTOR));
    const shorts = root.matches(SHORTS_ROOT_SELECTOR) && !root.parentElement?.closest(SHORTS_ROOT_SELECTOR) &&
      Boolean(root.querySelector(SHORTS_LINK_SELECTOR));
    if (!regular && !shorts) {
      candidateRoots.delete(root);
      forgetShortsRoot(root);
      hiddenRoots.delete(root);
      clearRootState(root);
      return;
    }
    candidateRoots.add(root);
    if (shorts && !shortsRoots.has(root)) {
      shortsRoots.add(root);
      shortsVisibilityObserver.observe(root);
    } else if (!shorts && shortsRoots.has(root)) {
      forgetShortsRoot(root);
    }
    const enabled = activeSettings.enabledGlobally && !pageRevealActive &&
      SUPPORTED_PAGE_SCOPES.has(currentPageScope) && isFilteringEnabledForRoot(root, activeSettings, currentPageScope);
    const hide = enabled && ((regular && shouldHideRoot(root, activeSettings)) ||
      (shorts && shouldHideShort(root, activeSettings)));
    if (enabled) applyVisibility(root, hide);
    else clearRootState(root);
    if (hide) hiddenRoots.add(root); else hiddenRoots.delete(root);
    if (shorts && activeSettings.showShortsPublishDates) syncShortsMetadataRoot(root, currentPageScope);
    else if (root.hasAttribute(SHORTS_VIDEO_ID_ATTRIBUTE)) removeShortsMetadata(root);
  }

  function scanPage() {
    scanTimerId = null;
    if (global.location.href !== lastSeenUrl) {
      const leavingPlayer = Boolean(shortsPlayerVideoId(lastSeenUrl));
      const enteringPlayer = Boolean(shortsPlayerVideoId(global.location.href));
      if (leavingPlayer) {
        flushPlayback();
        playbackSample = null;
        playbackVideoId = null;
        if (!enteringPlayer) startWatchedShortsSync("leave");
      }
      lastSeenUrl = global.location.href;
      pageRevealActive = false;
      clearAllManagedState();
      clearAllShortsMetadataState();
      shortsVisibilityObserver.disconnect();
      candidateRoots.clear();
      shortsRoots.clear();
      visibleShortsRoots.clear();
      metadataRoots.clear();
      shortsRootsByVideoId.clear();
      rootVideoIds = new WeakMap();
      hiddenRoots.clear();
      dirtyRoots.clear();
      discoveryQueue.length = 0;
      mutationBatches.length = 0;
      refreshIterator = null;
      shortsRefreshIterator = null;
      syncCheckPending = true;
      enqueueDiscovery(document.documentElement);
      shelfPending = true;
    }
    currentPageScope = getPageScope();
    ensureStyles();
    if (syncCheckPending) {
      syncCheckPending = false;
      ensureWatchedShortsSync();
    }
    const deadline = performance.now() + SCAN_BUDGET_MS;
    if (shelfPending) {
      shelfPending = false;
      if (activeSettings.showShortsPublishDates) syncChannelHomeShortsShelf();
    }
    // Round-robin intake and work queues so a busy page cannot starve discovered cards.
    while (performance.now() < deadline && (mutationBatches.length || discoveryQueue.length || dirtyRoots.size || refreshIterator || shortsRefreshIterator || metadataRoots.size)) {
      if (mutationBatches.length && mutationTurn) {
        processMutationBatch();
        mutationTurn = false;
        continue;
      }
      mutationTurn = true;
      let worked = false;
      for (let attempts = 0; attempts < 5; attempts++) {
        const turn = workTurn;
        workTurn = (workTurn + 1) % 5;
        if (turn === 0 && dirtyRoots.size) {
          const root = dirtyRoots.values().next().value;
          dirtyRoots.delete(root);
          processRoot(root);
        } else if (turn === 1 && refreshIterator) {
          const next = refreshIterator.next();
          if (next.done) refreshIterator = null; else processRoot(next.value);
        } else if (turn === 2 && shortsRefreshIterator) {
          const next = shortsRefreshIterator.next();
          if (next.done) shortsRefreshIterator = null; else processRoot(next.value);
        } else if (turn === 3 && discoveryQueue.length) {
          const item = discoveryQueue[0];
          const node = item.first ? item.root : item.walker.nextNode();
          item.first = false;
          if (!node) discoveryQueue.shift();
          else if (node.matches(CANDIDATE_SELECTOR)) dirtyRoots.add(node);
        } else if (turn === 4 && metadataRoots.size) {
          const root = metadataRoots.values().next().value;
          metadataRoots.delete(root);
          if (root.isConnected && shortsRoots.has(root) && activeSettings.showShortsPublishDates) {
            syncShortsMetadataRoot(root, currentPageScope);
          }
        } else {
          continue;
        }
        worked = true;
        break;
      }
      if (!worked && mutationBatches.length) mutationTurn = true;
    }
    if (mutationBatches.length || discoveryQueue.length || dirtyRoots.size || refreshIterator || shortsRefreshIterator || metadataRoots.size || shelfPending || syncCheckPending) scheduleScan(0);
  }

  function refreshAll(discover = false) {
    // Keep a broad refresh independent of a later Shorts-only storage update.
    refreshIterator = candidateRoots.values();
    if (discover) enqueueDiscovery(document.documentElement);
    shelfPending = true;
    scheduleScan();
  }

  function startWatchedShortsSync(reason) {
    if (!activeSettings.enabledGlobally) {
      return;
    }
    if (historySyncRunning) {
      if (reason === "settings") historyRangeSyncPending = true;
      return;
    }
    const config = getInnertubeClientConfig();
    if (!config) {
      return;
    }
    const historyMonths = activeSettings.historyMonths;
    historySyncRunning = true;
    global.YAWTWatchedShorts.syncHistory({
      apiKey: config.apiKey,
      clientVersion: config.clientVersion,
      sessionIndex: config.sessionIndex,
      delegatedSessionId: config.delegatedSessionId,
      reason,
      historyMonths,
      isRangeCurrent: () => activeSettings.historyMonths === historyMonths,
      shouldContinue: () => activeSettings.enabledGlobally && activeSettings.historyMonths === historyMonths,
    }).catch((error) => {
      console.warn("Stop YouTube Reruns could not read Watch History.", error);
    }).finally(() => {
      historySyncRunning = false;
      if (historyRangeSyncPending) {
        historyRangeSyncPending = false;
        startWatchedShortsSync("settings");
      }
    });
  }

  function ensureWatchedShortsSync() {
    if (historySyncStarted || !activeSettings.enabledGlobally) {
      return;
    }
    if (!getInnertubeClientConfig()) {
      return;
    }
    historySyncStarted = true;
    startWatchedShortsSync("startup");
    global.setInterval(() => {
      startWatchedShortsSync("interval");
    }, global.YAWTWatchedShorts.RECENT_FETCH_INTERVAL_MS);
  }

  function scheduleScan(delay = 100) {
    if (scanTimerId !== null || scanFrameId !== null) return;
    if (document.visibilityState === "hidden") {
      scanTimerId = global.setTimeout(runHiddenScan, delay);
      return;
    }
    scanFrameId = global.requestAnimationFrame(() => {
      scanFrameId = null;
      // Use a separate task so Chrome can render before filtering.
      scanTimerId = global.setTimeout(scanPage, 0);
    });
  }

  function runHiddenScan() {
    if (document.visibilityState !== "hidden") {
      // A background timer can fire after the tab becomes visible.
      scanTimerId = null;
      scheduleScan(0);
      return;
    }
    scanPage();
  }

  function attachNavigationListeners() {
    ["yt-navigate-finish", "yt-page-data-updated", "popstate", "hashchange"].forEach((eventName) => {
      global.addEventListener(eventName, () => {
        if (global.location.href !== lastSeenUrl) scheduleScan();
      }, { passive: true });
    });

  }

  function isOwnNode(node) {
    if (ownTextNodes.has(node)) return true;
    const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    if (element?.closest(SHORTS_METADATA_ELEMENTS + ", ." + SHORTS_SHELF_LINK_CLASS)) return true;
    const subhead = element?.closest(`[${SHORTS_AGE_ATTRIBUTE}]`);
    return Boolean(subhead && shortsSubheadDecorations.get(subhead)?.suffix === node);
  }

  function processMutationBatch() {
    const batch = mutationBatches[0];
    const mutation = batch.records[batch.index];
    if (!mutation) { mutationBatches.shift(); return; }
    const { type, target, attributeName } = mutation;
    if (isOwnNode(target)) { batch.index++; batch.nodeIndex = 0; return; }
    if (type === "childList") {
      const added = mutation.addedNodes;
      const removed = mutation.removedNodes;
      const index = batch.nodeIndex++;
      const node = index < added.length ? added[index] : removed[index - added.length];
      if (node) {
        if (!isOwnNode(node)) {
          if (!batch.marked) { markAncestors(target); batch.marked = true; }
          enqueueDiscovery(node);
          if (node.nodeName === "SCRIPT" || target.nodeName === "SCRIPT") syncCheckPending = true;
          if (CHANNEL_HOME_PATH.test(global.location.pathname)) shelfPending = true;
        }
      } else { batch.index++; batch.nodeIndex = 0; batch.marked = false; }
    } else {
      if ((type === "characterData" && target.parentElement?.closest(`[${SHORTS_AGE_ATTRIBUTE}]`)) ||
          (type === "attributes" && ((attributeName === "style" && target.matches(WATCHED_SEGMENT_SELECTOR)) ||
            (attributeName === "href" && target.closest(CANDIDATE_SELECTOR)) ||
            target.matches("ytd-playlist-panel-video-renderer")))) markAncestors(target);
      batch.index++;
      batch.nodeIndex = 0;
    }
  }

  function attachMutationObserver() {
    const observer = new MutationObserver((records) => {
      mutationBatches.push({ records, index: 0, nodeIndex: 0 });
      scheduleScan();
    });
    observer.observe(document.documentElement, {
      childList: true, subtree: true, characterData: true, attributes: true,
      attributeFilter: ["style", "href", "selected", "current", "aria-current"],
    });
  }

  function handleVisibilityChange() {
    if (document.visibilityState !== "hidden") return;
    flushPlayback();
    if (scanFrameId === null && scanTimerId === null) return;

    if (scanFrameId !== null) global.cancelAnimationFrame(scanFrameId);
    if (scanTimerId !== null) global.clearTimeout(scanTimerId);
    scanFrameId = null;
    scanTimerId = null;
    scheduleScan(0);
  }

  function attachMessageListener() {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message?.type === "yawt:getPageStatus") {
        sendResponse(getPageStatus());
        return;
      }

      if (message?.type === "yawt:revealCurrentPage") {
        pageRevealActive = true;
        hiddenRoots.clear();
        clearAllManagedState();
        sendResponse(getPageStatus());
      }
    });
  }

  async function start() {
    activeSettings = await readSettings();
    shortsVisibilityObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const root = entry.target;
        if (!shortsRoots.has(root)) continue;
        if (entry.isIntersecting) {
          visibleShortsRoots.add(root);
          metadataRoots.add(root);
        } else {
          visibleShortsRoots.delete(root);
          metadataRoots.delete(root);
        }
      }
      if (metadataRoots.size) scheduleScan();
    });
    attachNavigationListeners();
    attachMutationObserver();
    attachMessageListener();
    subscribeToSettingsChanges(async (_settings, changes) => {
      activeSettings = await readSettings();
      if (changes.historyMonths && changes.historyMonths.oldValue !== changes.historyMonths.newValue && historySyncStarted) {
        startWatchedShortsSync("settings");
      }
      if (!activeSettings.showShortsPublishDates) clearAllShortsMetadataState();
      syncCheckPending = true;
      refreshAll();
    });
    try {
      watchedShortPercents = (await global.YAWTWatchedShorts.loadRecord()).percents;
    } catch (error) {
      console.warn("Stop YouTube Reruns could not read stored Shorts.", error);
      watchedShortPercents = {};
    }
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local" || !changes[global.YAWTWatchedShorts.STORAGE_KEY]) {
        return;
      }
      const nextPercents = changes[global.YAWTWatchedShorts.STORAGE_KEY].newValue?.percents ?? {};
      const previousPercents = changes[global.YAWTWatchedShorts.STORAGE_KEY].oldValue?.percents ?? {};
      if (Object.keys(nextPercents).length === Object.keys(previousPercents).length &&
          Object.keys(nextPercents).every((id) => nextPercents[id] === previousPercents[id])) return;
      watchedShortPercents = nextPercents;
      shortsRefreshIterator = shortsRoots.values();
      scheduleScan();
    });
    document.addEventListener("timeupdate", (event) => {
      if (event.target instanceof HTMLVideoElement) {
        onShortsTimeUpdate(event.target);
      }
    }, true);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    refreshAll(true);
    ensureWatchedShortsSync();
  }

  start().catch((error) => {
    console.error("Stop YouTube Reruns failed to start.", error);
  });
})(globalThis);
