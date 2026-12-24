# GeoGuessr Advanced Statistics

**English** · [Русский](README.ru.md) · [GitHub repository](https://github.com/BabaGarage/GeoGuessr-Advanced-Statistics)

![version](https://img.shields.io/badge/version-1.2.0-8761f5)
![license](https://img.shields.io/badge/license-MIT-dcff70)
![userscript](https://img.shields.io/badge/userscript-Tampermonkey-211437)

A userscript that adds a **STATS** button to your GeoGuessr profile page and opens detailed analytics for your ranked duels: rating history, recent form, activity calendar, per-country performance, frequent opponents and team-duel partners.

Your whole history is stored **locally in your browser** (IndexedDB). The script does not send your data to any third-party server.

---

## Table of contents

- [Features](#features)
- [Installation](#installation)
- [Quick start](#quick-start)
- [Interface](#interface)
  - [Top bar and menu](#top-bar-and-menu)
  - [Progress](#progress)
  - [History](#history)
  - [Activity](#activity)
  - [Countries](#countries)
  - [Rivals](#rivals)
  - [Locations](#locations)
  - [Teams](#teams)
- [How metrics are calculated](#how-metrics-are-calculated)
- [Sync and data storage](#sync-and-data-storage)
- [Export and share image](#export-and-share-image)
- [Privacy and network requests](#privacy-and-network-requests)
- [FAQ and troubleshooting](#faq-and-troubleshooting)
- [Limitations](#limitations)
- [For developers](#for-developers)
- [Credits](#credits)
- [License](#license)

---

## Features

| Section | What it shows |
|---|---|
| **Progress** | Current rating, 30-day change, best rating and four "form" indicators: 4.5k+ guess rate, average guess time, share of rounds you guessed first, average guess score |
| **History** | Interactive daily chart of rating and the other metrics, with a period filter |
| **Activity** | Yearly activity calendar, games per month, longest streak, busiest day, weekday distribution |
| **Countries** | Training priority by country, actual damage per round, lists of your strongest and toughest countries |
| **Rivals** | Frequent opponents: games played, win–loss record, total rating change against each |
| **⋯ → Locations** | Solo ranked rounds, Street View and practice map export |
| **Teams** | Team duels: most frequent teammate, per-partner statistics, ELO chart |

Also included:

- Mode filter: **Overall**, **Moving**, **No move**, **NMPZ**.
- Automatic background sync of new games.
- A shareable JPEG image in 16:9 and 9:16 formats.
- Full database export to JSON.
- One-time import of games collected earlier by the "head-to-head duel statistics" script.
- GeoGuessr-style interface; respects `prefers-reduced-motion`.

---

## Installation

1. Install a userscript manager, for example [Tampermonkey](https://www.tampermonkey.net/).
2. Install the script from one of these links:
   - [Script page on Greasy Fork](https://greasyfork.org/en/scripts/612252-geoguessr-advanced-statistics)
   - [GeoGuessr_Advanced_Statistics.user.js (GitHub)](https://github.com/BabaGarage/GeoGuessr-Advanced-Statistics/raw/main/GeoGuessr_Advanced_Statistics.user.js)
3. Confirm the installation in the userscript manager.
4. Open [geoguessr.com](https://www.geoguessr.com/) and sign in.

The script runs on `https://www.geoguessr.com/*` and uses `@grant none`, so it needs no special permissions from the userscript manager.

---

## Quick start

1. Open your profile: <https://www.geoguessr.com/me/profile>.
2. Click the **STATS** button in the profile's button row (it is added first).

   ![STATS button on the GeoGuessr profile page](docs/images/button.png)

3. On first launch the script downloads the history of your ranked duels. Progress is shown in the top bar, e.g. `120 games downloaded`.
4. You can close the window while it loads. Unfinished work is saved and resumes next time.

> **Note:** the first download depends on how many games you have played and on GeoGuessr's rate limits (the script pauses ~300 ms between duel downloads). A large history can take a while. After that, only new games are fetched.

---

## Interface

### Top bar and menu

At the top of the window:

- **Tabs:** Progress, History, Activity, Countries, Rivals, Teams.
- **Sync status:** e.g. `Updating duel data · 45 / 300`, or an error message if an update failed (the script retries later).
- **`⋯` menu:**
  - **Locations** — browse solo rounds and export a practice map.
  - **Download JPEG** — a shareable image (see [Export and share image](#export-and-share-image)).
  - **Refresh** — force a check for new games (disabled while a sync is running).
  - **Export database** — dump your data to JSON.
  - **Documentation** — opens the project documentation on GitHub.
- **✕** — close the window. It also closes when you navigate to another page.

Most tabs have a mode switch: **Overall** (all modes combined), **Moving**, **No move**, **NMPZ**.

---

### Progress

The opening tab, a "player card".

- **Nickname, country flag and animated avatar.** The avatar is mirrored from your GeoGuessr profile; if that is not possible, a static image is shown.
- **Rating** for the selected mode, the **30-day change** and your **best rating** of all time.
- **Four form cards:**
  - **4.5k+ guesses** — share of guesses worth 4,500 points or more.
  - **Avg. guess time** — average time per guess, in seconds.
  - **Guessed first** — share of rounds where you guessed before your opponent.
  - **Avg. guess score** — average points per guess.
- The caption above the cards tells you which sample they were computed from (see [Form window](#form-window)).

> ![Progress](docs/images/progress.png)

---

### History

A chart of your metrics over time.

- **Metric selector** (tiles on the right): Rating, 4.5k+ guesses, Avg. guess time, Guessed first, Avg. guess score.
- **Rating** is shown as the value at the end of each day. Days without games reuse the previous value, so the time axis is continuous.
- **Other metrics** are drawn as a **30-day rolling average** of the daily values.
- **Period:** `1M`, `3M`, `6M`, `All`.
- Hover the chart to see a tooltip for the day.
- Charts use [TradingView Lightweight Charts](https://github.com/tradingview/lightweight-charts).

> ![History](docs/images/history.png)

---

### Activity

How much and when you play.

- **Year selector** — calendar years (the current one and up to five before it, but not earlier than your first game).
- **Games played** (top left panel) — games per month.
- **Calendar** — a heatmap by day (ranked duels only, in your local time). Each cell uses one of four levels based on the day's rank among all days by games played, so a single record day does not wash out the rest. The first day of the week follows your browser's locale.
- **Cards:** Games played, Active days, Longest streak, Busiest day.
- **Weekdays** — games by day of the week.

> ![Activity](docs/images/activity.png)

---

### Countries

Per-country analysis for **solo duels** (team duels are excluded). Countries are ranked by **training priority**: how far a country pulls you below or above your usual level, weighted by how often it appears.

- **Performance by country** table with columns `Country`, `Dealt`, `Taken`, `HP ±`, `Priority`, `Avg score`, `Rounds`. Click a header to sort; use the search box to filter by country. Hover a row for details (duels, rounds with damage data, rounds with both scores).
- **Strongest countries** and **Toughest countries** — up to five countries with the highest positive and lowest negative `Priority`. `low data` marks fewer than 30 rounds.
- **Summary:** number of countries, rounds in the window and the date of the oldest one.
- The **How rating works** button opens a dialog describing the method (see [Countries method](#countries-method)).

> ![Countries](docs/images/countries.png)

---

### Rivals

Opponents you have played **4 or more ranked duels** against in the selected mode.

- **Frequent opponents** table: player (nickname, avatar, border, flag, profile link), `Games`, `Record` (wins–losses) and `ELO ±` (total change of your rating in games against that player).
- **Best matchup** — the opponent you gained the most rating against.
- **Toughest rival** — the opponent you lost the most rating against.
- Search by nickname and sort by any column.

Nicknames, avatars and flags are loaded from public profiles, which may take a while on first launch.

> ![Rivals](docs/images/rivals.png)

---

### Locations

Open **STATS → ⋯ → Locations**. Press **Esc** or **✕** to return to the previous tab.

Build a practice map from solo ranked duels. The table includes submitted guesses worth zero points and skips rounds where you made no guess.

1. If your history is incomplete, click **Load locations**. You can pause and continue later. The table and export become available once all duels are processed. New duels are added during sync.
2. Select a mode, one or more countries under **Country**, and enter the minimum and maximum **Score** (0–5000 inclusive). The Locations mode is independent of the main STATS view. Countries and bounds are saved per profile. **Reset filters** clears both while keeping your mode.
3. Browse the latest games first, 50 rounds per page. Click a column header to sort by country, score, damage or game date. Click anywhere on a row with a panorama to open Google Street View in a new tab.
4. Click **Export JSON** and import the file into [Map Making](https://map-making.app/manual/create.html). The file includes all filtered pages without tags. Each panorama uses the view from your lowest scoring matching guess, with the most recent guess winning ties. Rounds without a panorama ID remain in the table and are counted separately from exportable locations.

---

### Teams

Ranked **team duels** (custom and party games are ignored).

- **Most frequent teammate** — a card for the partner you played with most: Max ELO, games, wins, losses, win rate.
- **Overview:** Max ELO (and who it was reached with), Games, Wins, Losses, Win rate.
- **All partners** — a table of every partner: `Partner`, `Max ELO`, `Games`, `Record` (including draws, if any), `Win rate`.
- **ELO progression** — an ELO chart with a partner selector.
- The same mode filter as on the other tabs.

Team duels played before tracking started are found once, by a single full pass through your activity feed.

> ![Teams](docs/images/teams.png)

---

## How metrics are calculated

### Form metrics

| Metric | How it is calculated |
|---|---|
| **4.5k+ guesses** | Share of guesses scoring ≥ 4,500 |
| **Avg. guess score** | Sum of guess scores / number of guesses |
| **Avg. guess time** | Time from the round start to your guess, averaged over guesses |
| **Guessed first** | In each round your guess time is compared with the earliest guess by an opponent. If only you guessed, the round counts as "first"; if only the opponent did, as "not first". Games where the opponent never guessed (abandoned) are excluded so they don't inflate the result |
| **Rating** | Rating after each game; a day uses the value after that day's last game |
| **30-day change** | Rating at the end of the period minus the rating before the first game in the 30-day window |
| **Best rating** | Maximum rating over the whole history of the selected mode |

#### Form window

The Progress cards are computed from rounds in the **last 30 days**. If fewer than **100 rounds** were played in that period, the window extends backwards until it holds 100 rounds. The caption shows what was used:

- `Last 30 days · N rounds` — enough data within 30 days;
- `Last N rounds` — the window was extended to 100 rounds;
- `All N rounds` — your history has fewer than 100 rounds;
- `· small sample` — fewer than 30 rounds, values may be unstable.

### Countries method

#### Round window

All countries and columns use one window in the selected mode (Overall combines all modes):

- the **latest 5,000 rounds**;
- rounds older than a year are left out only if at least **2,000** newer ones remain;
- with fewer rounds, everything available is used.

The window is measured in rounds, so it suits players with any playing pace.

#### Columns

| Column | Meaning |
|---|---|
| **Dealt** | Average damage you deal per round |
| **Taken** | Average damage you take per round |
| **HP ±** | Dealt − Taken (before rounding). E.g. 300 dealt and 200 taken give +100 HP per round |
| **Priority** | Points above or below your usual level due to this country, per 100 rounds |
| **Avg score** | Average guess score across rounds with score data |
| **Rounds** | Number of the country’s rounds in the window, including rounds without damage data |

#### How Priority is calculated

```
Priority = Σ(m − μ) / (n + 15) × (n / N) × 100
```

- `m` — your points minus the opponent’s in a round, before multipliers;
- `μ` — average `m` across all countries in the window;
- `n` — number of such rounds in the country;
- `N` — number of such rounds in all countries.

A negative value means you play below your usual level there: the lower it is, the more worth training. The extra 15 keep a few rounds from dominating.

Rules:

- Rounds with both scores count. Zero counts as a score.
- Duels where the opponent never guessed are left out of `Priority`.
- A country needs at least **10 rounds**, otherwise the table shows a dash.
- `Priority` measures game points, not HP or rating.
- Damage in `Dealt`, `Taken` and `HP ±` includes match multipliers.

---

## Sync and data storage

### What is downloaded

The script reads your GeoGuessr activity feed from newest to oldest and downloads data for ranked duels (solo and team). For each game it stores:

- time, mode, rating before and after (overall and per mode), result;
- round metrics: scores, guess times, guess order;
- per-round country, both scores and damage dealt/taken (for the Countries tab);
- coordinates and camera settings for Locations
- the list of opponents (nickname, avatar, border, flag);
- for team games: partner, opponents, ELO, positions, win streak.

Games without a rating (for example, just played, with the rating not yet calculated) are re-checked for up to 6 hours.

### When it updates

| Trigger | Behaviour |
|---|---|
| Opening the STATS window | Always checks for new games (one lightweight feed request) |
| Background | At most once every 10 minutes |
| Returning to the tab | If the data is older than 2 minutes |
| Opening a duel summary page or your profile | Checks after ~4 seconds |
| **Refresh** button | Forced update |

Also:

- **One tab at a time.** Automatic updates do not start if another tab is already syncing. When one tab finishes, an open statistics window in other tabs reloads its data.
- **Rate-limit tolerant.** The script pauses ~300 ms between duel downloads and retries on network errors or HTTP 429 (up to 8 times, 10 s apart). Permanent errors (e.g. a duel that no longer exists) are skipped.
- **Resumable.** Unfinished downloads are stored as "jobs" and continue after the tab is closed.
- **Automatic metric refresh.** If a new script version changes how metrics are calculated, old games are recalculated in the background (status `Updating duel data · X / Y`) without re-downloading your entire history.

### Where it is stored

- Data lives in the browser's **IndexedDB**, one database per user: `userscript_rating_history_<userId>`.
- It is tied to the browser and browser profile. On another device or browser the history is downloaded again.
- Clearing site data deletes the accumulated history. It can be downloaded again, but that takes time. Use **Export database** for a backup.

### Import from another script

If the browser contains the `userscript_duels` database from the "head-to-head duel statistics" script, its games are imported once automatically, so they don't have to be downloaded again.

---

## Export and share image

### Download JPEG

`⋯` menu → **Download JPEG** opens a preview of the image:

- **Horizontal · 16:9** (1920×1080) or **Vertical · 9:16** (1080×1920);
- contains your nickname, flag, mode, current rating, 30-day change, best rating, avatar and metric cards (two cards in the vertical format).

### Export database

`⋯` menu → **Export database** downloads a JSON snapshot of every store in the database (including unfinished sync jobs and cached profiles).

File structure:

```json
{
  "format": 1,
  "database": "userscript_rating_history_<userId>",
  "version": 2,
  "exportedAt": "2026-01-01T12:00:00.000Z",
  "stores": {
    "<store name>": {
      "keyPath": "...",
      "autoIncrement": false,
      "indexes": [],
      "records": []
    }
  }
}
```

`Date` values are saved as `{ "$date": "..." }` and missing fields as `{ "$undefined": true }`. There is no built-in import back.

---

## Privacy and network requests

All calculations happen in your browser. The script only contacts these addresses:

| Address | Purpose |
|---|---|
| `www.geoguessr.com/api/v3/profiles` | Find out your user ID (requires being signed in) |
| `www.geoguessr.com/api/v4/feed/private` | Activity feed: the list of your games |
| `game-server.geoguessr.com/api/duels/<id>` | Data of a specific duel |
| `www.geoguessr.com/api/v3/users/<id>` | Public profiles of opponents and teammates: nickname, avatar, border, flag |
| `cdn.jsdelivr.net` | Lightweight Charts 4.2.0 charting library |
| `update.greasyfork.org` | Helper library "New Geoguessr Styles Scan" |

Requests to GeoGuessr are made with your site cookies, just like the page's own requests. The script does not send your statistics to the author or to third parties.

---

## FAQ and troubleshooting

**I don't see the STATS button.**
The button is added on your own profile page (`/me/profile`). Wait for the page to finish loading and refresh it. Make sure the script is enabled in your manager and that you are signed in.

**It says `No rated games to show yet.`**
Either the history is still downloading (check the status at the top) or the account has no ranked duels. Custom and party games are not counted.

**The first download takes very long.**
That's normal for a large history: the script deliberately pauses to stay within GeoGuessr's limits. You can close the window and it will continue later.

**Some cards are empty or show `Preparing round history`.**
Round data for older games is fetched in the background. Wait until `Updating duel data` finishes.

**Status shows `Couldn't update ... will retry later`.**
A temporary network error or rate limit. The script retries automatically, or press **Refresh**.

**A country shows a dash in Countries.**
`Priority` needs at least 10 rounds with both scores in the country within the window. Damage columns need recorded damage.

**Why is a player I've met several times missing from Rivals?**
Players appear after 4 ranked duels in the selected mode. In Moving, No move and NMPZ, games are counted separately.

**My statistics differ on another device.**
The history is stored locally. On a new device it is downloaded again.

**How do I reset my data?**
Delete the `userscript_rating_history_<userId>` database in your browser's DevTools (Application → IndexedDB). The history will be downloaded again on next launch. You may want to **Export database** first.

**The window doesn't open or something broke.**
Open the browser console (F12) and look for messages prefixed with `[GeoGuessr Advanced Statistics]`. Include them in a [GitHub issue](https://github.com/BabaGarage/GeoGuessr-Advanced-Statistics/issues).

---

## Limitations

- The script is **unofficial** and not affiliated with GeoGuessr. It uses the site's internal APIs, which are undocumented and may change, so some features may stop working after a GeoGuessr update.
- Only **ranked** duels are counted. Solo statistics (Progress, History, Activity, Countries, Rivals, Locations) exclude team games, which are collected separately on the Teams tab.
- Metric accuracy depends on the data the API returns. If a duel lacks the needed fields (damage, guess times), those rounds are skipped in the corresponding calculations.
- The interface is English only.
- A modern browser is required (Shadow DOM, IndexedDB, `Intl.Locale` and CSS container units are used, among others).
- The calendar and daily values use **your local time**.

---

## For developers

The script is a single file with no build step. The modal window is rendered in a Shadow DOM (styles don't leak into the page) and data is kept in IndexedDB.

File layout:

1. **Constants** — settings and data versions.
2. **Network** — GeoGuessr API calls, feed parsing, duel metric extraction.
3. **Storage** — IndexedDB access, legacy database import.
4. **Sync** — downloading new duels, jobs, metric and profile backfill.
5. **Daily aggregation** — per-day aggregation.
6. **Activity helpers** — calendar.
7. **Avatars** — mirroring the profile avatar.
8. **File exports** — database export and JPEG.
9. **Modal** — styles, markup, tab behaviour.
10. **Profile integration** — the STATS button and sync triggers.

Main constants (top of the file):

| Constant | Value | Purpose |
|---|---|---|
| `DUEL_DOWNLOAD_SPACING_MS` | 300 | Pause between duel downloads |
| `AUTO_SYNC_INTERVAL_MS` | 10 min | Minimum interval of background updates |
| `MODAL_SYNC_INTERVAL_MS` | 0 | Always check for new games when the window opens |
| `FOCUS_SYNC_INTERVAL_MS` | 2 min | Staleness threshold when returning to the tab |
| `UNRATED_RETRY_MS` | 6 h | How long a game without a rating is re-checked |
| `FORM_DAYS` / `FORM_ROUNDS` | 30 / 100 | Form window |
| `RIVALS_MIN_GAMES` | 4 | Threshold for the opponents list |
| `METRICS_VERSION` | 11 | Bump it to recalculate old games |
| `PLAYER_NAMES_VERSION`, `PROFILE_LOOKUP_VERSION`, `TEAM_*_VERSION` | — | Profile and team data versions |

If you change the format of stored metrics, increase `METRICS_VERSION` and the script will recalculate the history in the background.

Pull requests and issues are welcome. When reporting a bug, include the script version, browser, steps to reproduce and console messages prefixed with `[GeoGuessr Advanced Statistics]`.

---

## Credits

- [TradingView Lightweight Charts](https://github.com/tradingview/lightweight-charts) — charts.
- "New Geoguessr Styles Scan" (Greasy Fork) — helper library for working with the page's styles.
- The "head-to-head duel statistics" script — source for the one-time data import.

## License

[MIT](LICENSE) © BabaGarage
