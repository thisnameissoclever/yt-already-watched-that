(function initWatchedShorts(global) {
  const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;
  const SHORTS_URL_PATTERN = /\/shorts\/([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/;
  const PLAYBACK_WRITE_INTERVAL_MS = 2000;
  const STORAGE_KEY = "watchedShorts";
  const HISTORY_PAGE_BUDGET = 20;
  const RECENT_FETCH_INTERVAL_MS = 10 * 60 * 1000;
  const LEAVE_FETCH_INTERVAL_MS = 30 * 1000;
  const SYNC_LOCK_MS = 2 * 60 * 1000;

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

  function keyMarksBadgeZone(key) {
    return /badge|overlay/i.test(key);
  }

  function subtreeHasShortsBadge(node, depth, inBadgeZone) {
    if (!node || typeof node !== "object" || depth > 40) {
      return false;
    }
    if (Array.isArray(node)) {
      return node.some((entry) => subtreeHasShortsBadge(entry, depth + 1, inBadgeZone));
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "contents" || key === "items") {
        continue;
      }
      const zone = inBadgeZone || keyMarksBadgeZone(key);
      if (/shorts(?:badge|overlay)/i.test(key) || (zone && textIsShorts(value))) {
        return true;
      }
      if (subtreeHasShortsBadge(value, depth + 1, zone)) {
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

  function nextPlaybackPercent(previousSample, currentTime, duration) {
    if (!Number.isFinite(duration) || duration <= 0) {
      return null;
    }
    if (!Number.isFinite(currentTime) || currentTime < 0) {
      return null;
    }
    if (!previousSample && currentTime === 0) {
      return null;
    }

    const previousPercent = previousSample?.percent ?? 0;
    const previousTime = previousSample?.currentTime ?? 0;
    let percent = previousPercent;
    const looped = Boolean(previousSample) &&
      previousTime / duration >= 0.9 &&
      currentTime < previousTime - 1;
    if (currentTime >= duration - 0.25 || looped) {
      percent = 100;
    } else if (currentTime > 0) {
      percent = Math.max(percent, Math.floor((currentTime / duration) * 100), 1);
    }

    return { currentTime, percent };
  }

  function shouldWritePlayback({ previousPercent, nextPercent, thresholdPercent, elapsedMs }) {
    if (nextPercent < 1 || nextPercent === previousPercent) {
      return false;
    }
    if (nextPercent >= 100) {
      return true;
    }
    if (previousPercent < thresholdPercent && nextPercent >= thresholdPercent) {
      return true;
    }
    return elapsedMs >= PLAYBACK_WRITE_INTERVAL_MS;
  }

  function emptyRecord() {
    return {
      percents: {},
      continuationToken: null,
      backfillComplete: false,
      lastRecentFetchAt: 0,
      syncLockUntil: 0,
    };
  }

  function storedPercent(value) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) {
      return null;
    }
    const percent = Math.floor(numeric);
    if (percent < 1) {
      return null;
    }
    return Math.min(100, percent);
  }

  function normalizeRecord(value) {
    const record = emptyRecord();
    if (!value || typeof value !== "object") {
      return record;
    }
    for (const [id, percent] of Object.entries(value.percents ?? {})) {
      const stored = isVideoId(id) ? storedPercent(percent) : null;
      if (stored !== null) {
        record.percents[id] = stored;
      }
    }
    record.continuationToken = typeof value.continuationToken === "string" && value.continuationToken
      ? value.continuationToken
      : null;
    record.backfillComplete = value.backfillComplete === true;
    record.lastRecentFetchAt = Number.isFinite(value.lastRecentFetchAt) ? value.lastRecentFetchAt : 0;
    record.syncLockUntil = Number.isFinite(value.syncLockUntil) ? value.syncLockUntil : 0;
    return record;
  }

  function mergePercents(current, incoming) {
    const percents = { ...current };
    for (const [id, value] of Object.entries(incoming)) {
      const percent = isVideoId(id) ? storedPercent(value) : null;
      if (percent === null) {
        continue;
      }
      percents[id] = Math.max(percents[id] ?? 0, percent);
    }
    return percents;
  }

  function historyPercents(videoIds) {
    return Object.fromEntries(videoIds.map((id) => [id, 100]));
  }

  function applyRecent(record, parsed, now) {
    if (!parsed.recognized) {
      return record;
    }
    const next = {
      ...record,
      percents: mergePercents(record.percents, historyPercents(parsed.videoIds)),
      lastRecentFetchAt: now,
    };
    if (!record.continuationToken) {
      next.continuationToken = parsed.continuationToken;
      next.backfillComplete = parsed.continuationToken ? record.backfillComplete : true;
    }
    return next;
  }

  function applyBackfill(record, parsed) {
    if (!parsed.recognized) {
      return record;
    }
    const next = {
      ...record,
      percents: mergePercents(record.percents, historyPercents(parsed.videoIds)),
    };
    if (parsed.continuationToken) {
      next.continuationToken = parsed.continuationToken;
      return next;
    }
    next.continuationToken = null;
    next.backfillComplete = true;
    return next;
  }

  async function loadRecord() {
    const stored = await chrome.storage.local.get(STORAGE_KEY);
    return normalizeRecord(stored[STORAGE_KEY]);
  }

  const SYNC_RECORD_FIELDS = [
    "continuationToken",
    "backfillComplete",
    "lastRecentFetchAt",
    "syncLockUntil",
  ];

  let saveChain = Promise.resolve();

  function enqueueSave(work) {
    const run = saveChain.then(work, work);
    saveChain = run.then(() => undefined, () => undefined);
    return run;
  }

  async function saveRecord(record, fields) {
    return enqueueSave(async () => {
      const current = await loadRecord();
      const next = {
        ...current,
        percents: mergePercents(current.percents, record.percents ?? {}),
      };
      for (const field of fields) {
        next[field] = record[field];
      }
      await chrome.storage.local.set({ [STORAGE_KEY]: next });
      return next;
    });
  }

  async function notePlayback(videoId, percent) {
    const stored = isVideoId(videoId) ? storedPercent(percent) : null;
    if (stored === null) {
      return;
    }
    try {
      const current = await loadRecord();
      if ((current.percents[videoId] ?? 0) >= stored) {
        return;
      }
      await saveRecord({ percents: { [videoId]: stored } }, []);
    } catch (error) {
      console.warn("Stop YouTube Reruns could not store Shorts playback.", error);
    }
  }

  function warnHistoryFailure(error) {
    console.warn("Stop YouTube Reruns could not read Watch History.", error);
  }

  function readCookie(cookieText, name) {
    for (const part of String(cookieText || "").split(";")) {
      const separator = part.indexOf("=");
      if (separator > 0 && part.slice(0, separator).trim() === name) {
        return part.slice(separator + 1).trim();
      }
    }
    return "";
  }

  function findSapisid(cookieText) {
    return readCookie(cookieText, "SAPISID") || readCookie(cookieText, "__Secure-3PAPISID");
  }

  async function buildHistoryHeaders({ sapisid, origin, timestamp, cryptoImpl, sessionIndex, delegatedSessionId }) {
    const input = new TextEncoder().encode(timestamp + " " + sapisid + " " + origin);
    const digest = await cryptoImpl.subtle.digest("SHA-1", input);
    const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const headers = {
      "content-type": "application/json",
      authorization: "SAPISIDHASH " + timestamp + "_" + hash,
      "x-origin": origin,
      "x-goog-authuser": String(sessionIndex),
    };
    if (delegatedSessionId) {
      headers["x-goog-pageid"] = delegatedSessionId;
    }
    return headers;
  }

  function clearContinuation(record, lockUntil) {
    return saveRecord({ ...record, continuationToken: null, syncLockUntil: lockUntil }, SYNC_RECORD_FIELDS);
  }

  async function syncHistory({
    apiKey,
    clientVersion,
    sessionIndex = "0",
    delegatedSessionId,
    reason,
    fetchImpl = global.fetch,
    now = Date.now(),
    shouldContinue,
    cookieSource = () => global.document.cookie,
    origin = global.location?.origin,
    clock = Date.now,
    cryptoImpl = global.crypto,
  }) {
    // Without a SAPISID cookie the user is signed out and YouTube returns a page with no history.
    const sapisid = findSapisid(cookieSource());
    if (!sapisid) {
      try {
        return await loadRecord();
      } catch (error) {
        warnHistoryFailure(error);
        return emptyRecord();
      }
    }

    let initial;
    try {
      initial = await loadRecord();
    } catch (error) {
      warnHistoryFailure(error);
      return emptyRecord();
    }
    if (initial.syncLockUntil > now) {
      return initial;
    }

    let record = { ...initial, percents: { ...initial.percents }, syncLockUntil: now + SYNC_LOCK_MS };
    let lockUntil = record.syncLockUntil;
    let locked = false;

    const stopped = () => typeof shouldContinue === "function" && !shouldContinue();

    const fetchPage = async (extra) => {
      if (stopped()) {
        return null;
      }
      const nextLock = Date.now() + SYNC_LOCK_MS;
      record = await saveRecord({ ...record, syncLockUntil: nextLock }, SYNC_RECORD_FIELDS);
      lockUntil = record.syncLockUntil;
      const response = await fetchImpl("/youtubei/v1/browse?key=" + encodeURIComponent(apiKey), {
        method: "POST",
        credentials: "same-origin",
        headers: await buildHistoryHeaders({
          sapisid,
          origin,
          timestamp: Math.floor(clock() / 1000),
          cryptoImpl,
          sessionIndex,
          delegatedSessionId,
        }),
        body: JSON.stringify({
          context: { client: { clientName: "WEB", clientVersion } },
          ...extra,
        }),
      });
      if (!response.ok) {
        const failure = new Error("Watch History request failed.");
        failure.status = response.status;
        throw failure;
      }
      return response.json();
    };

    try {
      record = await saveRecord(record, SYNC_RECORD_FIELDS);
      locked = true;

      const recentDue = record.lastRecentFetchAt === 0 ||
        now - record.lastRecentFetchAt >= RECENT_FETCH_INTERVAL_MS;
      const leaveDue = reason === "leave" && now - record.lastRecentFetchAt >= LEAVE_FETCH_INTERVAL_MS;
      if ((recentDue || leaveDue) && !stopped()) {
        const payload = await fetchPage({ browseId: "FEhistory" });
        if (payload) {
          const parsed = parseHistoryBrowse(payload);
          record = { ...applyRecent(record, parsed, now), syncLockUntil: lockUntil };
          record = await saveRecord(record, SYNC_RECORD_FIELDS);
        }
      }

      let pages = 0;
      while (!record.backfillComplete && record.continuationToken && pages < HISTORY_PAGE_BUDGET && !stopped()) {
        // A stored token can expire or belong to another account. A 4xx or an unrecognized
        // page means it will never work, so drop it and let the next recent fetch reseed it.
        let payload;
        try {
          payload = await fetchPage({ continuation: record.continuationToken });
        } catch (error) {
          // 408 and 429 are temporary, so they keep the token like a 5xx.
          if (error.status >= 400 && error.status <= 499 && error.status !== 408 && error.status !== 429) {
            record = await clearContinuation(record, lockUntil);
          }
          throw error;
        }
        if (!payload) {
          break;
        }
        const parsed = parseHistoryBrowse(payload);
        if (!parsed.recognized) {
          record = await clearContinuation(record, lockUntil);
          break;
        }
        record = { ...applyBackfill(record, parsed), syncLockUntil: lockUntil };
        record = await saveRecord(record, SYNC_RECORD_FIELDS);
        pages += 1;
      }
    } catch (error) {
      warnHistoryFailure(error);
    } finally {
      if (locked) {
        try {
          const latest = await loadRecord();
          if (latest.syncLockUntil === lockUntil) {
            await saveRecord({ ...latest, syncLockUntil: 0 }, SYNC_RECORD_FIELDS);
          }
        } catch (error) {
          warnHistoryFailure(error);
        }
      }
    }

    try {
      return await loadRecord();
    } catch (error) {
      warnHistoryFailure(error);
      return emptyRecord();
    }
  }

  global.YAWTWatchedShorts = {
    STORAGE_KEY,
    HISTORY_PAGE_BUDGET,
    RECENT_FETCH_INTERVAL_MS,
    LEAVE_FETCH_INTERVAL_MS,
    SYNC_LOCK_MS,
    PLAYBACK_WRITE_INTERVAL_MS,
    parseHistoryBrowse,
    nextPlaybackPercent,
    shouldWritePlayback,
    emptyRecord,
    loadRecord,
    notePlayback,
    syncHistory,
  };
})(globalThis);
