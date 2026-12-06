const assert = require('node:assert/strict');
const { test } = require('node:test');
require('../history-parser.js');
const { parseHistoryBrowse, cutoffDayForMonths } = globalThis.YAWTHistoryParser;
const now = new Date(2026, 11, 6, 12);
const short = (id) => ({ reelItemRenderer: { videoId: id, navigationEndpoint: { reelWatchEndpoint: { videoId: id } } } });
const normal = (id) => ({ videoRenderer: { videoId: id, publishedTimeText: { simpleText: 'January 1, 2001' } } });
const group = (title, items) => ({ itemSectionRenderer: { header: { itemSectionHeaderRenderer: { title: { runs: [{ text: title }] } } }, contents: items } });
const page = (items) => ({ contents: { twoColumnBrowseResultsRenderer: { tabs: [{ tabRenderer: { selected: true, content: { sectionListRenderer: { contents: items } } } }] } } });
const token = (value) => ({ continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: value } } } });

test('calendar cutoff clamps month ends and respects leap years', () => {
  assert.equal(cutoffDayForMonths(new Date(2024, 2, 31), 1), '2024-02-29');
  assert.equal(cutoffDayForMonths(new Date(2025, 2, 31), 1), '2025-02-28');
  assert.equal(cutoffDayForMonths(new Date(2026, 0, 31), 2), '2025-11-30');
});

test('uses selected history sections, dates normal rows, and stops at older groups', () => {
  const input = page([group('Today', [normal('RegularVid1'), short('ReelShort11')]), group('December 1', [short('UrlShort111')]), group('November 29', [short('BadgeShort1')]), token('main')]);
  input.header = { contents: [short('BadSidebar1'), token('side')] };
  input.contents.twoColumnBrowseResultsRenderer.tabs.push({ tabRenderer: { content: { sectionListRenderer: { contents: [short('BadSidebar2')] } } } });
  const r = parseHistoryBrowse(input, { now, cutoffDay: '2026-12-01' });
  assert.deepEqual(r.videoIds, ['ReelShort11', 'UrlShort111']);
  assert.deepEqual(r.rowIds, ['RegularVid1', 'ReelShort11', 'UrlShort111', 'BadgeShort1']);
  assert.equal(r.historyRows[0].day, '2026-12-06');
  assert.equal(r.oldestDay, '2026-11-29');
  assert.equal(r.lastDay, '2026-11-29');
  assert.equal(r.reachedCutoff, true);
  assert.equal(r.continuationToken, 'main');
});

test('continues a trusted group and resolves year boundaries', () => {
  const input = { onResponseReceivedActions: [{ appendContinuationItemsAction: { continuationItems: [short('ReelShort11'), group('December 31', [short('UrlShort111')])] } }] };
  const r = parseHistoryBrowse(input, { now: new Date(2026, 0, 2, 12), previousDay: '2026-01-01', cutoffDay: '2025-12-30' });
  assert.deepEqual(r.historyRows.map((row) => row.day), ['2026-01-01', '2025-12-31']);
  assert.deepEqual(r.videoIds, ['ReelShort11', 'UrlShort111']);
});

test('unknown header blocks inherited dates and reports incomplete date evidence', () => {
  const input = { onResponseReceivedEndpoints: [{ reloadContinuationItemsCommand: { continuationItems: [group('Unknown date', [short('ReelShort11')]), group('January 1, 2025', [short('UrlShort111')])] } }] };
  const r = parseHistoryBrowse(input, { now, previousDay: '2026-12-06', cutoffDay: '2026-01-01' });
  assert.deepEqual(r.videoIds, []);
  assert.equal(r.unknownDates, true);
  assert.equal(r.reachedCutoff, false);
});

test('ignores unrelated lists and recognizes supported weekday headings', () => {
  assert.equal(parseHistoryBrowse({ sidebar: { contents: [short('ReelShort11')] } }, { now }).recognized, false);
  const r = parseHistoryBrowse(page([group('Yesterday', [short('ReelShort11')]), group('Monday', [short('UrlShort111')])]), { now, cutoffDay: '2026-11-01' });
  assert.deepEqual(r.historyRows.map((row) => row.day), ['2026-12-05', '2026-11-30']);
});

test('reads lockups and nested shelves without taking the shelf cursor', () => {
  const regular = { lockupViewModel: { contentId: 'RegularVid1' } };
  const shortLockup = { lockupViewModel: { contentId: 'ReelShort11', onTap: { url: '/shorts/ReelShort11' } } };
  const shelf = { shelfRenderer: { content: { verticalListRenderer: { items: [
    { richItemRenderer: { content: shortLockup } }, token('shelf-token'),
  ] } } } };
  const grid = { richGridRenderer: { contents: [{ richItemRenderer: { content: regular } }] } };
  const r = parseHistoryBrowse(page([group('Sun, Dec 6, 2026', [shelf, grid]), token('feed-token')]), { now, cutoffDay: '2026-01-01' });
  assert.deepEqual(r.rowIds, ['ReelShort11', 'RegularVid1']);
  assert.deepEqual(r.videoIds, ['ReelShort11']);
  assert.equal(r.lastDay, '2026-12-06');
  assert.equal(r.continuationToken, 'feed-token');
  assert.equal(r.unknownDates, false);
});

