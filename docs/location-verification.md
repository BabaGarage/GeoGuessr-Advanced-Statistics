# Locations verification

Run `npm ci` and `npm test` with Node.js 24 or 26. Tests exercise STATS with simulated GeoGuessr responses and browser storage. The rows below map [Issue #1](https://github.com/BabaGarage/GeoGuessr-Advanced-Statistics/issues/1) to the test suites.

| Stories | Behaviour verified locally | Suites |
|---|---|---|
| 1, 10 | Solo ranked eligibility, submitted zero and missed guess | core |
| 2–5 | Old history, progress, pause, reopen, retry and locked results | loader, integration |
| 6 | Automatic sync without duplicate requests | sync |
| 7–9 | Latest first, round columns and original Street View URL | table, core, integration |
| 11–16 | Independent Locations mode, country search and selection, inclusive score bounds, combined selection, persistence and reset | filters, selection |
| 17–19 | Sorting, 50-row pages, repeat visits and 10,000-round history | table, integration |
| 20–23 | Counts, all-page download, lowest score, camera, tie break, missing ID and absence of tags | selection, export, integration |

## External checks

- Verified in Google Maps: the Brazilian reference opened panorama UjV0vIUtL-9Ge5n9MGQzbw at 209° with pitch 15°.
- Pending authenticated check: import the real 52-round sample with one repeated panorama into an empty Map Making map. Check for 51 pinned locations, no tags and preserved heading, pitch and zoom. Exclude the lowest score and verify the other view is used on a fresh import.
