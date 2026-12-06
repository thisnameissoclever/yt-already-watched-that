(function initWatchedShorts(global) {
  const VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;
  const PLAYBACK_WRITE_INTERVAL_MS = 2000;
  const STORAGE_KEY = "watchedShorts";
  const HISTORY_PAGE_BUDGET = 4;
  const BATCH_COOLDOWN_MS = 30 * 1000;
  const UNCERTAIN_RETRY_MS = 10 * 60 * 1000;
  const RECENT_FETCH_INTERVAL_MS = 10 * 60 * 1000;
  const LEAVE_FETCH_INTERVAL_MS = 30 * 1000;
  const SYNC_LOCK_MS = 2 * 60 * 1000;

  function isVideoId(value) {
    return typeof value === "string" && VIDEO_ID_PATTERN.test(value);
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
      historyVersion: 2,
      coveredThroughDay: null,
      historyExhausted: false,
      historyIncomplete: false,
      uncertainHeadAt: 0,
      uncertainBackfillAt: 0,
      uncertainRefreshAt: 0,
      historyTarget: null,
      boundaryHead: false,
      backfillPreviousDay: null,
      lastBatchAt: 0,
      headSignature: [],
      pendingHeadSignature: [],
      refreshSignature: [],
      refreshSinceDay: null,
      lastHeadAttemptAt: 0,
      refreshToken: null,
      refreshPreviousDay: null,
      refreshAnchor: null,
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
    record.historyVersion = value.historyVersion === 2 ? 2 : 1;
    record.coveredThroughDay = typeof value.coveredThroughDay === "string" ? value.coveredThroughDay : null;
    record.historyExhausted = value.historyExhausted === true;
    record.historyIncomplete = value.historyIncomplete === true;
    for (const field of ["uncertainHeadAt", "uncertainBackfillAt", "uncertainRefreshAt"]) {
      record[field] = Number.isFinite(value[field]) ? value[field] : 0;
    }
    record.historyTarget = [1, 3, 6, 12, "all"].includes(value.historyTarget) ? value.historyTarget : null;
    record.boundaryHead = value.boundaryHead === true;
    record.backfillPreviousDay = typeof value.backfillPreviousDay === "string" ? value.backfillPreviousDay : null;
    record.lastBatchAt = Number.isFinite(value.lastBatchAt) ? value.lastBatchAt : 0;
    for (const field of ["refreshToken", "refreshPreviousDay", "refreshSinceDay"]) {
      record[field] = typeof value[field] === "string" && value[field] ? value[field] : null;
    }
    for (const field of ["headSignature", "pendingHeadSignature", "refreshSignature"]) {
      record[field] = Array.isArray(value[field]) ? value[field].filter((row) =>
        row && isVideoId(row.videoId) && typeof row.day === "string").slice(0, 5) : [];
    }
    record.lastHeadAttemptAt = Number.isFinite(value.lastHeadAttemptAt) ? value.lastHeadAttemptAt : 0;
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

  async function loadRecord() {
    const stored = await chrome.storage.local.get(STORAGE_KEY);
    return normalizeRecord(stored[STORAGE_KEY]);
  }

  const SYNC_RECORD_FIELDS = [
    "continuationToken",
    "backfillComplete",
    "lastRecentFetchAt",
    "syncLockUntil", "historyVersion", "coveredThroughDay", "historyExhausted",
    "backfillPreviousDay", "lastBatchAt", "refreshToken", "boundaryHead", "historyIncomplete", "historyTarget",
    "uncertainHeadAt", "uncertainBackfillAt", "uncertainRefreshAt",
    "refreshPreviousDay", "refreshSinceDay", "headSignature", "refreshSignature",
    "pendingHeadSignature", "lastHeadAttemptAt",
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

  function localDay(timestamp) {
    const date = new Date(timestamp);
    const pad = (part) => String(part).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  function headSignature(parsed) {
    return (parsed.historyRows || []).filter((row) => row.day && isVideoId(row.videoId)).slice(0, 5);
  }

  function overlaps(rows, signature) {
    if (!signature.length) {
      return false;
    }
    const needed = Math.min(signature.length, 2);
    return rows.some((row, index) => signature.slice(0, needed).every((item, offset) =>
      rows[index + offset]?.videoId === item.videoId && rows[index + offset]?.day === item.day));
  }

  async function syncHistoryCore({
    apiKey, clientVersion, sessionIndex = "0", delegatedSessionId, reason,
    fetchImpl = global.fetch, now = Date.now(), shouldContinue, isRangeCurrent,
    cookieSource = () => global.document.cookie, origin = global.location?.origin,
    clock = Date.now, cryptoImpl = global.crypto, historyMonths = 3,
  }) {
    const sapisid = findSapisid(cookieSource());
    let record;
    try {
      record = await loadRecord();
    } catch (error) {
      warnHistoryFailure(error);
      return emptyRecord();
    }
    if (!sapisid || record.syncLockUntil > now) {
      return record;
    }
    if (record.historyVersion !== 2) {
      // A legacy cursor does not carry its last dated section. Reseed from the head.
      record.historyVersion = 2;
      record.continuationToken = null;
      record.backfillComplete = false;
      record.lastRecentFetchAt = 0;
    }
    const parser = global.YAWTHistoryParser;
    const months = [1, 3, 6, 12, "all"].includes(historyMonths) ? historyMonths : 3;
    const cutoffDay = parser.cutoffDayForMonths(now, months);
    if (!record.historyExhausted && record.backfillComplete &&
        !(record.historyIncomplete && record.historyTarget === months) &&
        (!record.coveredThroughDay || cutoffDay === null || cutoffDay < record.coveredThroughDay)) {
      record.backfillComplete = false;
      if (record.boundaryHead || !record.continuationToken) {
        record.lastRecentFetchAt = 0;
        record.boundaryHead = false;
      }
    }
    const retryDue = (timestamp) => reason === "settings" || !timestamp || now - timestamp >= UNCERTAIN_RETRY_MS;
    const headAttemptDue = (reason === "settings" || !record.lastHeadAttemptAt ||
      now - record.lastHeadAttemptAt >= BATCH_COOLDOWN_MS) && retryDue(record.uncertainHeadAt);
    const recentDue = headAttemptDue && (!record.lastRecentFetchAt ||
      now - record.lastRecentFetchAt >= RECENT_FETCH_INTERVAL_MS ||
      (reason === "leave" && now - record.lastRecentFetchAt >= LEAVE_FETCH_INTERVAL_MS) ||
      Boolean(record.uncertainHeadAt));
    const batchDue = reason === "settings" || !record.lastBatchAt || now - record.lastBatchAt >= BATCH_COOLDOWN_MS;
    const continuationDue = record.refreshToken ? retryDue(record.uncertainRefreshAt) :
      (!record.backfillComplete && record.continuationToken && retryDue(record.uncertainBackfillAt));
    if (!recentDue && (!batchDue || !continuationDue || !retryDue(record.uncertainHeadAt))) {
      return record;
    }
    const stopped = () => typeof shouldContinue === "function" && !shouldContinue();
    let lockUntil = now + SYNC_LOCK_MS;
    let locked = false;
    let pages = 0;
    let uncertainHeadThisRun = false;
    const staleRange = Symbol("stale history range");
    const fetchPage = async (extra) => {
      lockUntil = Date.now() + SYNC_LOCK_MS;
      record = await saveRecord({ ...record, syncLockUntil: lockUntil }, SYNC_RECORD_FIELDS);
      const localDate = new Date(now);
      const response = await fetchImpl("/youtubei/v1/browse?key=" + encodeURIComponent(apiKey), {
        method: "POST", credentials: "same-origin",
        headers: await buildHistoryHeaders({ sapisid, origin, timestamp: Math.floor(clock() / 1000),
          cryptoImpl, sessionIndex, delegatedSessionId }),
        body: JSON.stringify({ context: { client: { clientName: "WEB", clientVersion,
          hl: "en", gl: "US", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          utcOffsetMinutes: -localDate.getTimezoneOffset() } }, ...extra }),
      });
      if (typeof isRangeCurrent === "function" && !isRangeCurrent()) {
        throw staleRange;
      }
      if (!response.ok) {
        const error = new Error("Watch History request failed.");
        error.status = response.status;
        throw error;
      }
      const payload = await response.json();
      if (typeof isRangeCurrent === "function" && !isRangeCurrent()) {
        throw staleRange;
      }
      return payload;
    };
    const parse = (payload, previousDay, limit = cutoffDay) =>
      parser.parseHistoryBrowse(payload, { now, cutoffDay: limit, previousDay });
    const merge = (parsed) => {
      record.percents = mergePercents(record.percents, historyPercents(parsed.videoIds));
    };
    try {
      record = await saveRecord({ ...record, syncLockUntil: lockUntil }, SYNC_RECORD_FIELDS);
      locked = true;
      if (recentDue && !record.refreshToken && !stopped()) {
        record.lastHeadAttemptAt = now;
        record = await saveRecord(record, SYNC_RECORD_FIELDS);
        const parsed = parse(await fetchPage({ browseId: "FEhistory" }), null);
        pages++;
        if (parsed.recognized) {
          merge(parsed);
          if (parsed.unknownDates && cutoffDay !== null) {
            record.historyIncomplete = true;
            record.uncertainHeadAt = now;
            uncertainHeadThisRun = true;
            record = await saveRecord(record, SYNC_RECORD_FIELDS);
          } else {
            const repaired = Boolean(record.uncertainHeadAt);
            record.uncertainHeadAt = 0;
            if (repaired && !record.uncertainBackfillAt && !record.uncertainRefreshAt) record.historyIncomplete = false;
            const signature = record.refreshSignature.length ? record.refreshSignature : record.headSignature;
            const sinceDay = record.refreshSinceDay || (record.lastRecentFetchAt ? localDay(record.lastRecentFetchAt) : null);
            const newSignature = headSignature(parsed);
            const passedDay = sinceDay && parsed.oldestDay && parsed.oldestDay < sinceDay;
            if (sinceDay && !overlaps(parsed.historyRows || [], signature) &&
                parsed.continuationToken && !parsed.reachedCutoff && !passedDay) {
              record.refreshToken = parsed.continuationToken;
              record.refreshPreviousDay = parsed.lastDay;
              record.refreshSignature = signature;
              record.refreshSinceDay = sinceDay;
              record.pendingHeadSignature = newSignature;
            } else {
              if (newSignature.length) record.headSignature = newSignature;
              record.refreshSignature = [];
              record.refreshSinceDay = null;
              record.pendingHeadSignature = [];
            }
            record.lastRecentFetchAt = now;
            if (!record.backfillComplete && !record.continuationToken && !record.historyExhausted) {
              record.continuationToken = parsed.continuationToken;
              record.backfillPreviousDay = parsed.lastDay;
              if (parsed.reachedCutoff) {
                record.backfillComplete = true;
                record.coveredThroughDay = cutoffDay;
                record.boundaryHead = true;
                record.continuationToken = null;
                record.backfillPreviousDay = null;
              } else if (!parsed.continuationToken) {
                record.historyExhausted = !record.historyIncomplete;
                record.historyTarget = months;
                record.backfillComplete = true;
              }
            }
            record = await saveRecord(record, SYNC_RECORD_FIELDS);
          }
        }
      }
      if (batchDue && !uncertainHeadThisRun && retryDue(record.uncertainHeadAt) && !stopped()) {
        record.lastBatchAt = now;
        while (pages < HISTORY_PAGE_BUDGET && !stopped()) {
          const refresh = Boolean(record.refreshToken);
          const token = refresh ? record.refreshToken : (!record.backfillComplete && record.continuationToken);
          if (!token) {
            break;
          }
          const uncertaintyAt = refresh ? record.uncertainRefreshAt : record.uncertainBackfillAt;
          if (!retryDue(uncertaintyAt)) {
            break;
          }
          const previousDay = refresh ? record.refreshPreviousDay : record.backfillPreviousDay;
          let parsed;
          try { parsed = parse(await fetchPage({ continuation: token }), previousDay); }
          catch (error) {
            if (error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) {
              if (refresh) {
                record.refreshToken = null;
              } else {
                record.continuationToken = null;
              }
              record.lastRecentFetchAt = 0;
              record = await saveRecord(record, SYNC_RECORD_FIELDS);
            }
            throw error;
          }
          pages++;
          if (!parsed.recognized) {
            if (refresh) record.refreshToken = null;
            else record.continuationToken = null;
            record.lastRecentFetchAt = 0;
            record = await saveRecord(record, SYNC_RECORD_FIELDS);
            break;
          }
          merge(parsed);
          if (parsed.unknownDates && cutoffDay !== null) {
            record.historyIncomplete = true;
            if (refresh) record.uncertainRefreshAt = now;
            else record.uncertainBackfillAt = now;
            record = await saveRecord(record, SYNC_RECORD_FIELDS);
            break;
          }
          const repaired = Boolean(refresh ? record.uncertainRefreshAt : record.uncertainBackfillAt);
          if (refresh) record.uncertainRefreshAt = 0;
          else record.uncertainBackfillAt = 0;
          if (repaired && !record.uncertainHeadAt && !record.uncertainBackfillAt && !record.uncertainRefreshAt) {
            record.historyIncomplete = false;
          }
          if (refresh) {
            const found = overlaps(parsed.historyRows || [], record.refreshSignature);
            const passedDay = record.refreshSinceDay && parsed.oldestDay && parsed.oldestDay < record.refreshSinceDay;
            record.refreshToken = found || parsed.reachedCutoff || passedDay ? null : parsed.continuationToken;
            record.refreshPreviousDay = parsed.lastDay;
            if (!record.refreshToken) {
              if (record.pendingHeadSignature.length) record.headSignature = record.pendingHeadSignature;
              record.pendingHeadSignature = [];
              record.refreshSignature = [];
              record.refreshSinceDay = null;
            }
          } else if (parsed.reachedCutoff) {
            // Preserve the input cursor to revisit the boundary page if coverage widens.
            record.backfillComplete = true;
            record.coveredThroughDay = cutoffDay;
          } else {
            record.continuationToken = parsed.continuationToken;
            record.backfillPreviousDay = parsed.lastDay;
            if (!parsed.continuationToken) {
              record.historyExhausted = !record.historyIncomplete;
              record.historyTarget = months;
              record.backfillComplete = true;
            }
          }
          record = await saveRecord(record, SYNC_RECORD_FIELDS);
        }
        record = await saveRecord(record, SYNC_RECORD_FIELDS);
      }
    } catch (error) {
      if (error !== staleRange) {
        warnHistoryFailure(error);
      }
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

  async function syncHistory(options) {
    const locks = global.navigator?.locks;
    if (locks?.request) {
      return locks.request("yawt-watch-history-sync", { ifAvailable: true },
        (lock) => lock ? syncHistoryCore(options) : loadRecord());
    }
    return syncHistoryCore(options);
  }

  global.YAWTWatchedShorts = {
    STORAGE_KEY,
    HISTORY_PAGE_BUDGET,
    RECENT_FETCH_INTERVAL_MS,
    LEAVE_FETCH_INTERVAL_MS,
    SYNC_LOCK_MS,
    PLAYBACK_WRITE_INTERVAL_MS,
    parseHistoryBrowse: (...args) => global.YAWTHistoryParser.parseHistoryBrowse(...args),
    nextPlaybackPercent,
    shouldWritePlayback,
    emptyRecord,
    loadRecord,
    notePlayback,
    syncHistory,
  };
})(globalThis);