test('selects history continuation over sidebar actions and rejects unrelated targets', () => {
  const action = (targetId, id, cursor) => ({ appendContinuationItemsAction: {
    targetId, continuationItems: [short(id), token(cursor)],
  } });
  const input = { onResponseReceivedActions: [
    action('engagement-panel', 'BadSidebar1', 'side'),
    action('browse-feedFEhistory', 'ReelShort11', 'main'),
  ] };
  const r = parseHistoryBrowse(input, { now, previousDay: '2026-12-06', cutoffDay: '2026-01-01' });
  assert.deepEqual(r.rowIds, ['ReelShort11']);
  assert.equal(r.continuationToken, 'main');
  assert.equal(parseHistoryBrowse({ onResponseReceivedActions: [input.onResponseReceivedActions[0]] }, { now }).recognized, false);
});

test('clears the inherited day after an unknown or missing group heading', () => {
  const noHeader = { itemSectionRenderer: { contents: [short('UrlShort111')] } };
  const first = parseHistoryBrowse(page([group('2026-12-06', [short('ReelShort11')]), noHeader]), { now, cutoffDay: '2026-01-01' });
  assert.deepEqual(first.videoIds, ['ReelShort11']);
  assert.equal(first.lastDay, null);
  assert.equal(first.unknownDates, true);
  const next = parseHistoryBrowse({ continuationContents: { itemSectionContinuation: { contents: [short('BadgeShort1')] } } }, { now, previousDay: first.lastDay, cutoffDay: '2026-01-01' });
  assert.deepEqual(next.videoIds, []);
  assert.equal(next.lastDay, null);
  assert.equal(next.unknownDates, true);
});

test('unsupported history entries prevent claiming a complete cutoff', () => {
  const r = parseHistoryBrowse(page([group('2025-01-01', [{ unknownHistoryRenderer: {} }])]), { now, cutoffDay: '2026-01-01' });
  assert.equal(r.unknownDates, true);
  assert.equal(r.reachedCutoff, false);
  assert.equal(r.lastDay, null);
});

test('reads legacy item section continuation and its feed token', () => {
  const response = { continuationContents: { itemSectionContinuation: {
    contents: [short('ReelShort11')],
    continuations: [{ nextContinuationData: { continuation: 'legacy-next' } }],
  } } };
  const parsed = parseHistoryBrowse(response, { now, previousDay: '2026-12-06', cutoffDay: '2026-01-01' });
  assert.deepEqual(parsed.videoIds, ['ReelShort11']);
  assert.equal(parsed.continuationToken, 'legacy-next');
});

test('skips feed decorations without losing a trusted watch day', () => {
  const decorations = [
    { messageRenderer: {} }, { adSlotRenderer: {} }, { separatorRenderer: {} },
    { feedFilterChipBarRenderer: {} }, { chipCloudChipRenderer: {} },
  ];
  const r = parseHistoryBrowse(page([group('Today', [short('ReelShort11'), ...decorations, short('UrlShort111')])]), { now, cutoffDay: '2026-01-01' });
  assert.deepEqual(r.videoIds, ['ReelShort11', 'UrlShort111']);
  assert.equal(r.lastDay, '2026-12-06');
  assert.equal(r.unknownDates, false);
  const empty = parseHistoryBrowse(page([{ itemSectionRenderer: { contents: [{ messageRenderer: {} }] } }]), { now, cutoffDay: '2026-01-01' });
  assert.equal(empty.unknownDates, false);
});

test('unwraps a grid shelf in a rich section and ignores its cursor', () => {
  const shelf = { richSectionRenderer: { content: { gridShelfViewModel: { contents: [
    { shortsLockupViewModel: { videoId: 'ReelShort11', onTap: { url: '/shorts/ReelShort11' } } },
    token('shelf-cursor'),
  ] } } } };
  const r = parseHistoryBrowse(page([group('Today', [shelf]), token('feed-cursor')]), { now, cutoffDay: '2026-01-01' });
  assert.deepEqual(r.videoIds, ['ReelShort11']);
  assert.equal(r.continuationToken, 'feed-cursor');
  assert.equal(r.unknownDates, false);
});

test('accepts Shorts URLs and badges but not an ordinary title', () => {
  const row = (videoId, extra) => ({ videoRenderer: { videoId, ...extra } });
  const r = parseHistoryBrowse(page([group('Today', [
    row('UrlShort111', { navigationEndpoint: { url: '/shorts/UrlShort111' } }),
    row('BadgeShort1', { badges: [{ metadataBadgeRenderer: { label: 'Shorts' } }] }),
    row('TitleShort1', { title: { simpleText: 'Shorts' } }),
  ])]), { now, cutoffDay: '2026-01-01' });
  assert.deepEqual(r.videoIds, ['UrlShort111', 'BadgeShort1']);
  assert.equal(r.unknownDates, false);
});
