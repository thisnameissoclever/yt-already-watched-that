(function initHistoryParser(global) {
  const ID = /^[A-Za-z0-9_-]{11}$/;
  const MONTHS = [
    "january", "february", "march", "april", "may", "june",
    "july", "august", "september", "october", "november", "december",
  ];
  const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

  function dayString(date) {
    return [
      date.getFullYear(),
      String(date.getMonth() + 1).padStart(2, "0"),
      String(date.getDate()).padStart(2, "0"),
    ].join("-");
  }

  function dayDate(day) {
    if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      return null;
    }
    const [year, month, date] = day.split("-").map(Number);
    const result = new Date(year, month - 1, date, 12);
    return dayString(result) === day ? result : null;
  }

  function cutoffDayForMonths(now, months) {
    const date = new Date(now);
    if (!Number.isFinite(date.getTime()) || !Number.isInteger(months) || months < 0) {
      return null;
    }
    const target = new Date(date.getFullYear(), date.getMonth() - months, 1, 12);
    const lastDate = new Date(target.getFullYear(), target.getMonth() + 1, 0, 12).getDate();
    target.setDate(Math.min(date.getDate(), lastDate));
    return dayString(target);
  }

  function titleText(title) {
    if (typeof title?.simpleText === "string") {
      return title.simpleText;
    }
    return Array.isArray(title?.runs) ? title.runs.map((run) => run?.text || "").join("") : "";
  }

  function parseDay(text, now, referenceDay) {
    const label = text.trim().toLowerCase();
    const current = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
    if (label === "today") {
      return dayString(current);
    }
    if (label === "yesterday") {
      current.setDate(current.getDate() - 1);
      return dayString(current);
    }
    if (dayDate(label)) {
      return label;
    }
    const weekdayName = label.replace(/^last\s+/, "");
    const weekday = WEEKDAYS.findIndex((name) => name === weekdayName || name.slice(0, 3) === weekdayName);
    if (weekday >= 0) {
      const difference = (current.getDay() - weekday + 7) % 7 || 7;
      current.setDate(current.getDate() - difference);
      return dayString(current);
    }
    const match = /^(?:[a-z]+,?\s+)?([a-z]+)\s+(\d{1,2})(?:,?\s+(\d{4}))?$/.exec(label);
    if (!match) {
      return null;
    }
    const month = MONTHS.findIndex((name) => name === match[1] || name.slice(0, 3) === match[1]);
    if (month < 0) {
      return null;
    }
    const reference = dayDate(referenceDay) || current;
    let year = match[3] ? Number(match[3]) : reference.getFullYear();
    let date = new Date(year, month, Number(match[2]), 12);
    if (date.getMonth() !== month || date.getDate() !== Number(match[2])) {
      return null;
    }
    if (!match[3] && date > reference) {
      year--;
      date = new Date(year, month, Number(match[2]), 12);
    }
    return date.getMonth() === month && date.getDate() === Number(match[2]) ? dayString(date) : null;
  }

  function find(node, predicate, depth = 0) {
    if (!node || typeof node !== "object" || depth > 40) {
      return null;
    }
    const result = predicate(node);
    if (result) {
      return result;
    }
    for (const child of Array.isArray(node) ? node : Object.values(node)) {
      const found = find(child, predicate, depth + 1);
      if (found) {
        return found;
      }
    }
    return null;
  }

  function reelId(item) {
    return find(item, (node) => ID.test(node.reelWatchEndpoint?.videoId || "") && node.reelWatchEndpoint.videoId);
  }

  function rowId(item) {
    const renderer = item?.videoRenderer || item?.reelItemRenderer || item?.shortsLockupViewModel || item?.lockupViewModel;
    if (!renderer) {
      return null;
    }
    if (ID.test(renderer.videoId || "")) {
      return renderer.videoId;
    }
    if (ID.test(renderer.contentId || "")) {
      return renderer.contentId;
    }
    return reelId(renderer) || find(renderer, (node) => ID.test(node.videoId || "") && node.videoId);
  }

  function hasShortsBadge(node, zone = false, depth = 0) {
    if (!node || typeof node !== "object" || depth > 40) {
      return false;
    }
    return Object.entries(node).some(([key, value]) => {
      if (key === "contents" || key === "items") {
        return false;
      }
      const next = zone || /badge|overlay/i.test(key);
      return /shorts(?:badge|overlay)/i.test(key)
        || (next && typeof value === "string" && value.trim().toLowerCase() === "shorts")
        || hasShortsBadge(value, next, depth + 1);
    });
  }

  function shortId(item) {
    const reel = reelId(item);
    if (reel) {
      return reel;
    }
    const url = find(item, (node) => {
      for (const value of Object.values(node)) {
        if (typeof value === "string") {
          const match = /\/shorts\/([A-Za-z0-9_-]{11})(?![A-Za-z0-9_-])/.exec(value);
          if (match) {
            return match[1];
          }
        }
      }
      return null;
    });
    return url || (hasShortsBadge(item) ? rowId(item) : null);
  }

  function tokenOf(item) {
    const renderer = item?.continuationItemRenderer || item?.continuationItemViewModel;
    const token = renderer?.continuationEndpoint?.continuationCommand?.token;
    return typeof token === "string" && token ? token : null;
  }

  function feedLists(payload) {
    const tabs = payload?.contents?.twoColumnBrowseResultsRenderer?.tabs
      || payload?.contents?.singleColumnBrowseResultsRenderer?.tabs;
    if (Array.isArray(tabs)) {
      const selected = tabs.find((tab) => tab?.tabRenderer?.selected === true)?.tabRenderer;
      const list = selected?.content?.sectionListRenderer?.contents;
      return Array.isArray(list) ? { lists: [list], continuation: false } : null;
    }
    for (const key of ["onResponseReceivedActions", "onResponseReceivedEndpoints", "onResponseReceivedCommands"]) {
      if (!Array.isArray(payload?.[key])) {
        continue;
      }
      const actions = payload[key]
        .map((action) => action?.appendContinuationItemsAction || action?.reloadContinuationItemsCommand)
        .filter((action) => Array.isArray(action?.continuationItems));
      const explicit = actions.filter((action) => /^(?:browse-feedFEhistory|history)(?:$|[-_:])/i.test(action.targetId || ""));
      const accepted = explicit.length ? explicit : actions.filter((action) => !action.targetId);
      if (accepted.length === 1) {
        return { lists: [accepted[0].continuationItems], continuation: true };
      }
    }
    for (const name of ["sectionListContinuation", "itemSectionContinuation"]) {
      const continuation = payload?.continuationContents?.[name];
      if (Array.isArray(continuation?.contents)) {
        const token = continuation.continuations?.find((entry) =>
          typeof entry?.nextContinuationData?.continuation === "string"
          && entry.nextContinuationData.continuation
        )?.nextContinuationData?.continuation || null;
        return { lists: [continuation.contents], continuation: true, token };
      }
    }
    if (Array.isArray(payload?.contents)) {
      return { lists: [payload.contents], continuation: false, legacy: true };
    }
    return null;
  }

  function nestedItems(renderer) {
    return renderer?.items || renderer?.contents
      || renderer?.content?.horizontalListRenderer?.items
      || renderer?.content?.verticalListRenderer?.items
      || renderer?.content?.expandedShelfContentsRenderer?.items
      || renderer?.content?.richGridRenderer?.contents;
  }

  function isFeedDecoration(item) {
    return Boolean(item?.messageRenderer || item?.adSlotRenderer || item?.promotedSparklesWebRenderer
      || item?.separatorRenderer || item?.horizontalSeparatorRenderer || item?.dividerRenderer
      || item?.chipCloudChipRenderer || item?.chipCloudRenderer || item?.feedFilterChipBarRenderer
      || item?.backgroundPromoRenderer);
  }

  function parseHistoryBrowse(payload, options = {}) {
    const result = {
      recognized: false, videoIds: [], continuationToken: null, oldestDay: null,
      lastDay: null, reachedCutoff: false, rowIds: [], historyRows: [], unknownDates: false,
    };
    const feed = feedLists(payload);
    if (!feed) {
      return result;
    }
    result.recognized = true;
    const now = new Date(options.now ?? Date.now());
    if (!Number.isFinite(now.getTime())) {
      return { ...result, recognized: false };
    }
    const cutoff = dayDate(options.cutoffDay) ? options.cutoffDay : null;
    let day = feed.continuation && dayDate(options.previousDay) ? options.previousDay : null;
    let priorGroupDay = day;
    let pastCutoff = false;
    let mayInheritSection = feed.continuation;
    const seen = new Set();

    function noteDay() {
      result.lastDay = day;
      if (!day) {
        result.unknownDates = true;
        return;
      }
      if (!result.oldestDay || day < result.oldestDay) {
        result.oldestDay = day;
      }
      if (cutoff && day < cutoff) {
        pastCutoff = true;
      }
    }

    function processList(items, feedCursor = true) {
      for (const entry of items) {
        const item = entry?.richItemRenderer?.content || entry?.richSectionRenderer?.content || entry;
        if (isFeedDecoration(item)) {
          continue;
        }
        const token = tokenOf(item);
        if (token) {
          if (feedCursor) {
            result.continuationToken = token;
          }
          continue;
        }
        const section = item?.itemSectionRenderer;
        const emptyOrHeaderOnly = section && typeof section === "object" && !Array.isArray(section)
          && Object.entries(section).every(([key, value]) => key === "header"
            || (["trackingParams", "targetId", "sectionIdentifier"].includes(key) && typeof value === "string"));
        const headerOnly = emptyOrHeaderOnly && Object.hasOwn(section, "header");
        if (emptyOrHeaderOnly && !headerOnly) {
          continue;
        }
        if (section && (Array.isArray(section.contents) || headerOnly)) {
          const header = section.header?.itemSectionHeaderRenderer?.title || section.header?.title;
          if (header) {
            day = parseDay(titleText(header), now, day);
            if (day && (day > dayString(now) || (priorGroupDay && day > priorGroupDay))) {
              day = null;
            }
            if (day) {
              priorGroupDay = day;
            }
          } else if (headerOnly || !mayInheritSection) {
            day = null;
          }
          mayInheritSection = false;
          if (header || headerOnly) {
            noteDay();
          } else if (!day) {
            result.lastDay = null;
          }
          processList(section.contents || [], feedCursor);
          continue;
        }
        const shelf = item?.reelShelfRenderer || item?.richShelfRenderer || item?.shelfRenderer
          || item?.richGridRenderer || item?.gridShelfViewModel;
        if (shelf) {
          const children = nestedItems(shelf);
          if (Array.isArray(children)) {
            processList(children, false);
          } else {
            result.unknownDates = true;
            result.lastDay = null;
            day = null;
          }
          continue;
        }
        const row = item;
        mayInheritSection = false;
        if (!row?.videoRenderer && !row?.reelItemRenderer && !row?.shortsLockupViewModel && !row?.lockupViewModel) {
          result.unknownDates = true;
          result.lastDay = null;
          day = null;
          continue;
        }
        const id = rowId(row) || shortId(row);
        noteDay();
        if (id) {
          result.rowIds.push(id);
          result.historyRows.push({ videoId: id, day });
        } else {
          result.unknownDates = true;
        }
        const short = shortId(row);
        if (short && (!cutoff || (day && day >= cutoff)) && !seen.has(short)) {
          seen.add(short);
          result.videoIds.push(short);
        }
      }
    }

    feed.lists.forEach((list) => processList(list));
    if (!result.continuationToken && feed.token) {
      result.continuationToken = feed.token;
    }
    if (feed.legacy && !result.continuationToken) {
      result.continuationToken = tokenOf(payload);
    }
    result.reachedCutoff = pastCutoff && !result.unknownDates;
    return result;
  }

  global.YAWTHistoryParser = { parseHistoryBrowse, cutoffDayForMonths };
})(typeof globalThis !== "undefined" ? globalThis : this);
