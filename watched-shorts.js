(function initWatchedShorts(global) {
  const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;
  const SHORTS_URL_PATTERN = /\/shorts\/([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/;

  function isVideoId(value) {
    return typeof value === "string" && VIDEO_ID_PATTERN.test(value);
  }

  function walk(value, visit, depth) {
    if (!value || typeof value !== "object" || depth > 40) {
      return;
    }
    visit(value);
    const children = Array.isArray(value) ? value : Object.values(value);
    children.forEach((child) => walk(child, visit, depth + 1));
  }

  function continuationFrom(payload) {
    const tokens = [];
    walk(payload, (value) => {
      const token = value.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token
        ?? value.continuationItemViewModel?.continuationEndpoint?.continuationCommand?.token;
      if (typeof token === "string" && token) {
        tokens.push(token);
      }
    }, 0);
    return tokens.length ? tokens[tokens.length - 1] : null;
  }

  function collectItemLists(node, lists, depth) {
    if (!node || typeof node !== "object" || depth > 40) {
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((entry) => collectItemLists(entry, lists, depth + 1));
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if ((key === "contents" || key === "items") && Array.isArray(value)) {
        lists.push(value);
      }
      collectItemLists(value, lists, depth + 1);
    }
  }

  function textIsShorts(value) {
    return typeof value === "string" && value.trim().toLowerCase() === "shorts";
  }

  function subtreeHasShortsBadge(node, depth) {
    if (!node || typeof node !== "object" || depth > 40) {
      return false;
    }
    if (Array.isArray(node)) {
      return node.some((entry) => subtreeHasShortsBadge(entry, depth + 1));
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "contents" || key === "items") {
        continue;
      }
      if (/shorts(?:badge|overlay)/i.test(key) || textIsShorts(value)) {
        return true;
      }
      if (subtreeHasShortsBadge(value, depth + 1)) {
        return true;
      }
    }
    return false;
  }

  function findReelId(node, depth) {
    if (!node || typeof node !== "object" || depth > 40) {
      return null;
    }
    if (isVideoId(node.reelWatchEndpoint?.videoId)) {
      return node.reelWatchEndpoint.videoId;
    }
    const children = Array.isArray(node) ? node : Object.values(node);
    for (const child of children) {
      const found = findReelId(child, depth + 1);
      if (found) {
        return found;
      }
    }
    return null;
  }

  function findShortsUrlId(node, depth) {
    if (depth > 40) {
      return null;
    }
    if (typeof node === "string") {
      return SHORTS_URL_PATTERN.exec(node)?.[1] ?? null;
    }
    if (!node || typeof node !== "object") {
      return null;
    }
    const children = Array.isArray(node) ? node : Object.values(node);
    for (const child of children) {
      const found = findShortsUrlId(child, depth + 1);
      if (found) {
        return found;
      }
    }
    return null;
  }

  function findVideoId(node, depth) {
    if (!node || typeof node !== "object" || depth > 40) {
      return null;
    }
    if (Array.isArray(node)) {
      for (const entry of node) {
        const found = findVideoId(entry, depth + 1);
        if (found) {
          return found;
        }
      }
      return null;
    }
    if (isVideoId(node.videoId)) {
      return node.videoId;
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "contents" || key === "items") {
        continue;
      }
      const found = findVideoId(value, depth + 1);
      if (found) {
        return found;
      }
    }
    return null;
  }

  function shortIdFromItem(item) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return null;
    }
    const reelId = findReelId(item, 0);
    if (reelId) {
      return reelId;
    }
    const urlId = findShortsUrlId(item, 0);
    if (urlId) {
      return urlId;
    }
    if (!subtreeHasShortsBadge(item, 0)) {
      return null;
    }
    return findVideoId(item, 0);
  }

  function parseHistoryBrowse(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return { recognized: false, videoIds: [], continuationToken: null };
    }

    const lists = [];
    collectItemLists(payload, lists, 0);
    const continuationToken = continuationFrom(payload);
    const recognized = lists.length > 0 || continuationToken !== null;
    const seen = new Set();
    const videoIds = [];
    for (const list of lists) {
      for (const item of list) {
        const id = shortIdFromItem(item);
        if (id && !seen.has(id)) {
          seen.add(id);
          videoIds.push(id);
        }
      }
    }
    return { recognized, videoIds, continuationToken };
  }

  global.YAWTWatchedShorts = {
    parseHistoryBrowse,
  };
})(globalThis);
