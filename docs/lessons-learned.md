# Lessons learned

## Measure the work each infinite-scroll append triggers

After 1.0.8, Tim reported that newly loaded channel videos appeared without titles and that his computer froze for several seconds. In an isolated Chromium grid, appending six batches of 150 regular video cards triggered about 38,000 selector calls, including startup. The fixture confirmed repeated scans and writes on unchanged cards. It did not reproduce the freeze.

When changing feed filtering, append new cards to a populated grid, then hydrate their titles and progress markers. Check that earlier cards receive no new attribute writes, newly watched cards hide, and unwatched titles stay visible. Track selector calls per append separately from elapsed time and test the reported page when possible. Synthetic selector counts alone cannot establish the cause of a desktop freeze.

A timer can fire before Chrome gets a rendering opportunity. Check the ordering with a controlled frame callback and a separate task. Cover what happens when the tab goes into the background while the extension is waiting for a frame.

## Include empty day sections in Watch History fixtures

A signed-in history response included an item section without a list of videos. Version 1.0.7 treated the section as an unreadable history entry and paused at that page. YouTube also returned an empty October 13 section at the end of one page and October 21 at the start of the next. Using the preceding heading to infer the year put those October 21 watches in the previous year.

Test an empty dated section between populated days and at a page boundary. Check that the scan uses populated rows to establish the cutoff, retains the dates of overlapping pages, and makes no new history request on a fresh reopen.

A Short can hide as soon as its history page is saved. Before asserting the total number of requests, wait for the history scan to finish.

## Test history upgrades from the state a previous release saved

Version 1.0.6 could save a link to the next history page while retaining an earlier flag that the scan was complete. The sync loop obeyed the flag and skipped the link. Both channel tabs used the same local list, so changing the card selector would have missed the cause.

When changing the crawl, test an upgrade with both fields present. Verify that it imports an older Short on a continuation page, preserves existing playback progress, and hides the imported Short on the reported channel tab. Count history requests on the next open and the next scheduled refresh to catch repeated scans.

## Test the channel tab and URL that failed

Version 1.0.2 covered channel Videos URLs. It still reported the channel Home page as unsupported because the route classifier required a /videos suffix. The channel Home shelf already used a watched-progress bar the extension understood.

For a filtering report, capture the exact URL, popup status, card wrapper, and watched-progress marker. Test the reported URL with the extension installed in Chromium. Confirm the popup count, card visibility at the configured threshold, and temporary reveal using the ZIP intended for release.

## Check link colors in both YouTube themes

YouTube's Shorts search cards did not expose the text color variable used by the extension in a Chromium test. The fixed gray fallback had poor contrast against the dark background.

Use a fallback color for each theme. Open the affected page with the packaged extension in both themes and check the rendered text against its background.

## Keep the Short page fallback for missing fields

A valid player response can supply a duration and omit the publish date or creator name. The Short page can provide those fields elsewhere in its HTML. A script can also contain another statement after the player response.

Read the assigned JSON object before looking for missing fields. Reject an explicit video ID mismatch before using any page metadata. Test a partial response, a response followed by another statement, and a response for a different video.
