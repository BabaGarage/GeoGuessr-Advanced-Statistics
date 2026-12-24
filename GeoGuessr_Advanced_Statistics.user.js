// ==UserScript==
// @name         GeoGuessr Advanced Statistics
// @namespace    http://tampermonkey.net/
// @version      1.2.0
// @description  Explore your GeoGuessr duel history, ratings, activity, country performance, opponents and teammates.
// @author       BabaGarage
// @match        https://www.geoguessr.com/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=geoguessr.com
// @license      MIT
// @require      https://update.greasyfork.org/scripts/607356/2010847/New%20Geoguessr%20Styles%20Scan.js
// @require      https://cdn.jsdelivr.net/npm/lightweight-charts@4.2.0/dist/lightweight-charts.standalone.production.js
// @grant        none
// ==/UserScript==

(function () {
'use strict';

/* ------------------------------------------------------------------ *
 *  Constants
 * ------------------------------------------------------------------ */

const GG_ORIGIN = 'https://www.geoguessr.com';
const MODAL_HOST_ID = '__userscript_rating_modal';
const HISTORY_DB_PREFIX = 'userscript_rating_history_';
const LEGACY_DB_NAME = 'userscript_duels';          // database of "head-to-head duel statistics", imported once
const DUEL_DOWNLOAD_SPACING_MS = 300;               // pause between duel downloads, to stay under rate limits
const AUTO_SYNC_INTERVAL_MS = 10 * 60 * 1000;       // background update at most every 10 minutes
const MODAL_SYNC_INTERVAL_MS = 0;                   // opening the modal always checks for new games (one cheap feed request)
const FOCUS_SYNC_INTERVAL_MS = 2 * 60 * 1000;       // returning to the tab updates if data is older than this
const UNRATED_RETRY_MS = 6 * 60 * 60 * 1000;        // a fresh game without rating is re-checked for this long
const METRICS_VERSION = 11;                         // bump to recalculate stored metrics for old games
const FORM_DAYS = 30;
const FORM_ROUNDS = 100;
const RIVALS_MIN_GAMES = 4;                         // show opponents after more than three rated duels
const PLAYER_NAMES_VERSION = 6;                    // v6 refreshes border assets at higher resolution
const PROFILE_LOOKUP_VERSION = 5;
const TEAM_SCAN_VERSION = 1;                       // one walk through the whole feed to find team duels played before they were tracked
const TEAM_DATA_VERSION = 1;
const TEAM_PROFILE_VERSION = 1;

const MODES = ['overall', 'StandardDuels', 'NoMoveDuels', 'NmpzDuels'];
const ENABLED_TABS = ['progress', 'history', 'activity', 'countries', 'rivals', 'teams'];
const RANGES = [
    { label: '1M', days: 30 },
    { label: '3M', days: 90 },
    { label: '6M', days: 180 },
    { label: 'All', days: null },
];

const FONT = 'GeoGuessr, sans-serif';
const CHART_ACCENT = '#dcff70';
const METRIC_LABELS = { rating: 'Rating', precision: '4.5k+ guesses', time: 'Avg. guess time', first: 'Guessed first', score: 'Avg. guess score' };

/* ------------------------------------------------------------------ *
 *  Network: GeoGuessr API
 * ------------------------------------------------------------------ */

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const fetchJSON = async (url, retryDelay = 10000, maxRetries = 8) => {
    for (let attempt = 0; ; attempt++) {
        let response = null;
        try {
            response = await fetch(url, { credentials: 'include' });
        } catch {
            // GeoGuessr's 429 responses often lack CORS headers, so a rate limit can look like a network error.
        }
        if (response && response.ok) return response.json();
        // Permanent failures (e.g. a duel that no longer exists): nothing to retry.
        if (response && response.status >= 400 && response.status < 500 && response.status != 429) return null;
        if (attempt >= maxRetries) throw new Error(response ? `HTTP ${response.status}` : 'network error');
        await delay(retryDelay);
    }
};

let userIdPromise = null;
const fetchUserId = () => {
    if (! userIdPromise) {
        userIdPromise = fetchJSON('https://www.geoguessr.com/api/v3/profiles', 2000, 2).then(json => {
            if (! json || ! json.user || ! json.user.id) throw new Error('not logged in');
            return json.user.id;
        }).catch(error => {
            userIdPromise = null;
            throw error;
        });
    }
    return userIdPromise;
};

const fetchFeed = (userId, fromDate) => {
    /* Pagination tokens are a base64-encoded DynamoDB LastEvaluatedKey that holds the date of the next page,
       which lets us start reading the activity feed at any date we like. */
    const token = btoa(JSON.stringify({
        HashKey: { S: `${userId}_activity` },
        Created: { S: fromDate.toISOString() } }));
    return fetchJSON(`https://www.geoguessr.com/api/v4/feed/private?paginationToken=${token}`);
};

const fetchDuel = (duelId) => fetchJSON(`https://game-server.geoguessr.com/api/duels/${duelId}`);

// Duel payloads do not always include player.nick. The user profile endpoint is
// the reliable fallback for a player's public nickname.
const fetchPlayerProfile = async (playerId) => {
    if (!playerId) return null;
    return fetchJSON(`https://www.geoguessr.com/api/v3/users/${encodeURIComponent(playerId)}`, 1500, 2);
};

const profileUser = profile => profile?.user || profile;

// The signed-in profile can show a correction missing from the public user data.
// In the Ranked Duels widget the first value is current, the second is best.
const overallRatingFor = profile => {
    for (const widget of document.querySelectorAll('[class*="widgetInner_"]')) {
        if (widget.querySelector('select')?.value !== 'all') continue;
        const current = widget.querySelector('[class*="divisionValue_"] > strong');
        const rating = Number(current?.textContent.replace(/[\s,.]/g, ''));
        if (Number.isSafeInteger(rating) && rating > 0) return rating;
    }
    return Number(profileUser(profile)?.competitive?.rating);
};

const playerNickFor = profile => {
    const user = profileUser(profile);
    const nick = user && (user.nick || user.nickname || user.username);
    return typeof nick == 'string' && nick.trim() ? nick.trim() : null;
};

const avatarUrlFor = raw => {
    if (typeof raw != 'string') return null;
    const path = raw.trim().replace(/^\/+/, '');
    if (!/^pin\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(path)) return null;
    return `https://www.geoguessr.com/images/resize:fit:256:0/gravity:ce/plain/${path}`;
};

const borderUrlFor = raw => {
    if (typeof raw != 'string') return null;
    const path = raw.trim().replace(/^\/+/, '');
    if (!/^avatarasseticon\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(path)) return null;
    return `https://www.geoguessr.com/images/resize:fit:256:0/gravity:ce/plain/${path}`;
};

const avatarUrlForProfile = profile => {
    const user = profileUser(profile);
    return avatarUrlFor(user?.pin?.url || user?.customImage || user?.pinImageId || user?.mugshotPath);
};

const borderUrlForProfile = profile => borderUrlFor(profileUser(profile)?.borderUrl);

// Public profiles may expose the player's country as an ISO 3166-1 alpha-2 code.
const countryCodeForProfile = profile => {
    const user = profileUser(profile);
    const code = user?.countryCode || user?.country?.code || user?.country?.countryCode;
    return typeof code == 'string' && /^[a-z]{2}$/i.test(code.trim()) ? code.trim().toUpperCase() : null;
};

const flagForCountryCode = code => {
    if (typeof code != 'string' || !/^[A-Z]{2}$/.test(code)) return '';
    return String.fromCodePoint(...Array.from(code, char => 0x1F1E6 + char.charCodeAt(0) - 65));
};

// Solo ranked duels found in one page of the activity feed
const collectFeedGames = (feed) => {
    const games = [];
    const add = (payload, time) => {
        if (payload && payload.gameMode == 'Duels' && payload.gameId) {
            games.push({ gameId: payload.gameId, time: new Date(time), gameMode: payload.competitiveGameMode });
        }
    };
    for (const entry of feed.entries || []) {
        let payload;
        try { payload = JSON.parse(entry.payload); } catch { continue; }
        if (entry.type == 7) {                 // a list of duels
            for (const game of payload) if (game.type == 6) add(game.payload, game.time);
        } else if (entry.type == 6) {          // a single duel
            add(payload, entry.time);
        }
    }
    return games;
};

// Ranked team duels found in one page of the activity feed (custom/party games are ignored)
const collectTeamFeedGames = (feed) => {
    const games = [];
    const add = (payload, time) => {
        if (payload && payload.gameMode == 'TeamDuels' && payload.gameId && payload.competitiveGameMode) {
            games.push({ gameId: payload.gameId, time: new Date(time), gameMode: payload.competitiveGameMode });
        }
    };
    for (const entry of feed.entries || []) {
        let payload;
        try { payload = JSON.parse(entry.payload); } catch { continue; }
        if (entry.type == 7) {
            for (const game of payload) if (game.type == 6) add(game.payload, game.time);
        } else if (entry.type == 6) {
            add(payload, entry.time);
        }
    }
    return games;
};

// Our rating before/after one duel; null if the rating system did not report it
const extractRatings = (duel, userId) => {
    const players = (duel.teams || []).flatMap(team => team.players || []);
    const us = players.find(player => player.playerId == userId);
    const progress = us && us.progressChange && us.progressChange.rankedSystemProgress;
    if (! progress || progress.ratingAfter == null) return null;
    return {
        ratingBefore: progress.ratingBefore,
        ratingAfter: progress.ratingAfter,
        modeRatingBefore: progress.gameModeRatingBefore,
        modeRatingAfter: progress.gameModeRatingAfter,
    };
};

const finiteNumber = (...values) => {
    for (const value of values) {
        if (typeof value == 'number' && Number.isFinite(value)) return value;
        if (typeof value == 'string' && /^\d+(?:\.\d+)?x?$/i.test(value.trim())) {
            const parsed = Number.parseFloat(value);
            if (Number.isFinite(parsed)) return parsed;
        }
    }
    return null;
};

const roundDamageValue = result => {
    if (!result) return null;
    const nested = result.damage && typeof result.damage == 'object' ? result.damage : {};
    return finiteNumber(
        result.damageTaken, result.damage_taken, result.damageReceived, result.damage_received,
        result.damageTakenAmount, result.damage, nested.damageTaken, nested.damage_taken,
        nested.taken, nested.amount, nested.value
    );
};

// GeoGuessr's duel API reports damage dealt per team. In a head-to-head duel,
// the opponent's damageDealt is the damage our team took.
const roundDamageDealtValue = result => result ? finiteNumber(
    result.damageDealt, result.damage_dealt,
    result.damageInflicted, result.damage_inflicted,
    result.damageDealtAmount
) : null;

// Fallback for API variants where damageDealt is absent: health loss on the
// result is the damage that team received during the round.
const roundHealthLoss = result => {
    if (!result) return null;
    const before = finiteNumber(result.healthBefore, result.health_before);
    const after = finiteNumber(result.healthAfter, result.health_after);
    return before != null && after != null ? Math.max(0, before - after) : null;
};

const countryCodeForRound = round => {
    const raw = round && (
        round.panorama?.countryCode ||
        round.countryCode ||
        round.answer?.countryCode
    );
    return typeof raw == 'string' && raw.trim() ? raw.trim().toUpperCase() : null;
};

// Damage dealt and taken in one round, with match multipliers included; null if the API reported none.
const countryDamage = round => {
    const valid = n => Number.isFinite(n) && n >= 0;
    return valid(round.damageDealt) && valid(round.damageTaken)
        ? { dealt: round.damageDealt, taken: round.damageTaken } : null;
};

const countrySummary = rows => {
    let damageRounds = 0, dealt = 0, taken = 0;
    let scoredRounds = 0;
    for (const row of rows) {
        if (row.damage) {
            damageRounds++;
            dealt += row.damage.dealt;
            taken += row.damage.taken;
        }
        if (!Number.isFinite(row.score) || !Number.isFinite(row.opponentScore)) continue;
        scoredRounds++;
    }
    return {
        scoredRounds, damageRounds,
        dealt: damageRounds ? dealt / damageRounds : null,
        taken: damageRounds ? taken / damageRounds : null,
        net: damageRounds ? (dealt - taken) / damageRounds : null,
    };
};

/* One window of the latest rounds, shared by all countries and measured in rounds, so it suits any pace:
   up to 5,000, leaving out rounds older than a year as long as at least 2,000 remain. */
const COUNTRY_WINDOW = { max: 5000, min: 2000, age: 365 * 864e5 };
const countryWindows = (records, mode, now = Date.now()) => {
    const all = [], seen = new Set();
    for (const game of records) {
        if (game.skipped || game.isTeamDuel || game.ratingAfter == null || !game.gameId ||
            !MODES.slice(1).includes(game.gameMode) || (mode !== 'overall' && mode !== game.gameMode)) continue;
        const time = new Date(game.time).getTime();
        if (!Number.isFinite(time)) continue;
        for (const [index, round] of (game.countryRounds || []).entries()) {
            const code = String(round.countryCode || '').toUpperCase();
            const number = round.roundNumber ?? index + 1;
            const key = game.gameId + ':' + number;
            if (!/^[A-Z]{2}$/.test(code) || seen.has(key)) continue;
            seen.add(key);
            all.push({ code, round, time, number, id: game.gameId, abandoned: game.firstGuessRounds === 0 });
        }
    }
    all.sort((a, b) => b.time - a.time || b.number - a.number);
    const latest = all.slice(0, COUNTRY_WINDOW.max);
    const fresh = latest.filter(row => now - row.time <= COUNTRY_WINDOW.age).length;
    const selected = latest.slice(0, Math.max(fresh, COUNTRY_WINDOW.min));
    const groups = new Map();
    for (const { code, round, id, abandoned } of selected) {
        if (!groups.has(code)) groups.set(code, []);
        groups.get(code).push({ damage: countryDamage(round), score: round.score, opponentScore: round.opponentScore, id, abandoned });
    }
    return {
        countries: Array.from(groups, ([code, rows]) => ({ code, rows })),
        since: selected.length ? selected[selected.length - 1].time : null,
        trimmed: selected.length < all.length,
    };
};

const measureCountry = ({ code, rows }) => {
    const summary = countrySummary(rows);
    const scores = rows.map(row => row.score).filter(score => Number.isFinite(score));
    return {
        code, ...summary,
        avgScore: scores.length ? scores.reduce((sum, score) => sum + score, 0) / scores.length : null,
        rounds: rows.length, games: new Set(rows.map(r => r.id)).size,
    };
};

/* Training priority: how far a country is from your usual score difference, weighted by how often
   it appears, in points per 100 rounds; duels without opponent guesses are left out. */
const trainingPriority = countries => {
    const margins = countries.map(({ code, rows }) => ({ code, values: rows
        .filter(row => !row.abandoned && Number.isFinite(row.score) && Number.isFinite(row.opponentScore))
        .map(row => row.score - row.opponentScore) }));
    const all = margins.flatMap(country => country.values);
    const mean = all.reduce((sum, value) => sum + value, 0) / (all.length || 1);
    return new Map(margins.map(({ code, values }) => {
        const n = values.length;
        const relative = values.reduce((sum, value) => sum + value - mean, 0) / (n + 15);
        return [code, { priority: n >= 10 ? relative * n / all.length * 100 : null, priorityRounds: n }];
    }));
};

const extractOpponentPlayers = (duel, userId) => {
    const teams = duel?.teams || [];
    const ourTeam = teams.find(team => (team.players || []).some(player => player.playerId == userId));
    if (!ourTeam) return [];
    const seen = new Set();
    return teams.filter(team => team !== ourTeam).flatMap(team => team.players || []).map(player => {
        const playerId = player.playerId || player.userId || player.id || null;
        const nick = player.nick || player.nickname || player.displayName || player.username || player.name ||
            player.user?.nick || player.profile?.nick || player.user?.name || null;
        const avatarUrl = avatarUrlFor(
            player.pin?.url || player.customImage || player.pinImageId || player.mugshotPath
        );
        const borderUrl = borderUrlFor(player.borderUrl);
        const key = playerId ? `id:${playerId}` : nick ? `nick:${String(nick).toLocaleLowerCase()}` : null;
        if (!key || seen.has(key)) return null;
        seen.add(key);
        return {
            playerId: String(playerId || ''),
            nick: String(nick || ''),
            ...(avatarUrl ? { avatarUrl } : {}),
            ...(borderUrl ? { borderUrl } : {}),
            ...(countryCodeForProfile(player) ? { countryCode: countryCodeForProfile(player) } : {}),
        };
    }).filter(Boolean);
};

const extractTeamGame = (duel, userId) => {
    const teams = duel?.teams || [];
    const ourTeam = teams.find(team => (team.players || []).some(player => player.playerId == userId));
    const theirTeam = teams.find(team => team !== ourTeam);
    if (! ourTeam || ! theirTeam) return null;
    const us = ourTeam.players.find(player => player.playerId == userId);
    const partner = ourTeam.players.find(player => player.playerId != userId);
    const progress = us?.progressChange?.rankedTeamDuelsProgress;
    const result = duel.result || {};
    return {
        rated: !! duel.options?.isRated,
        draw: !! result.isDraw,
        won: result.isDraw ? null : result.winningTeamId ? result.winningTeamId == ourTeam.id : null,
        partnerId: partner ? String(partner.playerId) : '',
        opponentIds: (theirTeam.players || []).map(player => String(player.playerId)),
        ratingBefore: progress?.ratingBefore ?? null,
        ratingAfter: progress?.ratingAfter ?? null,
        positionBefore: progress?.positionBefore ?? null,
        positionAfter: progress?.positionAfter ?? null,
        winStreak: progress?.winStreak ?? null,
        winnerStyle: result.winnerStyle || null,
        teamVersion: TEAM_DATA_VERSION,
    };
};

// GeoGuessr can encode a Street View panorama ID as pairs of hexadecimal digits.
const normalizePanoId = value => {
    const id = typeof value === 'string' ? value.trim() : '';
    if (!/^(?:[0-9a-f]{2})+$/i.test(id)) return id || null;
    const decoded = id.replace(/../g, pair => String.fromCharCode(parseInt(pair, 16)));
    return /^[A-Za-z0-9_-]+$/.test(decoded) ? decoded : id;
};

const extractGameMetrics = (duel, userId, includeLocations = false) => {
    const teams = duel.teams || [];
    const ourTeam = teams.find(team => (team.players || []).some(player => player.playerId == userId));
    const player = ourTeam && (ourTeam.players || []).find(p => p.playerId == userId);
    const winningTeamId = duel.result && duel.result.winningTeamId;
    const ourTeamId = ourTeam && (ourTeam.id ?? ourTeam.teamId);
    const hasResult = !!duel.result && winningTeamId != null;
    const outcome = !hasResult || ourTeamId == null ? null
        : String(ourTeamId) == String(winningTeamId) ? 'win'
        : 'loss';

    const rounds = new Map((duel.rounds || []).map(round => [round.roundNumber, round]));
    const roundResults = new Map((ourTeam && ourTeam.roundResults || []).map(result => [result.roundNumber, result]));
    let precisionHits = 0, precisionCount = 0, scoreTotal = 0, scoreCount = 0, guessTimeTotal = 0, guessTimeCount = 0;

    const scoreForGuess = guess => {
        const score = guess?.score ?? (guess?.isTeamsBestGuessOnRound ? roundResults.get(guess.roundNumber)?.score : null);
        return Number.isFinite(score) ? score : null;
    };
    const secondsForGuess = guess => {
        const start = rounds.get(guess?.roundNumber)?.startTime;
        if (!start || !guess?.created) return null;
        const seconds = (Date.parse(guess.created) - Date.parse(start)) / 1000;
        return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
    };
    for (const guess of player && player.guesses || []) {
        const score = scoreForGuess(guess);
        if (score != null) {
            scoreTotal += score;
            scoreCount++;
            precisionCount++;
            if (score >= 4500) precisionHits++;
        }

        const seconds = secondsForGuess(guess);
        if (seconds != null) {
            guessTimeTotal += seconds;
            guessTimeCount++;
        }
    }

    /* Who guessed first in each round: compare the time of our guess with the earliest guess of the
       opponent(s). A round where only we guessed counts as first; where only they did, as not first.
       Games where the opponent never guessed (abandoned) are left out rather than counted as 100%. */
    const earliestByRound = (players) => {
        const times = new Map();
        for (const p of players) {
            for (const guess of p.guesses || []) {
                const time = Date.parse(guess.created);
                if (! Number.isFinite(time)) continue;
                const known = times.get(guess.roundNumber);
                if (known == null || time < known) times.set(guess.roundNumber, time);
            }
        }
        return times;
    };
    const ourGuessTimes = earliestByRound(player ? [player] : []);
    const opponentGuessTimes = earliestByRound(teams.filter(team => team !== ourTeam).flatMap(team => team.players || []));
    let firstGuessCount = 0, firstGuessRounds = 0;
    if (player && opponentGuessTimes.size) {
        for (const roundNumber of new Set([...ourGuessTimes.keys(), ...opponentGuessTimes.keys()])) {
            const ours = ourGuessTimes.get(roundNumber), theirs = opponentGuessTimes.get(roundNumber);
            firstGuessRounds++;
            if (ours != null && (theirs == null || ours < theirs)) firstGuessCount++;
        }
    }

    const guessesByRound = new Map((player && player.guesses || [])
        .map(guess => [guess.roundNumber, guess]));
    const roundNumbers = new Set([...rounds.keys(), ...guessesByRound.keys(), ...opponentGuessTimes.keys()]);
    const formRounds = [...roundNumbers].filter(n => n != null).sort((a, b) => a - b).map(number => {
        const guess = guessesByRound.get(number);
        const ours = ourGuessTimes.get(number), theirs = opponentGuessTimes.get(number);
        const hasOrder = player && opponentGuessTimes.size && (ours != null || theirs != null);
        return {
            score: scoreForGuess(guess),
            seconds: secondsForGuess(guess),
            first: hasOrder ? ours != null && (theirs == null || ours < theirs) : null,
        };
    });
    const opponentTeams = teams.filter(team => team !== ourTeam);
    const countryRounds = [];
    // An empty array records a successful replay with no eligible guesses.
    // Incomplete replays must stay eligible for a later download.
    const locationRounds = includeLocations && Array.isArray(player?.guesses) && Array.isArray(duel.rounds) ? [] : null;

    const seenRoundNumbers = new Set();
    for (const round of duel.rounds || []) {
        const roundNumber = round.roundNumber;
        if (roundNumber != null) {
            if (seenRoundNumbers.has(roundNumber)) continue;
            seenRoundNumbers.add(roundNumber);
        }
        const countryCode = countryCodeForRound(round);
        const ownResult = roundResults.get(roundNumber);

        const opponentRoundResults = opponentTeams.map(team => ({
            team,
            result: (team.roundResults || []).find(result => result.roundNumber == roundNumber),
        })).filter(item => item.result);

        // Prefer explicit incoming-damage fields, then our team's health loss,
        // and finally the sum of damageDealt reported by opposing teams.
        const explicitDamageTaken = roundDamageValue(ownResult);
        const ownHealthLoss = roundHealthLoss(ownResult);
        const opponentDamageDealt = opponentRoundResults.map(item => ({
            ...item,
            damage: roundDamageDealtValue(item.result),
        }));
        const allOpponentDamageKnown = opponentDamageDealt.length > 0 &&
            opponentDamageDealt.every(item => item.damage != null);
        const damageTaken = explicitDamageTaken != null ? explicitDamageTaken
            : ownHealthLoss != null ? ownHealthLoss
            : allOpponentDamageKnown
                ? opponentDamageDealt.reduce((sum, item) => sum + item.damage, 0)
                : null;

        const explicitDamageDealt = roundDamageDealtValue(ownResult);
        const opponentHealthLosses = opponentRoundResults.map(item => ({
            ...item,
            damage: roundHealthLoss(item.result),
        }));
        const allOpponentHealthLossesKnown = opponentHealthLosses.length > 0 &&
            opponentHealthLosses.every(item => item.damage != null);
        const damageDealt = explicitDamageDealt != null ? explicitDamageDealt
            : allOpponentHealthLossesKnown
                ? opponentHealthLosses.reduce((sum, item) => sum + item.damage, 0)
                : null;

        const roundMetrics = guessesByRound.get(roundNumber);
        if (locationRounds && roundNumber != null && roundMetrics) {
            const { lat, lng, panoId, heading, pitch, zoom } = round.panorama || {};
            locationRounds.push({
                roundNumber, countryCode, damageTaken, damageDealt, score: scoreForGuess(roundMetrics),
                lat, lng, panoId: normalizePanoId(panoId), heading, pitch, zoom,
            });
        }
        if (!countryCode) continue;
        countryRounds.push({
            roundNumber, countryCode, damageTaken, damageDealt,
            score: Number.isFinite(ownResult?.score) ? ownResult.score : scoreForGuess(roundMetrics),
            opponentScore: opponentTeams.length === 1 && Number.isFinite(opponentRoundResults[0]?.result.score)
                ? opponentRoundResults[0].result.score : null,
        });
    }

    return {
        metricsFetched: true,
        metricsVersion: METRICS_VERSION,
        opponents: extractOpponentPlayers(duel, userId),
        opponentsFetched: true,
        firstGuessCount,
        firstGuessRounds,
        outcome,
        winCount: outcome == 'win' ? 1 : 0,
        winGames: hasResult ? 1 : 0,
        precisionHits,
        precisionCount,
        scoreTotal,
        scoreCount,
        countryRounds,
        ...(locationRounds ? { locationRounds } : {}),
        formRounds,
        guessTimeTotal,
        guessTimeCount,
    };
};

/* ------------------------------------------------------------------ *
 *  Storage: our own IndexedDB (one database per user)
 * ------------------------------------------------------------------ */

const idbRequest = (request) => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
});
const idbDone = (tx) => new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
});

const dbPromises = new Map();
const getHistoryDB = (userId) => {
    if (! dbPromises.has(userId)) {
        dbPromises.set(userId, new Promise((resolve, reject) => {
            const request = indexedDB.open(HISTORY_DB_PREFIX + userId, 2);
            request.onupgradeneeded = () => {
                const db = request.result;
                if (! db.objectStoreNames.contains('games')) {
                    db.createObjectStore('games', { keyPath: 'gameId' }).createIndex('timeIndex', 'time');
                }
                if (! db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
                // version 2: team duels live in their own store so the solo statistics never see them
                if (! db.objectStoreNames.contains('teamGames')) {
                    db.createObjectStore('teamGames', { keyPath: 'gameId' }).createIndex('timeIndex', 'time');
                }
            };
            request.onsuccess = () => {
                const db = request.result;
                // let another tab upgrade the database instead of blocking it
                db.onversionchange = () => { db.close(); dbPromises.delete(userId); };
                resolve(db);
            };
            request.onerror = () => { dbPromises.delete(userId); reject(request.error); };
        }));
    }
    return dbPromises.get(userId);
};

const getSyncState = async (db) => {
    const state = await idbRequest(db.transaction('meta').objectStore('meta').get('sync'));
    return state || { key: 'sync', jobs: [], started: false, imported: false, lastSync: 0 };
};

const putSyncState = async (db, state) => {
    const tx = db.transaction('meta', 'readwrite');
    tx.objectStore('meta').put(state);
    await idbDone(tx);
};

const knownTimeRange = async (db) => {
    const edge = async (direction) => {
        const index = db.transaction('games').objectStore('games').index('timeIndex');
        const cursor = await idbRequest(index.openCursor(null, direction));
        return cursor ? cursor.value.time.getTime() : null;
    };
    return { oldest: await edge('next'), newest: await edge('prev') };
};

// Rated games, oldest first
const loadGames = async () => {
    const userId = await fetchUserId();
    const db = await getHistoryDB(userId);
    // Read page progress and games from the same snapshot, including other tabs' commits.
    const tx = db.transaction(['games', 'meta']);
    const [records, state] = await Promise.all([
        idbRequest(tx.objectStore('games').index('timeIndex').getAll()),
        idbRequest(tx.objectStore('meta').get('sync')),
    ]);
    return { userId, records: records.filter(record => record.ratingAfter != null),
        historyPending: !!state?.jobs.some(job => !job.teamOnly) };
};

// Team duels (oldest first) and the names/avatars of the partners
const loadTeamData = async () => {
    const userId = await fetchUserId();
    const db = await getHistoryDB(userId);
    const games = await idbRequest(db.transaction('teamGames').objectStore('teamGames').index('timeIndex').getAll());
    const stored = await idbRequest(db.transaction('meta').objectStore('meta').get('teamPlayers'));
    return { games, players: (stored && stored.players) || {} };
};

/* One-time import of the games already collected by "head-to-head duel statistics",
   so they don't have to be downloaded again. */
const importLegacyHistory = async (db, userId) => {
    if (! indexedDB.databases) return 0;
    const names = (await indexedDB.databases()).map(info => info.name);
    if (! names.includes(LEGACY_DB_NAME)) return 0;

    const legacy = await new Promise((resolve, reject) => {
        const request = indexedDB.open(LEGACY_DB_NAME);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    try {
        const storeName = `duels_${userId}`;
        if (! legacy.objectStoreNames.contains(storeName)) return 0;
        const old = await idbRequest(legacy.transaction(storeName).objectStore(storeName).getAll());
        const tx = db.transaction('games', 'readwrite');
        let count = 0;
        for (const duel of old) {
            if (duel.ourEloAfter == null) continue;
            tx.objectStore('games').put({
                gameId: duel.gameId,
                time: duel.time,
                gameMode: duel.gameMode,
                ratingBefore: duel.ourEloBefore,
                ratingAfter: duel.ourEloAfter,
                modeRatingBefore: duel.ourModeEloBefore,
                modeRatingAfter: duel.ourModeEloAfter,
            });
            count++;
        }
        await idbDone(tx);
        return count;
    } finally {
        legacy.close();
    }
};

/* ------------------------------------------------------------------ *
 *  Sync: download new duels into our database
 *
 *  The activity feed is read from newest to oldest in pages. Unfinished work is kept as a
 *  list of "jobs" {from, to}: walk the feed down from `from` until reaching date `to`
 *  (or the very end of the feed when `to` is null). Jobs survive closing the tab, so an
 *  interrupted first download simply continues next time.
 * ------------------------------------------------------------------ */

const sync = { running: false, added: 0, error: null };
const syncListeners = new Set();
const emitSync = () => {
    for (const listener of syncListeners) {
        try { listener(sync); } catch (e) {
            console.error('[GeoGuessr Advanced Statistics] sync listener failed', e);
        }
    }
};
const syncChannel = new BroadcastChannel('userscript_rating_history');

const formCutoff = () => {
    const date = new Date();
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() - FORM_DAYS + 1);
    return date;
};

function* recentFormGames(games, cutoff) {
    let count = 0;
    for (let i = games.length - 1; i >= 0; i--) {
        const game = games[i];
        if (game.time < cutoff && count >= FORM_ROUNDS) break;
        yield game;
        count += game.formRounds?.length ?? Math.max(game.countryRounds?.length || 0, game.firstGuessRounds || 0);
    }
}

const syncHistory = async (db, userId) => {
    const state = await getSyncState(db);

    if (! state.imported) {
        try {
            await importLegacyHistory(db, userId);
        } catch (e) {
            console.warn('[GeoGuessr Advanced Statistics] could not import the existing database', e);
        }
        state.imported = true;
    }

    /* A game fetched right after it ended may not have its rating yet. Such stubs used to be kept forever,
       so the game never appeared in the stats. Recent stubs are now treated as unknown and fetched again. */
    const allRecords = await idbRequest(db.transaction('games').objectStore('games').getAll());
    const now = Date.now();
    const isRetryable = record => record.ratingAfter == null && now - new Date(record.time).getTime() < UNRATED_RETRY_MS;
    const { oldest, newest: newestAny } = await knownTimeRange(db);
    let newest = newestAny;
    const solid = allRecords.filter(record => ! isRetryable(record)).map(record => new Date(record.time).getTime());
    if (newestAny != null) newest = solid.length ? Math.max(...solid) : null;
    if (! state.started) {
        state.started = true;
        if (newest == null) {
            state.jobs.push({ from: now, to: null });
        } else {
            state.jobs.push({ from: now, to: newest });      // games since the imported data
            state.jobs.push({ from: oldest, to: null });     // anything older than the imported data
        }
    } else {
        // Drop stale "catch-up" jobs left by failed runs; this one covers the same range.
        state.jobs = state.jobs.filter(job => job.to == null || job.retryPage);
        /* Reach back to the last fully successful update (minus the retry window), so a game that
           failed to download or had no rating yet is picked up again even if newer games exist. */
        const coveredTo = state.coveredUntil ? state.coveredUntil - UNRATED_RETRY_MS : null;
        const catchUp = newest ?? newestAny;
        const to = catchUp == null ? coveredTo : coveredTo == null ? catchUp : Math.min(catchUp, coveredTo);
        // Resolve failed pages first so repeated retries cannot accumulate duplicate catch-up jobs.
        const retries = state.jobs.filter(job => job.retryPage);
        state.jobs = [...retries, { from: now, to }, ...state.jobs.filter(job => !job.retryPage)];
    }
    // Team duels played before they were tracked: walk the whole feed once.
    if (state.teamScanVersion != TEAM_SCAN_VERSION && ! state.jobs.some(job => job.scan)) {
        const fullWalk = state.jobs.find(job => job.to == null && job.from == now);
        if (fullWalk) fullWalk.scan = true;      // the first download already reads the whole feed
        else state.jobs.push({ from: now, to: null, scan: true, teamOnly: true });
    }
    await putSyncState(db, state);
    syncChannel.postMessage('syncing');

    let failedDuels = 0;
    const known = new Set(allRecords.filter(record => ! isRetryable(record)).map(record => record.gameId));
    const allTeamRecords = await idbRequest(db.transaction('teamGames').objectStore('teamGames').getAll());
    const isTeamRetryable = record => record.rated && record.ratingAfter == null && now - new Date(record.time).getTime() < UNRATED_RETRY_MS;
    const knownTeam = new Set(allTeamRecords.filter(record => ! isTeamRetryable(record)).map(record => record.gameId));

    while (state.jobs.length) {
        const job = state.jobs[0];
        const feed = await fetchFeed(userId, new Date(job.from));
        if (! feed) throw new Error('could not load the activity feed');

        let failedSolo;
        const records = [];
        const teamRecords = [];
        const commit = async () => {
            const tx = db.transaction(['games', 'teamGames', 'meta'], 'readwrite');
            for (const record of records) tx.objectStore('games').put(record);
            for (const record of teamRecords) tx.objectStore('teamGames').put(record);
            tx.objectStore('meta').put(state);
            await idbDone(tx);
            records.length = 0;
            teamRecords.length = 0;
        };

        try {
            for (const game of job.teamOnly ? [] : collectFeedGames(feed)) {
                if (known.has(game.gameId)) continue;
                const startedAt = Date.now();
                let duel;
                try {
                    duel = await fetchDuel(game.gameId);
                } catch (e) {
                    // Preserve this page even if later games succeed and move the newest date.
                    job.retryPage = true;
                    failedSolo = e;
                    if (++failedDuels >= 3) throw e;
                    continue;
                }
                failedDuels = 0;
                const ratings = duel ? extractRatings(duel, userId) : null;
                // Games without ratings are stored as stubs so they aren't requested again.
                records.push({
                    ...game,
                    ...(ratings || { skipped: true }),
                    ...(duel ? extractGameMetrics(duel, userId, !!ratings) : { metricsFetched: true, metricsVersion: METRICS_VERSION }),
                });
                known.add(game.gameId);
                if (duel) sync.added++;
                emitSync();
                await delay(Math.max(0, DUEL_DOWNLOAD_SPACING_MS - (Date.now() - startedAt)));
            }

            for (const game of collectTeamFeedGames(feed)) {
                if (knownTeam.has(game.gameId)) continue;
                const startedAt = Date.now();
                let duel;
                try {
                    duel = await fetchDuel(game.gameId);
                } catch (e) {
                    if (++failedDuels >= 3) throw e;
                    continue;
                }
                failedDuels = 0;
                const extracted = duel ? extractTeamGame(duel, userId) : null;
                teamRecords.push({
                    ...game,
                    ...(extracted || { unavailable: true, rated: false, rounds: [], teamVersion: TEAM_DATA_VERSION }),
                });
                knownTeam.add(game.gameId);
                if (duel) sync.added++;
                emitSync();
                await delay(Math.max(0, DUEL_DOWNLOAD_SPACING_MS - (Date.now() - startedAt)));
            }
            if (failedSolo) throw failedSolo;
            delete job.retryPage;
        } catch (error) {
            if (failedSolo || records.length || teamRecords.length) await commit();    // keep what we already downloaded on this page
            throw error;
        }

        let next = null;
        if (feed.paginationToken) {
            next = new Date(JSON.parse(atob(feed.paginationToken)).Created.S).getTime();
        }
        const finished = next == null || next >= job.from || (job.to != null && next <= job.to);
        if (finished) {
            if (job.scan) state.teamScanVersion = TEAM_SCAN_VERSION;
            state.jobs.shift();
        } else {
            job.from = next;
        }
        await commit();
        if (job.teamOnly) await delay(250);    // a long walk through old feed pages: stay under rate limits
    }

    // Backfill older games for any missing metrics and opponent identities.
    // Opponent metadata is stored separately so existing metrics do not need to be recalculated.
    const rated = (await idbRequest(db.transaction('games').objectStore('games').index('timeIndex').getAll()))
        .filter(game => game.ratingAfter != null && !game.skipped && !game.isTeamDuel);
    const needsForm = new Set();
    const cutoff = formCutoff();
    for (const mode of MODES) {
        const games = mode == 'overall' ? rated : rated.filter(game => game.gameMode == mode);
        for (const game of recentFormGames(games, cutoff)) {
            if (!Array.isArray(game.formRounds)) needsForm.add(game);
        }
    }
    const pendingBackfill = rated.filter(game => needsForm.has(game) ||
        (game.metricsVersion || 0) < METRICS_VERSION ||
        !game.opponentsFetched).reverse();
    const backfillRecords = [];
    sync.backfillTotal = pendingBackfill.length;
    sync.backfilled = 0;
    const commitBackfill = async () => {
        if (!backfillRecords.length) return;
        const tx = db.transaction('games', 'readwrite');
        for (const record of backfillRecords) tx.objectStore('games').put(record);
        await idbDone(tx);
        backfillRecords.length = 0;
    };
    try {
        for (const game of pendingBackfill) {
            const startedAt = Date.now();
            const duel = await fetchDuel(game.gameId);
            const needsMetrics = (game.metricsVersion || 0) < METRICS_VERSION;
            const needsLocations = !Array.isArray(game.locationRounds);
            const metrics = duel && (needsMetrics || needsForm.has(game) || needsLocations)
                ? extractGameMetrics(duel, userId, needsLocations) : null;
            const updated = needsMetrics
                ? { ...game, ...(metrics || { metricsFetched: true, metricsVersion: METRICS_VERSION }) }
                : { ...game };
            // An incomplete or inaccessible replay must not erase the existing history.
            if (game.countryRounds?.length && (!metrics || metrics.countryRounds.length < game.countryRounds.length)) {
                updated.countryRounds = game.countryRounds;
                for (const field of ['scoreTotal', 'scoreCount', 'precisionCount', 'precisionHits', 'formRounds']) {
                    if (game[field] != null) updated[field] = game[field];
                }
            }
            if (metrics?.locationRounds) updated.locationRounds = metrics.locationRounds;
            if (needsForm.has(game)) updated.formRounds = metrics?.formRounds || [];
            if (game.opponentsFetched) updated.opponents = game.opponents;
            else updated.opponents = metrics?.opponents || (duel ? extractOpponentPlayers(duel, userId) : []);
            updated.opponentsFetched = true;
            backfillRecords.push(updated);
            sync.backfilled++;
            emitSync();
            if (backfillRecords.length >= 50) await commitBackfill();
            await delay(Math.max(0, DUEL_DOWNLOAD_SPACING_MS - (Date.now() - startedAt)));
        }
    } catch (error) {
        await commitBackfill();
        throw error;
    }
    await commitBackfill();

    // Resolve missing profile data for every frequent opponent. A successful
    // profile lookup is versioned; failed requests remain retryable.
    const allGamesForNames = await idbRequest(db.transaction('games').objectStore('games').getAll());
    const nameTargets = new Map();
    for (const game of allGamesForNames) {
        for (const opponent of game.opponents || []) {
            const playerId = String(opponent.playerId || '');
            const hasNick = opponent.nick && opponent.nick != 'Unknown player';
            const needsProfile = (opponent.profileLookupVersion || 0) < PROFILE_LOOKUP_VERSION;
            const needsNick = !hasNick && needsProfile;
            const needsAvatar = !opponent.avatarUrl && needsProfile;
            const needsBorder = (!opponent.borderUrl ||
                (opponent.profileLookupVersion || 0) < PROFILE_LOOKUP_VERSION) && needsProfile;
            const needsCountry = !opponent.countryCode && needsProfile;
            if (!playerId || (!needsNick && !needsAvatar && !needsBorder && !needsCountry)) continue;
            let target = nameTargets.get(playerId);
            if (!target) nameTargets.set(playerId, target = { count: 0, games: new Set() });
            target.count++;
            target.games.add(game);
        }
    }
    const nameQueue = [...nameTargets.entries()]
        .filter(([, target]) => target.count >= RIVALS_MIN_GAMES)
        .sort((a, b) => b[1].count - a[1].count);
    let nameCursor = 0;
    const nameWorkers = Array.from({ length: Math.min(4, nameQueue.length) }, async () => {
        while (nameCursor < nameQueue.length) {
            const item = nameQueue[nameCursor++];
            const [playerId, target] = item;
            const profile = await fetchPlayerProfile(playerId).catch(() => null);
            const nick = playerNickFor(profile);
            const avatarUrl = avatarUrlForProfile(profile);
            const borderUrl = borderUrlForProfile(profile);
            const countryCode = countryCodeForProfile(profile);
            for (const game of target.games) {
                game.opponents = (game.opponents || []).map(opponent => {
                    if (String(opponent.playerId || '') != playerId) return opponent;
                    const needsProfile = (opponent.profileLookupVersion || 0) < PROFILE_LOOKUP_VERSION;
                    const needsNick = (!opponent.nick || opponent.nick == 'Unknown player') &&
                        needsProfile;
                    const needsAvatar = !opponent.avatarUrl && needsProfile;
                    const needsBorder = (!opponent.borderUrl ||
                        (opponent.profileLookupVersion || 0) < PROFILE_LOOKUP_VERSION) && needsProfile;
                    const needsCountry = !opponent.countryCode && needsProfile;
                    return {
                        ...opponent,
                        ...(nick && needsNick ? { nick } : {}),
                        ...(avatarUrl && needsAvatar ? { avatarUrl } : {}),
                        ...(borderUrl && needsBorder ? { borderUrl } : {}),
                        ...(countryCode && needsCountry ? { countryCode } : {}),
                        ...(profile ? { profileLookupVersion: PROFILE_LOOKUP_VERSION } : {}),
                    };
                });
            }
        }
    });
    await Promise.all(nameWorkers);
    if (nameQueue.length) {
        const namesTx = db.transaction('games', 'readwrite');
        for (const game of allGamesForNames) {
            if (nameQueue.some(([, target]) => target.games.has(game))) namesTx.objectStore('games').put(game);
        }
        await idbDone(namesTx);
    }

    // Names, avatars and flags of team partners (the duel itself only has their ids)
    try {
        const teamNow = await idbRequest(db.transaction('teamGames').objectStore('teamGames').getAll());
        const stored = await idbRequest(db.transaction('meta').objectStore('meta').get('teamPlayers'));
        const teamPlayers = (stored && stored.players) || {};
        let changed = false;
        for (const playerId of new Set(teamNow.map(game => game.partnerId).filter(Boolean))) {
            if (teamPlayers[playerId] && teamPlayers[playerId].v >= TEAM_PROFILE_VERSION) continue;
            const profile = await fetchPlayerProfile(playerId).catch(() => null);
            if (! profile) continue;        // stays retryable
            teamPlayers[playerId] = {
                v: TEAM_PROFILE_VERSION,
                nick: playerNickFor(profile),
                avatarUrl: avatarUrlForProfile(profile),
                borderUrl: borderUrlForProfile(profile),
                countryCode: countryCodeForProfile(profile),
            };
            changed = true;
            await delay(DUEL_DOWNLOAD_SPACING_MS);
        }
        if (changed) {
            const tx = db.transaction('meta', 'readwrite');
            tx.objectStore('meta').put({ key: 'teamPlayers', players: teamPlayers });
            await idbDone(tx);
        }
    } catch (e) {
        console.warn('[GeoGuessr Advanced Statistics] could not load team partner profiles', e);
    }

    state.coveredUntil = now;
    state.lastSync = Date.now();
    state.metricsVersion = METRICS_VERSION;
    state.playerNamesVersion = PLAYER_NAMES_VERSION;
    await putSyncState(db, state);
};

const runSync = async (manual = false) => {
    if (sync.running) return;
    sync.running = true;
    sync.added = 0;
    sync.backfillTotal = 0;
    sync.error = null;
    emitSync();

    let didSync = false;
    try {
        // Automatic updates skip if another tab is already updating; a manual refresh waits for its turn.
        await navigator.locks.request('userscript_rating_history_sync', manual ? {} : { ifAvailable: true }, async (lock) => {
            if (! lock) return;                    // another tab is already updating
            const userId = await fetchUserId();
            await syncHistory(await getHistoryDB(userId), userId);
            didSync = true;
        });
    } catch (error) {
        console.error('[GeoGuessr Advanced Statistics] update failed', error);
        sync.error = (error && error.message) || 'unknown error';
    } finally {
        sync.running = false;
        emitSync();
        if (didSync) syncChannel.postMessage('synced');
    }
};

// Update only when the data is older than minAgeMs, or when an earlier update was left unfinished
const maybeSync = async (minAgeMs) => {
    if (sync.running) return;
    try {
        const userId = await fetchUserId();
        const state = await getSyncState(await getHistoryDB(userId));
        if (state.jobs.length || state.teamScanVersion != TEAM_SCAN_VERSION || state.metricsVersion != METRICS_VERSION || state.playerNamesVersion != PLAYER_NAMES_VERSION || Date.now() - state.lastSync >= minAgeMs) await runSync();
    } catch (error) {
        console.warn('[GeoGuessr Advanced Statistics] skipped update:', error && error.message);
    }
};

/* ------------------------------------------------------------------ *
 *  Daily aggregation: one point per day = rating at the end of that day
 * ------------------------------------------------------------------ */

const pad = n => String(n).padStart(2, '0');
const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseDayKey = key => {
    const [y, m, d] = key.split('-').map(Number);
    return new Date(y, m - 1, d);
};
const normalizeTime = t =>
    typeof t === 'string' ? t
    : (t && typeof t === 'object') ? `${t.year}-${pad(t.month)}-${pad(t.day)}`
    : null;

const fmt = n => Math.round(n).toLocaleString();
const percent = n => `${n.toLocaleString(undefined, { maximumFractionDigits: 1 })}%`;
const seconds = n => `${n.toLocaleString(undefined, { maximumFractionDigits: 1 })}s`;
const signed = n => n > 0 ? `+${fmt(n)}` : n < 0 ? `\u2212${fmt(Math.abs(n))}` : '0';
const deltaClass = n => n > 0 ? 'up' : n < 0 ? 'down' : 'flat';

const modeToLabel = mode => {
    switch (mode) {
        case 'overall': return 'Overall';
        case 'StandardDuels': return 'Moving';
        case 'NoMoveDuels': return 'No move';
        case 'NmpzDuels': return 'NMPZ';
    }
};

const buildDaily = (games, mode, profileRating = null) => {
    const before = g => mode == 'overall' ? g.ratingBefore : g.modeRatingBefore;
    const after = g => mode == 'overall' ? g.ratingAfter : g.modeRatingAfter;

    const byDay = new Map();
    const statsByDay = new Map();
    let peak = -Infinity;
    const cutoff = formCutoff();
    let monthlyChange = 0;
    let openingRating = null;
    let previousRating = null;
    for (const game of games) {
        if (game.metricsFetched) {
            const key = dayKey(game.time);
            let stats = statsByDay.get(key);
            if (!stats) {
                stats = { winCount: 0, winGames: 0, precisionHits: 0, precisionCount: 0, scoreTotal: 0, scoreCount: 0, guessTimeTotal: 0, guessTimeCount: 0, firstGuessCount: 0, firstGuessRounds: 0 };
                statsByDay.set(key, stats);
            }
            stats.winCount += game.winCount || 0;
            stats.winGames += game.winGames || 0;
            stats.precisionHits += game.precisionHits || 0;
            stats.precisionCount += game.precisionCount || 0;
            stats.scoreTotal += game.scoreTotal || 0;
            stats.scoreCount += game.scoreCount || 0;
            stats.guessTimeTotal += game.guessTimeTotal || 0;
            stats.guessTimeCount += game.guessTimeCount || 0;
            stats.firstGuessCount += game.firstGuessCount || 0;
            stats.firstGuessRounds += game.firstGuessRounds || 0;
        }

        const value = after(game);
        if (value == null) continue;
        peak = Math.max(peak, before(game) ?? value, value);
        // Use the first match's opening rating even after a season reset.
        if (game.time >= cutoff) {
            openingRating ??= before(game) ?? previousRating ?? value;
            monthlyChange = value - openingRating;
        }
        previousRating = value;
        const key = dayKey(game.time);
        const entry = byDay.get(key);
        if (entry) {
            entry.close = value;   // games arrive in chronological order, so the last one wins
            entry.games++;
        } else {
            byDay.set(key, { open: before(game) ?? value, close: value, games: 1 });
        }
    }
    if (byDay.size == 0) return null;

    // Fill days without games with the previous rating so the time axis stays continuous.
    const keys = [...byDay.keys()];
    const lastKey = parseDayKey(keys[keys.length - 1]);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const stop = today > lastKey ? today : lastKey;

    // A refund can arrive without a duel. Only the current balance is known.
    if (mode == 'overall' && Number.isFinite(profileRating) && profileRating > 0 && profileRating !== previousRating) {
        const key = dayKey(today);
        const entry = byDay.get(key);
        if (entry) entry.close = profileRating;
        else byDay.set(key, { open: previousRating, close: profileRating, games: 0 });
        monthlyChange = profileRating - (openingRating ?? previousRating);
        peak = Math.max(peak, profileRating);
    }

    const points = [];
    const meta = new Map();
    let prev = null;
    for (const cursor = parseDayKey(keys[0]); cursor <= stop; cursor.setDate(cursor.getDate() + 1)) {
        const key = dayKey(cursor);
        const entry = byDay.get(key);
        const close = entry ? entry.close : prev;
        const change = entry ? close - (prev ?? entry.open) : 0;
        points.push({ time: key, value: close });
        meta.set(key, {
            games: entry ? entry.games : 0,
            change,
            ...(statsByDay.get(key) || {}),
        });
        prev = close;
    }
    return { points, meta, peak, monthlyChange };
};

/* ------------------------------------------------------------------ *
 *  Activity helpers (calendar heatmap)
 * ------------------------------------------------------------------ */

// First day of the week in the user's locale, as a JS weekday (0 = Sunday); Monday if unknown
const WEEK_START = (() => {
    try {
        const locale = new Intl.Locale(navigator.language);
        const info = locale.getWeekInfo ? locale.getWeekInfo() : locale.weekInfo;
        if (info && info.firstDay) return info.firstDay % 7;
    } catch { /* fall through */ }
    return 1;
})();

const weekdayName = (dow) => new Date(2023, 0, 1 + dow).toLocaleDateString(undefined, { weekday: 'short' });   // 1 Jan 2023 was a Sunday
const plural = (n, one, many) => `${n.toLocaleString()} ${n == 1 ? one : many}`;

/* Maps a value to a colour level 1..4 by its rank among all values, so a single huge day
   doesn't wash out the rest of the calendar (ties land in the middle of their rank range). */
const makeLevelFn = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const cache = new Map();
    return (value) => {
        if (! cache.has(value)) {
            let less = 0, equal = 0;
            for (const x of sorted) {
                if (x < value) less++;
                else if (x == value) equal++;
            }
            cache.set(value, 1 + Math.min(3, Math.floor((less + equal / 2) / sorted.length * 4)));
        }
        return cache.get(value);
    };
};

/* ------------------------------------------------------------------ *
 *  Profile and teammate avatars
 * ------------------------------------------------------------------ */

// GeoGuessr draws the profile avatar on <canvas data-engine="three.js ...">. Show that very canvas in our own one.
const findProfileAvatarCanvas = () => {
    const candidates = [...document.querySelectorAll('canvas[data-engine^="three.js"]')]
        .filter(canvas => canvas.width > 0 && canvas.height > 0 && canvas.height / canvas.width > 1.2)
        .sort((a, b) => b.width * b.height - a.width * a.height);
    return candidates[0] || null;
};

// Starts mirroring into `box`; onFirstFrame / onLost toggle the visible state. Returns { destroy }.
const startProfileMirror = (box, onFirstFrame, onLost) => {
    let stopped = false;
    let source = null;
    let canvas = null;
    let context = null;
    let shown = false;
    let searches = 0;
    let timer = 0;
    let frame = 0;
    const probe = document.createElement('canvas');
    probe.width = 8;
    probe.height = 16;
    const probeContext = probe.getContext('2d');      // stays on the GPU: only 8x16 pixels are ever read back

    // A WebGL canvas reads back as empty when it is sampled outside the frame it was drawn in; skip such frames.
    const isBlank = candidate => {
        probeContext.clearRect(0, 0, probe.width, probe.height);
        probeContext.drawImage(candidate, 0, 0, probe.width, probe.height);
        const pixels = probeContext.getImageData(0, 0, probe.width, probe.height).data;
        for (let i = 3; i < pixels.length; i += 4) if (pixels[i] > 0) return false;
        return true;
    };

    const draw = () => {
        if (!canvas) {
            canvas = document.createElement('canvas');
            context = canvas.getContext('2d');
            box.append(canvas);
        }
        if (canvas.width !== source.width || canvas.height !== source.height) {
            canvas.width = source.width;
            canvas.height = source.height;
        }
        context.clearRect(0, 0, canvas.width, canvas.height);
        context.drawImage(source, 0, 0);
        if (!shown) {
            shown = true;
            onFirstFrame();
        }
    };

    const rearm = delay => {
        timer = setTimeout(() => { frame = requestAnimationFrame(tick); }, delay);
    };
    const tick = () => {
        if (stopped) return;
        if (!source?.isConnected) {
            if (shown) {
                shown = false;
                onLost();
            }
            source = findProfileAvatarCanvas();
            if (!source) {
                if (++searches <= 60) rearm(250);
                return;
            }
        }
        if (document.hidden || box.offsetParent === null) {
            rearm(250);
            return;
        }
        if (source.width && source.height && !isBlank(source)) draw();
        rearm(0);
    };
    frame = requestAnimationFrame(tick);

    return {
        destroy() {
            stopped = true;
            clearTimeout(timer);
            cancelAnimationFrame(frame);
            if (canvas) canvas.remove();
        },
    };
};

// Full-body picture of another player (for the "most frequent teammate" card), cached per user.
const teammateFigureCache = new Map();
const loadTeammateFigure = async (userId) => {
    if (! userId || userId == 'unknown') return null;
    if (! teammateFigureCache.has(userId)) {
        let url = null;
        try {
            const profile = await fetchPlayerProfile(userId);
            const user = profileUser(profile) || {};
            const picture = user.avatar && user.avatar.fullBodyPath || user.fullBodyPin;
            if (typeof picture == 'string' && picture) url = /^(https?|data):/.test(picture) ? picture : `${GG_ORIGIN}/images/plain/${picture}`;
        } catch (error) {
            console.warn('[GeoGuessr Advanced Statistics] teammate picture unavailable', error);
        }
        teammateFigureCache.set(userId, url);
    }
    return teammateFigureCache.get(userId);
};

const fillTeammateFigure = async (container, userId) => {
    const url = await loadTeammateFigure(userId);
    if (! container.isConnected) return;
    const img = [...container.querySelectorAll('img.team-hero-figure')].find(node => node.dataset.id == userId);
    if (! img) return;
    const wrap = img.parentElement;
    if (! url) {
        wrap.classList.add('no-figure');          // only now is the round avatar shown instead
        return;
    }
    img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
    img.addEventListener('error', () => wrap.classList.add('no-figure'), { once: true });
    img.src = url;
};

/* ---- File exports ---- */
// Download a single consistent snapshot, including unfinished sync jobs and cached profiles.
const exportHistory = async () => {
    const db = await getHistoryDB(await fetchUserId());
    const names = Array.from(db.objectStoreNames);
    const tx = db.transaction(names, 'readonly');
    const stores = {};
    const requests = names.map(name => {
        const store = tx.objectStore(name);
        const indexes = Array.from(store.indexNames, key => {
            const index = store.index(key);
            return { name: key, keyPath: index.keyPath, unique: index.unique, multiEntry: index.multiEntry };
        });
        stores[name] = { keyPath: store.keyPath, autoIncrement: store.autoIncrement, indexes };
        return idbRequest(store.getAll()).then(records => { stores[name].records = records; });
    });
    await Promise.all([...requests, idbDone(tx)]);
    const snapshot = { format: 1, database: db.name, version: db.version, exportedAt: new Date().toISOString(), stores };
    // IndexedDB distinguishes dates from ISO strings, and missing fields from undefined.
    const json = JSON.stringify(snapshot, function (key, value) {
        if (this[key] instanceof Date) return { $date: value };
        if (value === undefined) return { $undefined: true };
        return value;
    });
    return new Blob([json], { type: 'application/json' });
};

const saveFile = (blob, filename) => {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
};

// Crop the transparent padding on the profile canvas once per preview. Keep remote
// images on a scratch canvas until we know the browser will allow JPEG encoding.
const printableImage = source => {
    if (!source || !(source.naturalWidth || source.width) || !(source.naturalHeight || source.height)) return null;
    const canvas = document.createElement('canvas');
    const width = canvas.width = source.naturalWidth || source.width;
    const height = canvas.height = source.naturalHeight || source.height;
    const ctx = canvas.getContext('2d');
    try {
        ctx.drawImage(source, 0, 0, width, height);
        const pixels = ctx.getImageData(0, 0, width, height).data;
        let left = width, right = -1, top = height, bottom = -1;
        for (let y = 0; y < height; y++) {
            for (let x = 0; x < width; x++) {
                if (pixels[4 * (y * width + x) + 3] < 12) continue;
                left = Math.min(left, x);
                right = Math.max(right, x);
                top = Math.min(top, y);
                bottom = y;
            }
        }
        if (right < left) return null;
        return { canvas, left, top, width: right - left + 1, height: bottom - top + 1 };
    } catch {
        return null;
    }
};

const drawProgressPoster = (canvas, stats, portrait) => {
    const width = canvas.width = portrait ? 1080 : 1920;
    const height = canvas.height = portrait ? 2040 : 1080;
    const ctx = canvas.getContext('2d');
    const ink = '#211437', lime = '#dcff70', cream = '#f5f0e6';
    const box = (x, y, w, h, radius, color) => {
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.roundRect(x, y, w, h, radius);
        ctx.fill();
    };
    const label = (text, x, y, size, color, maxWidth, italic = false, centered = false) => {
        const font = px => (italic ? 'italic ' : '') + '900 ' + px + 'px GeoGuessr, "Arial Black", system-ui, sans-serif';
        ctx.font = font(size);
        const scale = Math.min(1, maxWidth / ctx.measureText(text).width);
        ctx.font = font(size * scale);
        ctx.textBaseline = 'middle';
        ctx.textAlign = centered ? 'center' : 'left';
        ctx.fillStyle = color;
        ctx.fillText(text, x, y, maxWidth);
    };
    const pill = (text, x, y, w, h, color, foreground) => {
        box(x, y, w, h, h / 2, color);
        label(text.toUpperCase(), x + w / 2, y + h / 2, h * .46, foreground, w - 42, true, true);
    };
    const bg = ctx.createLinearGradient(0, 0, width, height);
    bg.addColorStop(0, '#8761f5');
    bg.addColorStop(1, '#5d34cb');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, width, height);

    const cx = portrait ? 540 : 1470;
    const cy = portrait ? 710 : 468;
    const radius = portrait ? 339 : 319;
    ctx.strokeStyle = '#ffffff52';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(cx, cy, radius + 27, 0, 2 * Math.PI);
    ctx.stroke();
    box(cx - radius, cy - radius, radius * 2, radius * 2, radius, lime);
    const avatar = stats.avatar;
    if (avatar) {
        // Fit the entire silhouette, including companions at either foot.
        // The circle is a backdrop, so its curved edge must not clip the artwork.
        const top = portrait ? 315 : 65;
        const bottom = cy + radius;
        const maxWidth = portrait ? 880 : 760;
        const scale = Math.min(maxWidth / avatar.width, (bottom - top) / avatar.height);
        const w = avatar.width * scale, h = avatar.height * scale;
        ctx.save();
        ctx.shadowColor = '#21143755';
        ctx.shadowBlur = 32;
        ctx.shadowOffsetY = 12;
        ctx.drawImage(avatar.canvas, avatar.left, avatar.top, avatar.width, avatar.height,
            cx - w / 2, bottom - h, w, h);
        ctx.restore();
    } else {
        label(Array.from(stats.name)[0], cx, cy, 410, ink, radius * 1.5, true, true);
    }

    const flag = stats.flag;
    const left = portrait ? 70 : 86;
    const headerY = portrait ? 128 : 105;
    if (flag) {
        ctx.save();
        ctx.beginPath();
        ctx.roundRect(left, headerY - 19, 57, 38, 6);
        ctx.clip();
        ctx.drawImage(flag.canvas, left, headerY - 19, 57, 38);
        ctx.restore();
    }
    const headerX = left + (flag ? 78 : 0);
    label('GEOGUESSR   /   ' + stats.mode.toUpperCase(), headerX, headerY, 34, cream, 840, true);
    label(stats.name, left, portrait ? 221 : 250, portrait ? 114 : 150, '#fff', portrait ? 940 : 975, true);

    if (portrait) {
        pill('Best rating', 386, 1092, 308, 66, ink, lime);
        label(stats.best, 540, 1326, 274, '#fff', 940, false, true);
    } else {
        pill('Best rating', left, 352, 205, 62, ink, lime);
        label(stats.best, left, 566, 244, '#fff', 925);
    }

    const cards = stats.cards;
    const gap = 22;
    const columns = portrait ? 2 : cards.length;
    const cardWidth = (width - 2 * left - gap * (columns - 1)) / columns;
    const cardTop = portrait ? 1540 : 842;
    const cardHeight = portrait ? 175 : 190;
    label(stats.period.toUpperCase(), left, cardTop - 32, 24, cream, width - left * 2, true);
    cards.forEach((card, index) => {
        const column = portrait ? index % columns : index;
        const row = portrait ? Math.floor(index / columns) : 0;
        const x = left + column * (cardWidth + gap);
        const y = cardTop + row * (cardHeight + gap);
        const color = card.lime ? lime : cream;
        box(x, y, cardWidth, cardHeight, 40, color);
        label(card.title.toUpperCase(), x + 27, y + 43, 26, ink, cardWidth - 54, true);
        label(card.value, x + 25, y + 119, 90, ink, cardWidth - 50, true);
    });
};

/* ---- Modal styles and markup ---- */
const MODAL_CSS = `
:host { all: initial; }
*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
[hidden] { display: none !important; }
button { font: inherit; color: inherit; background: none; border: 0; cursor: pointer; }

.overlay {
    --purple: #7950e5;
    --ink: #211437;
    --lime: #dcff70;
    --cream: #f5f0e6;
    --coral: #ff7155;
    --lilac: #ccb8fa;
    --font: GeoGuessr, ui-rounded, "Arial Rounded MT Bold", "Nunito", system-ui, sans-serif;
    position: fixed;
    inset: 0;
    z-index: 2147483000;
    overflow: hidden;
    background: var(--purple);
    color: var(--ink);
    font-family: var(--font);
    -webkit-font-smoothing: antialiased;
    opacity: 0;
    transition: opacity .25s ease;
}
.overlay.open { opacity: 1; }

/* 16:9 canvas that scales to any window; everything inside is sized in cqw */
.stage {
    position: absolute;
    left: 50%;
    top: 50%;
    width: min(100vw, 177.7778vh);
    aspect-ratio: 16 / 9;
    transform: translate(-50%, -50%);
    container-type: inline-size;
    overflow: hidden;
    background: var(--purple);
}

/* ---- top bar ---- */
.top {
    position: absolute;
    z-index: 10;
    left: 4.2cqw;
    right: 3cqw;
    top: 1.8cqw;
    display: flex;
    align-items: center;
    gap: .6cqw;
    height: 3cqw;
}
.nav { display: flex; gap: .5cqw; }
.nav button, .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 3cqw;
    padding: 0 1.2cqw;
    border-radius: 99px;
    font-size: 1cqw;
    font-weight: 800;
    font-style: italic;
    letter-spacing: .03em;
    text-transform: uppercase;
    white-space: nowrap;
}
.btn { transition: background-color .15s ease, opacity .15s ease; }
/* Apply selection colors together so the label never flashes against the previous background. */
.nav button { background: rgba(255, 255, 255, .14); color: #fff; }
.nav button:not(.active):hover { background: rgba(255, 255, 255, .26); }
.nav button.active { background: var(--lime); color: var(--ink); cursor: default; }
.status { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: right; padding: 0 1cqw; font-size: .95cqw; font-weight: 700; font-style: italic; color: var(--lilac); }
.actions { display: flex; gap: .5cqw; }
.more-actions { position: relative; }
.btn.soft { width: 3cqw; padding: 0; gap: .26cqw; background: rgba(255,255,255,.16); }
.btn.soft i { width: .32cqw; height: .32cqw; border-radius: 50%; background: #fff; }
.btn.soft:hover, .btn.soft[aria-expanded="true"] { background: var(--ink); }
.action-menu {
    position: absolute;
    top: calc(100% + .55cqw);
    right: 0;
    width: 16cqw;
    padding: .5cqw;
    border-radius: 1.5cqw;
    background: var(--cream);
    box-shadow: 0 .8cqw 2.4cqw #21143740;
}
.action-menu :is(button, a) { display: block; width: 100%; padding: .85cqw 1cqw; border-radius: 1cqw; text-align: left; font-size: 1.08cqw; font-weight: 800; color: inherit; text-decoration: none; }
.action-menu :is(button:enabled, a):is(:hover, :focus-visible) { background: var(--ink); color: var(--lime); }
.action-menu button:disabled, .save-jpeg:disabled { opacity: .5; cursor: default; }
.jpeg-dialog {
    margin: auto;
    border: 0;
    border-radius: 28px;
    width: min(94vw, 820px);
    max-height: 94vh;
    background: var(--ink);
    color: var(--cream);
    box-shadow: 0 30px 90px #12092966;
}
.location-dialog::backdrop, .jpeg-dialog::backdrop { background: rgba(23,13,43,.55); backdrop-filter: blur(12px); }
.jpeg-content { display: grid; gap: 18px; padding: clamp(16px, 3vh, 30px); }
.jpeg-head, .jpeg-footer { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.jpeg-head h2 { font-size: 24px; font-weight: 900; font-style: italic; text-transform: uppercase; }
.jpeg-close { width: 36px; height: 36px; background: #ffffff20; border-radius: 50%; font-weight: 900; }
.jpeg-close:hover { background: #ffffff38; }
.jpeg-preview { display: grid; grid-template: minmax(0, 1fr) / minmax(0, 1fr); place-items: center; min-width: 0; height: min(56vh, 510px); background: #130b22; border-radius: 18px; overflow: hidden; }
.jpeg-preview canvas { display: block; width: 100%; height: 100%; min-width: 0; min-height: 0; object-fit: contain; }
.jpeg-formats { display: flex; gap: 6px; flex-wrap: wrap; }
.jpeg-formats label { position: relative; cursor: pointer; }
.jpeg-formats input { position: absolute; opacity: 0; }
.jpeg-formats span, .save-jpeg { display: block; padding: 13px 18px; border-radius: 24px; background: #ffffff18; font-size: 14px; font-weight: 800; }
.jpeg-formats input:checked + span { background: var(--cream); color: var(--ink); }
.jpeg-formats input:focus-visible + span { outline: 2px solid var(--lime); outline-offset: 2px; }
.save-jpeg { background: var(--lime); color: var(--ink); text-transform: uppercase; font-style: italic; }
.save-jpeg:hover { background: #ecffa9; }
.jpeg-error { color: var(--coral); }
.jpeg-error:empty { display: none; }
.metric-tiles .metric-face {
    display: flex;
    align-items: center;
    height: 100%;
    padding: 0 1.2cqw;
    border-radius: inherit;
    background: var(--cream);
    color: var(--ink);
    pointer-events: none;
    transition: background-color .15s ease, transform .15s ease;
}
.btn.round { width: 3cqw; padding: 0; background: var(--ink); color: var(--cream); font-size: 1.3cqw; font-style: normal; }
.btn.round:hover { background: #000; }
.nav button:focus-visible, .btn:focus-visible, .modes button:focus-visible { outline: .2cqw solid var(--lime); outline-offset: .2cqw; }

/* ---- decoration ---- */
.ghost {
    position: absolute;
    left: -1.5cqw;
    top: 15cqw;
    z-index: 0;
    font-size: 21cqw;
    font-weight: 900;
    font-style: italic;
    line-height: 1;
    letter-spacing: -.03em;
    white-space: nowrap;
    color: #8259e8;
    pointer-events: none;
    user-select: none;
}
.rail {
    position: absolute;
    z-index: 2;
    left: 1.5cqw;
    top: 7cqw;
    writing-mode: vertical-rl;
    transform: rotate(180deg);
    font-size: .95cqw;
    font-weight: 800;
    font-style: italic;
    letter-spacing: .1em;
    text-transform: uppercase;
    color: var(--lilac);
}

/* ---- page ---- */
.page { position: absolute; inset: 0; z-index: 1; }

.hero { position: absolute; z-index: 3; left: 4.2cqw; top: 6.8cqw; width: 58cqw; }
.modes { display: flex; gap: .5cqw; }
.modes button {
    height: 2.5cqw;
    padding: 0 1.2cqw;
    border-radius: 99px;
    background: rgba(255, 255, 255, .16);
    color: #fff;
    font-size: .95cqw;
    font-weight: 800;
    font-style: italic;
    letter-spacing: .03em;
    text-transform: uppercase;
}
.modes button:not(.active):hover { background: rgba(255, 255, 255, .28); }
.modes button.active { background: var(--ink); color: var(--lime); cursor: default; }

.who { height: 8.8cqw; display: flex; align-items: center; gap: 1.5cqw; margin-top: 1.5cqw; }
.nick {
    --nick-size: 8.4cqw;
    flex: none;
    width: max-content;
    white-space: nowrap;
    font-size: var(--nick-size);
    font-weight: 900;
    line-height: 1;
    letter-spacing: -.025em;
    text-transform: uppercase;
    color: #fff;
    -webkit-text-stroke: .12cqw currentColor;
    padding-bottom: .4cqw;
}
.nick.multiline {
    max-width: 50cqw;
    white-space: normal;
    overflow-wrap: anywhere;
    text-wrap: balance;
    line-height: 1.1;
}
.flag { display: inline-flex; flex-shrink: 0; font-size: 4cqw; line-height: 1; }
.flag img {
    display: block;
    width: 5.6cqw;
    height: 3.8cqw;
    object-fit: cover;
    border-radius: .6cqw;
    box-shadow: 0 .35cqw .9cqw rgba(33, 20, 55, .35);
}

.rating { margin-top: .9cqw; }
.pill, .rivals-delta {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: var(--pill-height, 1.8cqw);
    padding: 0 var(--pill-padding, .8cqw);
    font-size: var(--pill-font-size, .76cqw);
    line-height: 1;
    border-radius: 99px;
    white-space: nowrap;
}
.pill-small {
    --pill-height: 1.6cqw;
    --pill-padding: .7cqw;
    --pill-font-size: .68cqw;
}
.pill-large {
    --pill-height: 2.2cqw;
    --pill-padding: 1.1cqw;
    --pill-font-size: .92cqw;
}
.pill {
    background: var(--ink);
    color: var(--lime);
    font-weight: 800;
    font-style: italic;
    letter-spacing: .04em;
    text-transform: uppercase;
}
.rating-row { display: flex; align-items: flex-end; gap: 1.8cqw; margin-top: .5cqw; }
.rating-num {
    font-size: 12.6cqw;
    font-weight: 900;
    line-height: .95;
    letter-spacing: -.035em;
    color: #fff;
    -webkit-text-stroke: .22cqw #fff;
    font-variant-numeric: tabular-nums;
}
/* Leave room for the stroke and thousands separators at the edge of the reel. */
.rating-reel { display: block; white-space: nowrap; clip-path: inset(-8% -12% -13%); }
.rating-digit { display: inline-block; position: relative; }
.rating-digit::before, .rating-digit::after {
    position: absolute;
    left: 0;
}
.rating-digit::before { content: attr(data-start); bottom: 250%; }
.rating-digit::after { content: attr(data-middle); bottom: 125%; }
.delta {
    display: inline-flex;
    align-items: center;
    flex: none;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
    margin-bottom: 1.5cqw;
    padding: .3cqw 1.2cqw .4cqw;
    border-radius: 99px;
    font-size: 2.3cqw;
    font-weight: 900;
    font-style: italic;
    line-height: 1.1;
    background: var(--lilac);
    color: var(--ink);
}
.delta:empty { display: none; }
.delta small {
    margin-left: .95em;
    font-size: .46em;
    font-style: normal;
    font-weight: 800;
    letter-spacing: .05em;
    text-transform: uppercase;
    opacity: .72;
}
.delta.up { background: var(--lime); }
.delta.down { background: var(--coral); }
.rating-ctx { display: none; margin-top: .8cqw; font-size: 1.25cqw; font-weight: 700; font-style: italic; color: var(--lilac); }

/* ---- avatar ---- */
.avatar {
    position: absolute;
    z-index: 2;
    right: 1.5cqw;
    bottom: 0;
    width: 35cqw;
    height: 100%;
    pointer-events: none;
}
.avatar img, .avatar canvas {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: contain;
    object-position: center bottom;
}
.avatar canvas { opacity: 0; }
.avatar.live canvas { opacity: 1; }
.avatar.live img { opacity: 0; }

/* ---- cards ---- */
.cards {
    position: absolute;
    z-index: 4;
    left: 4.2cqw;
    right: 37cqw;
    bottom: 2.4cqw;
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: .8cqw;
}
.card {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 13cqw;
    padding: 1.5cqw 1.6cqw 1.4cqw;
    border-radius: 2.4cqw;
    background: var(--cream);
}
.card.lime { background: var(--lime); }
.card .pill { align-self: flex-start; background: var(--ink); color: var(--cream); }
.card.lime .pill { color: var(--lime); }
.card .v {
    display: block;
    margin-top: 1cqw;
    font-size: 5.4cqw;
    font-weight: 900;
    font-style: italic;
    line-height: 1;
    letter-spacing: -.03em;
    white-space: nowrap;
    -webkit-text-stroke: .1cqw var(--ink);
    font-variant-numeric: tabular-nums;
}
.card .sub {
    margin-top: auto;
    padding-top: .7cqw;
    font-size: .98cqw;
    font-weight: 700;
    line-height: 1.25;
    color: rgba(33, 20, 55, .72);
}

.cards .card { padding: 1.4cqw 1cqw; border-radius: 1.8cqw; }
.cards .v { font-size: 3.65cqw; margin-top: 1.55cqw; }
.cards .sub { font-size: .88cqw; }

.form-note {
    position: absolute;
    z-index: 4;
    left: 4.2cqw;
    bottom: 16.8cqw;
    font-size: 1cqw;
    font-weight: 800;
    font-style: italic;
    letter-spacing: .06em;
    text-transform: uppercase;
    color: var(--lilac);
}

.state {
    position: absolute;
    z-index: 8;
    left: 50%;
    top: 46%;
    transform: translate(-50%, -50%);
    padding: 1.6cqw 2.8cqw;
    border-radius: 2cqw;
    background: var(--ink);
    color: var(--cream);
    font-size: 1.3cqw;
    font-weight: 800;
    font-style: italic;
    line-height: 1.45;
    text-align: center;
}

/* ---- Activity page ---- */
.act-controls {
    position: absolute;
    left: 4.2cqw;
    right: 4.2cqw;
    top: 6.8cqw;
    z-index: 6;                     /* above .act-body, which covers the whole page */
    display: flex;
    align-items: center;
    gap: 1.2cqw;
}
.act-controls [data-el="actPeriods"] { margin-left: auto; }
.act-body { position: absolute; inset: 0; }
.act-left, .act-right { position: absolute; top: 11.4cqw; height: 42.1cqw; display: flex; flex-direction: column; gap: 1.4cqw; }
.act-left { left: 4.2cqw; width: 61.5cqw; }
.act-right { left: 67.2cqw; width: 28.6cqw; }

.panel {
    position: relative;
    padding: 1.3cqw 1.8cqw;
    border-radius: 2.6cqw;
    background: var(--ink);
}
.panel-head { display: flex; align-items: center; justify-content: space-between; gap: 1cqw; min-height: 2cqw; }
.panel-title {
    font-size: 1.6cqw;
    font-weight: 900;
    letter-spacing: -.01em;
    text-transform: uppercase;
    color: var(--lime);
    -webkit-text-stroke: .05cqw currentColor;
}
.panel-note { font-size: .85cqw; font-weight: 700; font-style: italic; letter-spacing: 0; text-transform: none; color: var(--lilac); -webkit-text-stroke: 0; }
em.panel-note { margin-left: .8cqw; }

.months-panel { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.months { flex: 1; min-height: 0; display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: .8cqw; }
.weekdays-panel { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.weekdays { flex: 1; min-height: 0; display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: .5cqw; }

/* bar charts (months and weekdays) */
.wd-col { display: flex; flex-direction: column; align-items: center; min-width: 0; min-height: 0; }
.wd-track { position: relative; flex: 1; width: 100%; min-height: 0; margin-top: 2.4cqw; }
.wd-bar {
    position: absolute;
    left: 50%;
    bottom: 0;
    width: min(3.4cqw, 74%);
    transform: translateX(-50%);
    border-radius: 1cqw;
    background: var(--lime);
    transition: height .5s ease;
}
.wd-count {
    position: absolute;
    left: 50%;
    bottom: calc(100% + .4cqw);
    transform: translateX(-50%);
    font-size: 1.1cqw;
    font-weight: 900;
    line-height: 1;
    white-space: nowrap;
    color: var(--lime);
}
.wd-name { margin-top: .6cqw; font-size: 1.15cqw; font-weight: 900; line-height: 1; text-transform: uppercase; color: #fff; }
.wd-col.best .wd-bar { background: var(--cream); }
.wd-col.best .wd-count { color: var(--cream); font-size: 1.45cqw; }
.wd-col.future { opacity: .28; }
.wd-col.current .wd-name { color: var(--lime); }
.weekdays .wd-bar { width: min(2.6cqw, 70%); border-radius: .8cqw; }
.weekdays .wd-count { font-size: .95cqw; }
.weekdays .wd-col.best .wd-count { font-size: 1.2cqw; }
.weekdays .wd-name { font-size: 1cqw; }

/* calendar heatmap */
.heat-panel { flex: none; padding-bottom: 1.2cqw; }
.heat-scroll { margin-top: .5cqw; overflow: hidden; }
.heat { display: grid; grid-template-rows: auto repeat(7, 1fr); grid-template-columns: 3cqw repeat(54, minmax(0, 1fr)); gap: .22cqw; align-items: center; }
.heat .wd, .heat .mo { font-size: .72cqw; font-weight: 800; line-height: 1; white-space: nowrap; color: var(--lilac); }
.heat .wd { padding-right: .6cqw; }
.cell { aspect-ratio: 1; border-radius: .3cqw; background: rgba(255, 255, 255, .07); }
.cell[data-t="f"] { background: rgba(245, 240, 230, .45); }
.cell[data-t="u"][data-l="1"] { background: rgba(220, 255, 112, .3); }
.cell[data-t="u"][data-l="2"] { background: rgba(220, 255, 112, .52); }
.cell[data-t="u"][data-l="3"] { background: rgba(220, 255, 112, .76); }
.cell[data-t="u"][data-l="4"] { background: #dcff70; }
.cell[data-t="d"][data-l="1"] { background: rgba(255, 113, 85, .32); }
.cell[data-t="d"][data-l="2"] { background: rgba(255, 113, 85, .54); }
.cell[data-t="d"][data-l="3"] { background: rgba(255, 113, 85, .78); }
.cell[data-t="d"][data-l="4"] { background: #ff7155; }
.cell.today { box-shadow: 0 0 0 .14cqw var(--lilac); }
.cell[data-day]:hover { box-shadow: 0 0 0 .18cqw #fff; }
.legend { display: flex; align-items: center; gap: .3cqw; font-size: .78cqw; font-weight: 800; color: var(--lilac); }
.legend .cell { display: inline-block; width: .95cqw; height: .95cqw; }
.legend span:first-child { margin-right: .3cqw; }
.legend span:last-child { margin-left: .3cqw; }

/* summary cards */
.act-stats { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .8cqw; flex: none; }
.act-stats .card { min-height: 0; padding: 1.1cqw 1.3cqw 1.1cqw; border-radius: 1.9cqw; }
.act-stats .card .v { margin-top: .6cqw; font-size: 3.5cqw; -webkit-text-stroke-width: .07cqw; }
.act-stats .card .v small { margin-left: .35em; font-size: .34em; font-style: normal; letter-spacing: .02em; text-transform: uppercase; -webkit-text-stroke: 0; }
.act-stats .card .sub { margin-top: .5cqw; padding-top: 0; font-size: .8cqw; }

/* tooltip over calendar days */
.tip {
    position: absolute;
    z-index: 20;
    left: 0;
    top: 0;
    padding: .7cqw 1cqw;
    border-radius: 1cqw;
    background: var(--cream);
    color: var(--ink);
    white-space: nowrap;
    pointer-events: none;
    opacity: 0;
    transition: opacity .12s ease;
}
.tip.on { opacity: 1; }
.tip .d { font-size: .8cqw; font-weight: 800; color: rgba(33, 20, 55, .6); }
.tip .v { font-size: 1.5cqw; font-weight: 900; line-height: 1.2; }
.tip .v .up { color: #4f7d00; }
.tip .v .down { color: #d8432a; }
.tip .c { font-size: .8cqw; font-weight: 700; color: rgba(33, 20, 55, .7); }

/* ---- History page ---- */
.act-controls [data-el="ranges"] { margin-left: auto; }
.chart-panel { flex: 1; min-height: 0; display: flex; flex-direction: column; background: var(--ink); padding-bottom: 1.6cqw; }
.chart-wrap { position: relative; flex: 1; min-height: 0; margin-top: .8cqw; }
.chart { position: absolute; inset: 0; }
.metric-tiles { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 1cqw; }
.metric-tiles button { flex: 1; min-height: 0; padding: 0; border-radius: 2.2cqw; text-align: left; }
.metric-tiles .metric-face {
    flex-direction: column;
    justify-content: center;
    align-items: flex-start;
    gap: .45cqw;
    padding: 0 2cqw;
}
.metric-tiles button:hover:not(.active) .metric-face { background: #fff; transform: translateX(-.25cqw); }
.metric-tiles button.active { cursor: default; }
.metric-tiles button.active .metric-face { background: var(--ink); color: var(--cream); }
.metric-tiles button:focus-visible { outline: .2cqw solid var(--lime); outline-offset: .2cqw; }
.mt-name { font-size: 1.9cqw; font-weight: 900; font-style: italic; line-height: 1.1; letter-spacing: -.01em; text-transform: uppercase; }
.metric-tiles .active .mt-name { color: var(--lime); }
.mt-desc { font-size: .95cqw; font-weight: 700; opacity: .7; }

.overlay:not([data-tab="progress"]) .ghost { display: none; }

/* ---- Countries page ---- */
.country-tools { margin-left: auto; display: flex; align-items: center; gap: .6cqw; }
.country-search {
    width: 17cqw;
    height: 2.5cqw;
    padding: 0 1.2cqw;
    border: 0;
    border-radius: 99px;
    background: rgba(255, 255, 255, .16);
    color: #fff;
    font: 800 1cqw/1 var(--font);
    font-style: italic;
    outline: none;
}
[data-el="countryView"] .country-search { width: 13cqw; padding: 0 .85cqw; }
[data-el="countryView"] .country-name-cell { max-width: 13cqw; text-overflow: ellipsis; overflow: hidden; }
[data-el="countryView"] .country-tools { flex-shrink: 0; }
.country-table td.country-active { font-weight: 900; color: #5132a3; }
[data-el="countryView"] .country-table :is(td,th) { padding-inline: .5cqw; }
.country-search::placeholder { color: rgba(255, 255, 255, .6); }
.country-search:focus { background: rgba(255, 255, 255, .26); box-shadow: 0 0 0 .2cqw var(--lime); }
.btn.dark { height: 2.5cqw; background: var(--ink); color: var(--lime); }
.btn.dark:hover { background: #000; }

.country-panel { flex: 1; min-height: 0; display: flex; flex-direction: column; background: var(--cream); color: var(--ink); }
.country-panel .panel-title { color: var(--ink); }
.country-panel .panel-note { color: rgba(33, 20, 55, .55); }
.country-scroll {
    flex: 1;
    min-height: 0;
    margin-top: .6cqw;
    overflow-y: auto;
    overscroll-behavior: contain;
    scrollbar-width: thin;
    scrollbar-color: rgba(33, 20, 55, .3) transparent;
}
.country-table { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 1.05cqw; }
.country-table thead th { position: sticky; top: 0; z-index: 2; padding: .4cqw .8cqw .6cqw; background: var(--cream); text-align: right; }
.country-table th:first-child, .country-table td:first-child { text-align: left; }
.country-table th button {
    font-size: .78cqw;
    font-weight: 800;
    font-style: italic;
    letter-spacing: .05em;
    text-transform: uppercase;
    white-space: nowrap;
    color: rgba(33, 20, 55, .5);
}
.country-table th button:hover, .country-table th button.active,
.rivals-table th button:hover, .rivals-table th button.active { color: var(--ink); }
.country-table th button span,
.rivals-table th button span { display: inline-block; min-width: .9em; margin-left: .2em; }
.country-table td {
    padding: .5cqw .8cqw;
    text-align: right;
    font-weight: 800;
    white-space: nowrap;
    color: var(--ink);
    font-variant-numeric: tabular-nums;
}
.country-table tbody tr:hover td,
.rivals-table tbody tr:hover td { background: rgba(33, 20, 55, .06); }
.country-table tbody tr td:first-child,
.rivals-table tbody tr td:first-child { border-radius: .8cqw 0 0 .8cqw; }
.country-table tbody tr td:last-child,
.rivals-table tbody tr td:last-child { border-radius: 0 .8cqw .8cqw 0; }
.country-name-cell { font-weight: 900; text-transform: uppercase; letter-spacing: -.005em; }
.country-flag { width: 2cqw; height: 1.4cqw; margin-right: .8cqw; border-radius: .25cqw; object-fit: cover; vertical-align: middle; }
.country-empty-row, .rivals-empty { padding: 3cqw 1cqw !important; text-align: center !important; font-style: italic; color: rgba(33, 20, 55, .55) !important; }

.rank-card { flex: 1; min-height: 0; display: flex; flex-direction: column; padding: 1.4cqw 1.7cqw; border-radius: 2.4cqw; }
.rank-card.best { background: var(--ink); color: var(--cream); }
.rank-card.worst { background: var(--ink); color: var(--cream); }
.rank-card .pill { align-self: flex-start; }
.rank-card.best .pill { background: var(--cream); color: var(--ink); }
.rank-card.worst .pill { background: var(--cream); color: var(--ink); }
.rank-list { flex: 1; min-height: 0; display: flex; flex-direction: column; justify-content: space-evenly; margin-top: .5cqw; }
.country-rank-row { display: grid; grid-template-columns: 1.8cqw 1fr auto; align-items: center; gap: .7cqw; }
.country-rank-number { font-size: 1.25cqw; font-weight: 900; font-style: italic; }
.rank-card.best .country-rank-number { color: var(--cream); }
.rank-card.best .country-rank-value { color: var(--lime); }
.rank-card.worst .country-rank-value { color: var(--coral); }
.country-rank-country { min-width: 0; display: flex; align-items: center; gap: .7cqw; }
.country-rank-country .country-flag { margin-right: 0; flex: none; }
.country-rank-country span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 1.1cqw; font-weight: 900; text-transform: uppercase; }
.country-rank-value { font-size: 1.2cqw; font-weight: 900; font-variant-numeric: tabular-nums; }
.country-rank-empty { font-size: .95cqw; font-weight: 700; font-style: italic; opacity: .7; }

.country-meta { flex: none; display: grid; grid-template-columns: repeat(2, 1fr); gap: .6cqw; padding: 1.2cqw 1.5cqw; border-radius: 2.2cqw; background: var(--cream); color: var(--ink); }
.country-meta div { display: flex; flex-direction: column; gap: .3cqw; min-width: 0; }
.country-meta b { font-size: 1.9cqw; font-weight: 900; font-style: italic; line-height: 1; letter-spacing: -.02em; font-variant-numeric: tabular-nums; }
.country-meta span { font-size: .78cqw; font-weight: 800; line-height: 1.2; color: rgba(33, 20, 55, .6); }

/* "How rating works" dialog */
.country-method-overlay {
    position: absolute;
    inset: 0;
    z-index: 50;
    display: grid;
    place-items: center;
    background: rgba(23, 13, 43, .52);
    backdrop-filter: blur(12px) saturate(.8);
}
.country-method-frame {
    width: min(100vw, 177.7778vh);
    container-type: inline-size;
    display: grid;
    place-items: center;
    pointer-events: none;
}
.country-method-dialog { pointer-events: auto; width: 60cqw; max-height: 50cqw; overflow-y: auto; padding: 2.4cqw 2.6cqw; border-radius: 2.8cqw; background: var(--cream); color: var(--ink); }
.country-method-dialog-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 2cqw; }
.country-method-dialog h3 { margin-top: .8cqw; font-size: 2.8cqw; font-weight: 900; line-height: 1; letter-spacing: -.02em; text-transform: uppercase; }
.country-method-close { height: 2.5cqw; padding: 0 1.4cqw; border-radius: 99px; background: var(--ink); color: var(--cream); font-size: .95cqw; font-weight: 800; font-style: italic; letter-spacing: .04em; }
.country-method-close:hover { background: #000; }
.country-method-lead { margin: 1.3cqw 0 1.1cqw; font-size: 1.15cqw; font-weight: 700; line-height: 1.4; }
.country-method-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: .8cqw; }
.country-method-step { padding: 1.2cqw 1.4cqw; border-radius: 1.8cqw; background: var(--ink); color: var(--cream); }
.country-method-step b { display: block; font-size: 1cqw; font-weight: 900; font-style: italic; text-transform: uppercase; color: var(--lime); }
.country-method-step p { margin-top: .4cqw; font-size: .92cqw; font-weight: 600; line-height: 1.4; opacity: .85; }
.country-method-formula { margin-top: .9cqw; padding: 1cqw 1.3cqw; border-radius: 1.4cqw; background: var(--lime); font-size: .98cqw; font-weight: 800; line-height: 1.4; }
.country-method-note { margin-top: .9cqw; font-size: .88cqw; font-weight: 600; line-height: 1.4; opacity: .7; }

/* ---- Shared player tables ---- */
.rivals-scroll { overflow: auto; }
.rivals-table { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 1cqw; }
.rivals-table th { position: sticky; z-index: 3; background: var(--cream); text-align: center; white-space: nowrap; }
.rivals-table thead th { top: 0; padding: .4cqw .6cqw .6cqw; }
.rivals-table th:first-child { text-align: left; }
.rivals-table th button { font-size: .76cqw; font-weight: 800; font-style: italic; letter-spacing: .05em; text-transform: uppercase; color: rgba(33, 20, 55, .5); }
.rivals-table td { padding: .35cqw .5cqw; text-align: center; white-space: nowrap; color: var(--ink); font-weight: 900; font-variant-numeric: tabular-nums; }
.rivals-table td.rivals-player-cell { text-align: left; }

.rivals-player-link { display: flex; align-items: center; gap: .5cqw; min-width: 0; color: var(--ink); text-decoration: none; }
.rivals-player-identity { display: flex; align-items: center; gap: .4cqw; min-width: 0; }
[data-el="rivalsTable"] { table-layout: fixed; }
[data-el="rivalsTable"] th:first-child { width: 52%; }
.teams-table .rivals-player-name { max-width: 14cqw; }
.rivals-player-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 1.1cqw; font-weight: 900; line-height: 1.1; }
.rivals-player-flag { display: inline-flex; flex: none; }
.rivals-player-flag .country-flag { width: 1.7cqw; height: 1.2cqw; margin: 0; border-radius: .2cqw; }

.rivals-player-avatar-wrap { --frame: 3.8cqw; position: relative; width: var(--frame); height: var(--frame); flex: none; display: inline-flex; align-items: center; justify-content: center; }
.rivals-player-avatar { position: relative; z-index: 1; width: calc(var(--frame) * .47); height: calc(var(--frame) * .47); border-radius: 50%; object-fit: cover; background: rgba(33, 20, 55, .12); }
.rivals-player-avatar-fallback { position: absolute; z-index: 0; width: calc(var(--frame) * .47); height: calc(var(--frame) * .47); display: inline-flex; align-items: center; justify-content: center; border-radius: 50%; background: var(--ink); color: var(--lime); font-size: calc(var(--frame) * .2); font-weight: 900; text-transform: uppercase; }
.rivals-player-avatar-wrap.is-broken .rivals-player-avatar { display: none; }
.rivals-player-border { position: absolute; inset: 0; z-index: 2; width: var(--frame); height: var(--frame); object-fit: contain; pointer-events: none; }

.rivals-none { color: rgba(33, 20, 55, .35); font-weight: 800; }
.rivals-delta { min-width: 3.4cqw; background: rgba(33, 20, 55, .08); font-weight: 900; font-style: italic; }
.rivals-delta.up { background: var(--lime); }
.rivals-delta.down { background: var(--coral); }
.rivals-delta.flat { color: rgba(33, 20, 55, .5); }
.rivals-table-delta.up { color: #4f7d00; }
.rivals-table-delta.down { color: #d8432a; }
.rivals-table-delta.flat { color: rgba(33, 20, 55, .5); }

/* ---- Locations dialog ---- */
.location-dialog {
    margin: auto; width: min(94vw, 1250px); height: min(86vh, 880px);
    border: 0; border-radius: 24px; background: var(--ink); color: var(--cream);
    box-shadow: 0 30px 90px #12092966; container-type: inline-size;
}
.location-content, [data-el="locationResults"] {
    display: flex; flex-direction: column; gap: 1cqw; min-height: 0; flex: 1;
}
.location-content { height: 100%; padding: 2cqw; }
.location-controls { display: flex; align-items: center; gap: 1cqw; flex-wrap: wrap; z-index: 3; }
.location-dialog .modes button.active { background: var(--lime); color: var(--ink); }
.location-dialog [data-el="locationFilters"] :is(button, summary) { background: #ffffff20; }
.location-dialog [data-el="locationFilters"] section { max-height: 52vh; overflow-y: auto; }
.location-dialog [data-el="locationFilters"] section div { max-height: min(26cqw, 39vh); }
[data-el="locationLoader"] {
    margin: auto; width: min(100%, 600px); overflow: auto; padding: 18px;
    text-align: center; line-height: 1.55; font-size: clamp(14px, 1.35cqw, 17px);
}
[data-el="locationLoader"] h3 {
    font-size: clamp(24px, 3cqw, 38px); line-height: 1.15; font-weight: 900;
    font-style: italic; letter-spacing: -.03em; text-wrap: balance;
}
[data-el="locationLoader"] p { margin: 16px 0; color: #e2d9f5; text-wrap: pretty; }
[data-el="locationLoader"] strong { display: block; margin-top: 26px; color: var(--lime); }
[data-el="locationLoader"] small { display: block; margin-top: 14px; color: var(--lilac); }

[data-el="locationLoader"] progress {
    display: block; margin: 20px auto 10px; height: 12px; width: min(100%, 440px);
    appearance: none; border: 0; border-radius: 12px; overflow: hidden;
    background: #ffffff24; accent-color: var(--lime);
}
[data-el="locationLoader"] progress::-webkit-progress-bar { background: transparent; }
[data-el="locationLoader"] progress::-webkit-progress-value { background: var(--lime); }
[data-el="locationLoader"] progress::-moz-progress-bar { background: var(--lime); }
[data-el="locationLoader"] output { font-weight: 800; font-variant-numeric: tabular-nums; }
[data-el="locationLoader"] button {
    display: block; margin: 14px auto 0; background: var(--lime); color: var(--ink);
    font-size: 14px; height: auto; padding: 12px 24px; border-radius: 30px;
}
[data-el="locationLoader"] button:disabled { opacity: .65; }


/* ---- Locations filter styles ---- */
[data-el="locationFilters"] {
    display: flex; align-items: center; gap: .75cqw; margin-left: auto;
    font-size: 1cqw; font-weight: 800; color: white;
}
[data-el="locationFilters"] :is(button, summary) {
    background: var(--ink); color: var(--lime); border-radius: 2cqw; padding: 0 1.15cqw;
    cursor: pointer; font: inherit; line-height: 2.5cqw;
}
[data-el="locationFilters"] details { position: relative; margin-right: .6cqw; }
[data-el="locationFilters"] section {
    position: absolute; top: 3cqw; width: 23cqw; padding: .8cqw; background: var(--ink);
    box-shadow: 0 1cqw 2cqw #14072c55; border-radius: 1cqw;
}
[data-el="locationFilters"] section div { max-height: 26cqw; overflow-y: auto; margin-top: .5cqw; }
[data-el="locationFilters"] label { display: flex; align-items: center; padding: .55cqw; cursor: pointer; }
[data-el="locationFilters"] label:hover { background: #ffffff19; }
[data-el="locationFilters"] label b { margin-left: auto; color: var(--lime); }
[data-el="locationFilters"] input[type="checkbox"] { margin: 0 .7cqw 0 0; accent-color: var(--lime); }
[data-el="locationFilters"] input:is([type="search"], [type="number"]) {
    width: 100%; background: var(--cream); color: var(--ink); height: 2.35cqw;
    border-radius: .6cqw; border: 0; padding: 0 .6cqw; font: inherit;
}
[data-el="locationFilters"] input[type="number"] { width: 5.3cqw; }

/* ---- Locations table styles ---- */
[data-el="locationTable"] { display: flex; flex-direction: column; min-height: 0; flex: 1; background: var(--cream); color: var(--ink); border-radius: 1.3cqw; padding: .3cqw 1cqw; }
[data-el="locationTable"] tbody tr { position: relative; }
[data-el="locationTable"] a { color: inherit; text-decoration: none; }
[data-el="locationTable"] a::after { content: ''; position: absolute; inset: 0; border-radius: .8cqw; }
[data-el="locationTable"] a:focus-visible::after { outline: .2cqw solid #5132a3; outline-offset: -.2cqw; }
[data-el="locationTable"] tr:hover:not(:has(a)) td { background: transparent; }
.location-pages { display: flex; justify-content: center; gap: 1.6cqw; padding: .65cqw; font-size: 1cqw; font-weight: 800; }
.location-pages button { color: inherit; font: inherit; }
.location-pages button:disabled { opacity: .4; cursor: default; }



/* ---- Locations export styles ---- */
[data-el="locationExport"] {
    display: flex; align-items: center; justify-content: space-between; flex: none;
    min-height: 3cqw; font-size: 1cqw; color: white;
}
[data-el="locationExport"] button {
    margin-left: auto; border: 0; border-radius: 2cqw; padding: .5cqw 1cqw;
    font: inherit; font-weight: 800; background: #e0ff65; color: #201636; cursor: pointer;
}
[data-el="locationExport"] button:disabled { opacity: .45; cursor: default; }
[data-el="locationExport"] button:enabled:hover { background: white; }


/* ---- Rivals page ---- */
.rival-card { flex: 1; min-height: 0; display: flex; align-items: center; gap: .8cqw; padding: 1.4cqw 1.7cqw; border-radius: 2.4cqw; }
.rival-card.best { background: var(--ink); color: var(--cream); }
.rival-card.worst { background: var(--ink); color: var(--cream); }
.rival-card-identity { display: flex; align-items: center; gap: .6cqw; width: 100%; }
.rival-card-identity .country-flag { flex: none; width: 1.7cqw; height: 1.2cqw; margin: 0; }
.rival-card .rivals-player-avatar-wrap { --frame: 4.8cqw; }
.rival-card.worst .rivals-player-avatar-fallback { background: var(--coral); color: var(--ink); }
.rival-card-body { min-width: 0; flex: 1; display: flex; flex-direction: column; align-items: flex-start; gap: .6cqw; }
.rival-card.best .metric-label, .rival-card.worst .metric-label { background: var(--cream); color: var(--ink); }
.rival-card-name { min-width: 0; overflow-wrap: anywhere; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; font-size: 1.7cqw; font-weight: 900; line-height: 1.1; color: inherit; text-decoration: none; }
.rival-card-stats { display: flex; flex-direction: column; align-items: flex-start; gap: .3cqw; }
.rival-card-stats .rivals-delta { height: auto; min-width: 0; padding: 0; background: none; font-size: 2.5cqw; letter-spacing: -.02em; }
.rival-card.best .rivals-delta { color: var(--lime); }
.rival-card.worst .rivals-delta { color: var(--coral); }
.rival-card-sub { font-size: .9cqw; font-weight: 700; opacity: .7; }
.rival-card-none { font-size: 1cqw; font-weight: 700; font-style: italic; line-height: 1.4; opacity: .7; }

/* ---- Teams page ---- */
.team-frequent { flex: none; height: 19.6cqw; }
.team-overview { flex: none; height: 19.6cqw; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); grid-template-rows: 6.6cqw 1fr 1fr; gap: .8cqw; }
.team-chart-panel { flex: 1; min-height: 0; display: flex; flex-direction: column; background: var(--ink); padding-bottom: 1.1cqw; }

/* the most frequent teammate */
.team-hero { position: relative; height: 100%; display: flex; border-radius: 2.6cqw; background: var(--ink); color: var(--cream); overflow: hidden; }
.team-hero.empty { align-items: center; justify-content: center; }
.team-hero-main { flex: 1; min-width: 0; display: flex; flex-direction: column; padding: 1.6cqw 2cqw 1.7cqw; }
.team-hero .pill { align-self: flex-start; background: var(--cream); color: var(--ink); }
.team-hero-identity { display: flex; align-items: center; gap: 1.1cqw; margin-top: 1cqw; min-width: 0; }
.team-frequency-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 3.5cqw; font-weight: 900; line-height: 1.1; letter-spacing: -.02em; -webkit-text-stroke: .06cqw currentColor; }
.team-hero-identity .country-flag { width: 3cqw; height: 2.1cqw; margin: 0; border-radius: .35cqw; flex: none; box-shadow: 0 .3cqw .8cqw rgba(0, 0, 0, .3); }
.team-hero-metrics { margin-top: auto; display: grid; grid-template-columns: 1.45fr repeat(4, minmax(0, 1fr)); gap: 1cqw; }
.team-hero-metrics b { display: block; font-size: 2.4cqw; font-weight: 900; font-style: italic; line-height: 1; letter-spacing: -.02em; white-space: nowrap; -webkit-text-stroke: .05cqw currentColor; font-variant-numeric: tabular-nums; }
.team-hero-metrics b.max { color: var(--lime); }
.team-hero-metrics span { display: block; margin-top: .5cqw; font-size: .75cqw; font-weight: 800; font-style: italic; letter-spacing: .05em; text-transform: uppercase; color: var(--lilac); }
.team-hero-figure-wrap { position: relative; flex: none; width: 17cqw; }
.team-hero-figure { position: absolute; right: 1.2cqw; bottom: -3.4cqw; height: 22.4cqw; width: auto; opacity: 0; transition: opacity .35s ease; }
.team-hero-figure.loaded { opacity: 1; }
.team-hero-pin { display: none; position: absolute; right: 2.5cqw; bottom: 2cqw; }
.team-hero-pin .rivals-player-avatar-wrap { --frame: 12cqw; }
.team-hero-pin .rivals-player-avatar-fallback { background: var(--lime); color: var(--ink); }
.team-hero-figure-wrap.no-figure .team-hero-pin { display: block; }

/* overview cards */
.team-overview .card { min-height: 0; padding: .8cqw 1.2cqw .8cqw; border-radius: 1.9cqw; display: grid; grid-template-columns: auto 1fr; grid-template-rows: auto auto; align-items: center; column-gap: .8cqw; row-gap: .3cqw; }
.team-overview .team-peak { grid-column: 1 / -1; }
.team-overview .card .v { margin: 0; min-width: 0; justify-self: end; font-size: 1.95cqw; -webkit-text-stroke-width: .05cqw; }
.team-overview .team-peak .v { font-size: 3.3cqw; }
.team-overview .card .sub { grid-column: 1 / -1; margin: 0; padding: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: .72cqw; }

/* chart */
.team-chart-panel .panel-title { white-space: nowrap; }
.team-select { min-width: 0; max-width: 10cqw; text-overflow: ellipsis; height: 1.9cqw; padding: 0 .8cqw; border: 0; border-radius: 99px; background: rgba(255, 255, 255, .12); color: var(--cream); font: 800 .8cqw/1 var(--font); font-style: italic; color-scheme: dark; cursor: pointer; }
.team-chart-wrap { position: relative; flex: 1; min-height: 0; margin-top: .6cqw; }
.team-legend { display: flex; flex-wrap: wrap; gap: .3cqw .9cqw; margin-top: .5cqw; font-size: .75cqw; font-weight: 700; color: var(--lilac); }
.team-legend i { display: inline-block; width: .65cqw; height: .65cqw; margin-right: .35cqw; border-radius: 50%; }
.tip .team-tip-row { display: flex; align-items: center; gap: .5cqw; font-size: .85cqw; font-weight: 700; }
.tip .team-tip-row i { flex: none; width: .65cqw; height: .65cqw; border-radius: 50%; }
.tip .team-tip-row b { margin-left: auto; padding-left: .8cqw; font-weight: 900; }

@media (prefers-reduced-motion: reduce) {
    .overlay, .overlay * { transition: none !important; }
    .metric-tiles button:hover:not(.active) .metric-face { transform: none; }
}
`;

const MODAL_HTML = `
<div class="overlay" data-tab="progress">
  <div class="stage" data-el="stage" role="dialog" aria-modal="true" aria-label="Statistics">
    <div class="ghost" aria-hidden="true">PROGRESS</div>
    <div class="rail" data-el="rail">/STATS \u00b7 PROGRESS</div>
    <header class="top">
      <nav class="nav" data-el="views" aria-label="Sections">
        <button type="button" data-view="progress" class="active">Progress</button>
        <button type="button" data-view="history">History</button>
        <button type="button" data-view="activity">Activity</button>
        <button type="button" data-view="countries">Countries</button>
        <button type="button" data-view="rivals">Rivals</button>
        <button type="button" data-view="teams">Teams</button>
      </nav>
      <span class="status" data-el="status"></span>
      <div class="actions">
        <div class="more-actions">
          <button class="btn soft" data-el="more" type="button" aria-label="More actions" aria-expanded="false" aria-haspopup="menu" aria-controls="actionMenu"><i></i><i></i><i></i></button>
          <div class="action-menu" id="actionMenu" data-el="actionMenu" role="menu" aria-label="Actions" hidden>
            <button type="button" role="menuitem" data-el="openLocation" aria-haspopup="dialog">Locations</button>
            <button type="button" role="menuitem" data-el="download">Download JPEG</button>
            <button type="button" role="menuitem" data-el="refresh">Refresh</button>
            <button type="button" role="menuitem" data-el="exportDb">Export database</button>
            <a role="menuitem" data-el="documentation" href="https://github.com/BabaGarage/GeoGuessr-Advanced-Statistics" target="_blank" rel="noopener noreferrer">Documentation</a>
          </div>
        </div>
        <button class="btn round" data-el="close" type="button" title="Close" aria-label="Close">\u2715</button>
      </div>
    </header>

    <section class="page" data-el="progressView">
      <div class="avatar" data-el="avatar"><img data-el="avatarImg" alt="" hidden></div>
      <div class="hero">
        <div class="modes" data-el="modes" hidden></div>
        <div class="who">
          <h1 class="nick" data-el="nick">\u00a0</h1>
          <span class="flag" data-el="flag"></span>
        </div>
        <div class="rating">
          <span class="pill pill-large" data-el="ratingLabel">Rating</span>
          <div class="rating-row">
            <b class="rating-num" data-el="value">\u2013</b>
            <span class="delta flat" data-el="delta"></span>
          </div>
          <p class="rating-ctx" data-el="ratingContext"></p>
        </div>
      </div>
      <div class="form-note" data-el="formNote"></div>
      <div class="cards" aria-label="Progress metrics">
        <div class="card lime">
          <span class="pill">4.5k+ guesses</span>
          <b class="v" data-el="precision">\u2013</b>
          <span class="sub" data-el="precisionContext">\u2013</span>
        </div>
        <div class="card lime">
          <span class="pill">Avg. guess score</span>
          <b class="v" data-el="avgGuessScore">\u2013</b>
          <span class="sub" data-el="scoreContext">\u2013</span>
        </div>
        <div class="card">
          <span class="pill">Avg. guess time</span>
          <b class="v" data-el="avgGuessTime">\u2013</b>
          <span class="sub" data-el="timeContext">\u2013</span>
        </div>
        <div class="card">
          <span class="pill">Guessed first</span>
          <b class="v" data-el="firstGuess">\u2013</b>
          <span class="sub" data-el="firstContext">\u2013</span>
        </div>
      </div>
      <div class="state" data-el="state">Loading\u2026</div>
    </section>

    <section class="page" data-el="activityView" hidden>
      <div class="act-controls">
        <div class="modes" data-el="actModes" hidden></div>
        <div class="modes" data-el="actPeriods" hidden></div>
      </div>
      <div class="act-body" data-el="actBody">
        <div class="act-left">
          <div class="panel months-panel">
            <div class="panel-head"><span class="panel-title">/Games played</span><span class="panel-note" data-el="monthsNote"></span></div>
            <div class="months" data-el="months"></div>
          </div>
          <div class="panel heat-panel" data-el="heatCard">
            <div class="panel-head">
              <span class="panel-title">/Calendar <em class="panel-note">Rated duels \u00b7 your local time</em></span>
              <div class="legend" data-el="legend"></div>
            </div>
            <div class="heat-scroll" data-el="heatScroll"><div class="heat" data-el="heat" aria-label="Rated games calendar"></div></div>
            <div class="tip" data-el="actTip"></div>
          </div>
        </div>
        <div class="act-right">
          <div class="act-stats">
            <div class="card lime">
              <span class="pill">Games played</span>
              <b class="v" data-el="actGames">\u2013</b>
              <span class="sub" data-el="actGamesSub"></span>
            </div>
            <div class="card">
              <span class="pill">Active days</span>
              <b class="v" data-el="actDays">\u2013</b>
              <span class="sub" data-el="actDaysSub"></span>
            </div>
            <div class="card">
              <span class="pill">Longest streak</span>
              <b class="v" data-el="actStreak">\u2013</b>
              <span class="sub" data-el="actStreakSub"></span>
            </div>
            <div class="card">
              <span class="pill">Busiest day</span>
              <b class="v" data-el="actBest">\u2013</b>
              <span class="sub" data-el="actBestSub"></span>
            </div>
          </div>
          <div class="panel weekdays-panel">
            <div class="panel-head"><span class="panel-title">/Weekdays</span></div>
            <div class="weekdays" data-el="weekdays"></div>
          </div>
        </div>
      </div>
      <div class="state" data-el="actState" hidden></div>
    </section>

    <section class="page" data-el="historyView" hidden>
      <div class="act-controls">
        <div class="modes" data-el="histModes" hidden></div>
        <div class="modes" data-el="ranges" hidden></div>
      </div>
      <div class="act-body">
        <div class="act-left">
          <div class="panel chart-panel">
            <div class="panel-head"><span class="panel-title" data-el="histTitle">/Rating</span><span class="panel-note" data-el="histNote"></span></div>
            <div class="chart-wrap" data-el="wrap">
              <div class="chart" data-el="chart"></div>
              <div class="tip" data-el="tip"></div>
            </div>
          </div>
        </div>
        <div class="act-right">
          <div class="metric-tiles" data-el="metrics" aria-label="Metric">
            <button type="button" data-metric="rating" class="active"><span class="metric-face"><span class="mt-name">Rating</span><span class="mt-desc">Duel rating after each day</span></span></button>
            <button type="button" data-metric="precision"><span class="metric-face"><span class="mt-name">4.5k+ guesses</span><span class="mt-desc">Share of guesses worth 4,500+ points</span></span></button>
            <button type="button" data-metric="time"><span class="metric-face"><span class="mt-name">Avg. guess time</span><span class="mt-desc">Seconds you take per guess</span></span></button>
            <button type="button" data-metric="first"><span class="metric-face"><span class="mt-name">Guessed first</span><span class="mt-desc">Share of rounds you answered first</span></span></button>
            <button type="button" data-metric="score"><span class="metric-face"><span class="mt-name">Avg. guess score</span><span class="mt-desc">Points per guess</span></span></button>
          </div>
        </div>
      </div>
      <div class="state" data-el="histState" hidden></div>
    </section>

    <section class="page" data-el="countryView" hidden>
      <div class="act-controls">
        <div class="modes" data-el="countryModes" hidden></div>
        <div class="country-tools">
          <input class="country-search" data-el="countrySearch" type="search" autocomplete="off" placeholder="Search countries\u2026" aria-label="Search countries">
          <button class="btn dark" data-el="countryMethodButton" type="button" aria-haspopup="dialog" aria-controls="countryMethodDialog" aria-expanded="false">How rating works</button>
        </div>
      </div>
      <div class="act-body" data-el="countryBody">
        <div class="act-left">
          <div class="panel country-panel">
            <div class="panel-head"><span class="panel-title">/Performance by country</span><span class="panel-note" data-el="countrySortNote"></span></div>
            <div class="country-scroll" data-el="countryScroll">
              <table class="country-table" data-el="countryTable">
                <thead>
                  <tr>
                    <th><button type="button" data-country-sort="country">Country<span></span></button></th>
                    <th><button type="button" data-country-sort="dealt">Dealt<span></span></button></th>
                    <th><button type="button" data-country-sort="taken">Taken<span></span></button></th>
                    <th><button type="button" data-country-sort="net" title="Weighted damage dealt minus damage taken per round">HP ±<span></span></button></th>
                    <th><button type="button" data-country-sort="priority" title="Points above or below your usual level per 100 rounds">Priority<span></span></button></th>
                    <th><button type="button" data-country-sort="avgScore">Avg score<span></span></button></th>
                    <th><button type="button" data-country-sort="rounds">Rounds<span></span></button></th>
                  </tr>
                </thead>
                <tbody data-el="countryRows">
                  <tr><td class="country-empty-row" colspan="7">Loading country statistics\u2026</td></tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
        <div class="act-right">
          <section class="rank-card best">
            <span class="pill">Strongest countries</span>
            <div class="rank-list" data-el="countryBestList"><div class="country-rank-empty">Collecting enough data\u2026</div></div>
          </section>
          <section class="rank-card worst">
            <span class="pill">Toughest countries</span>
            <div class="rank-list" data-el="countryWorstList"><div class="country-rank-empty">Collecting enough data\u2026</div></div>
          </section>
          <div class="country-meta">
            <div><b data-el="countryCount">\u2014</b><span>countries</span></div>
            <div><b data-el="countryRounds">\u2014</b><span data-el="countryWindowNote">rounds analysed</span></div>
          </div>
        </div>
      </div>
      <div class="state" data-el="countryState" hidden></div>
    </section>

    <section class="page" data-el="rivalsView" hidden>
      <div class="act-controls">
        <div class="modes" data-el="rivalsModes" hidden></div>
        <div class="country-tools">
          <input class="country-search" data-el="rivalsSearch" type="search" autocomplete="off" placeholder="Search players\u2026" aria-label="Search players">
        </div>
      </div>
      <div class="act-body" data-el="rivalsBody">
        <div class="act-left">
          <div class="panel country-panel">
            <div class="panel-head"><span class="panel-title">/Frequent opponents</span><span class="panel-note">${RIVALS_MIN_GAMES}+ rated duels</span></div>
            <div class="country-scroll rivals-scroll" data-el="rivalsScroll">
              <table class="rivals-table" data-el="rivalsTable" aria-label="Frequent opponents">
                <thead>
                  <tr>
                    <th><button type="button" data-rivals-sort="player">Player<span></span></button></th>
                    <th><button type="button" data-rivals-sort="games" class="active">Games<span>↓</span></button></th>
                    <th><button type="button" data-rivals-sort="record" title="Wins and losses">Record<span></span></button></th>
                    <th><button type="button" data-rivals-sort="delta" title="Total rating change">ELO ±<span></span></button></th>
                  </tr>
                </thead>
                <tbody data-el="rivalsRows"><tr><td class="rivals-empty" colspan="4">Loading opponent history\u2026</td></tr></tbody>
              </table>
            </div>
          </div>
        </div>
        <div class="act-right">
          <div class="rival-card best" data-el="rivalsBest"></div>
          <div class="rival-card worst" data-el="rivalsWorst"></div>
        </div>
      </div>
      <div class="state" data-el="rivalsState" hidden></div>
    </section>

    <section class="page" data-el="teamsView" hidden>
      <div class="act-controls">
        <div class="modes" data-el="teamModes">
          <button type="button" data-team-mode="overall" class="active">Overall</button>
          <button type="button" data-team-mode="StandardDuels">Moving</button>
          <button type="button" data-team-mode="NoMoveDuels">No move</button>
          <button type="button" data-team-mode="NmpzDuels">NMPZ</button>
        </div>
      </div>
      <div class="act-body" data-el="teamsBody">
        <div class="act-left">
          <div class="team-frequent" data-el="teamFrequent"></div>
          <div class="panel country-panel">
            <div class="panel-head"><span class="panel-title">/All partners</span></div>
            <div class="country-scroll rivals-scroll" data-el="teamsScroll">
              <table class="rivals-table teams-table" aria-label="Partners">
                <thead><tr>
                  <th><button type="button" data-team-sort="player">Partner<span></span></button></th>
                  <th><button type="button" data-team-sort="maxElo">Max ELO<span></span></button></th>
                  <th><button type="button" data-team-sort="count" class="active" title="Sort by games played">Games<span>\u2193</span></button></th>
                  <th><button type="button" data-team-sort="record">Record<span></span></button></th>
                  <th><button type="button" data-team-sort="winRate">Win rate<span></span></button></th>
                </tr></thead>
                <tbody data-el="teamRows"></tbody>
              </table>
            </div>
          </div>
        </div>
        <div class="act-right">
          <div class="team-overview">
            <div class="card lime team-peak"><span class="pill pill-small">Max ELO</span><b class="v" data-el="teamMaxElo">\u2013</b><span class="sub" data-el="teamMaxEloSub"></span></div>
            <div class="card"><span class="pill pill-small">Games</span><b class="v" data-el="teamGamesCount">\u2013</b><span class="sub" data-el="teamGamesSub"></span></div>
            <div class="card"><span class="pill pill-small">Wins</span><b class="v" data-el="teamWins">\u2013</b><span class="sub" data-el="teamWinsSub"></span></div>
            <div class="card"><span class="pill pill-small">Losses</span><b class="v" data-el="teamLosses">\u2013</b><span class="sub" data-el="teamLossesSub"></span></div>
            <div class="card"><span class="pill pill-small">Win rate</span><b class="v" data-el="teamWinRate">\u2013</b><span class="sub" data-el="teamWinRateSub"></span></div>
          </div>
          <div class="panel team-chart-panel" data-el="teamChartCard">
            <div class="panel-head">
              <span class="panel-title">/ELO progression</span>
              <select class="team-select" data-el="teamPartner" aria-label="Select partner"></select>
            </div>
            <div class="team-chart-wrap" data-el="teamChartWrap"><div class="chart" data-el="teamChart"></div><div class="tip" data-el="teamTip"></div></div>
            <div class="team-legend" data-el="teamLegend"></div>
          </div>
        </div>
      </div>
      <div class="state" data-el="teamsState" hidden></div>
    </section>

  </div>
  <dialog class="location-dialog" data-el="locationView" aria-labelledby="locationTitle">
    <div class="location-content">
      <div class="jpeg-head">
        <h2 id="locationTitle">Locations</h2>
        <button class="jpeg-close" type="button" data-el="locationClose" aria-label="Close Locations">✕</button>
      </div>
      <div data-el="locationLoader">Loading history…</div>
      <div data-el="locationResults" hidden>
        <div class="location-controls">
          <div class="modes" data-el="locationModes" hidden></div>
          <div data-el="locationFilters"></div>
        </div>
        <div data-el="locationExport"></div>
        <div data-el="locationTable"></div>
      </div>
    </div>
  </dialog>
  <dialog class="jpeg-dialog" data-el="jpegDialog" aria-labelledby="jpegTitle">
    <div class="jpeg-content">
      <div class="jpeg-head">
        <h2 id="jpegTitle">Download JPEG</h2>
        <button class="jpeg-close" type="button" data-el="jpegClose" aria-label="Close preview">✕</button>
      </div>
      <div class="jpeg-preview"><canvas data-el="preview" role="img"></canvas></div>
      <div class="jpeg-footer">
        <div class="jpeg-formats" role="radiogroup" aria-label="Orientation">
          <label><input type="radio" name="orientation" checked><span>Horizontal · 16:9</span></label>
          <label><input type="radio" name="orientation" data-el="vertical"><span>Vertical · 9:16</span></label>
        </div>
        <button type="button" class="save-jpeg" data-el="saveJpeg">Download JPEG</button>
      </div>
      <p role="alert" class="jpeg-error" data-el="jpegError"></p>
    </div>
  </dialog>
  <div class="country-method-overlay" data-el="countryMethodOverlay" hidden>
    <div class="country-method-frame">
      <section class="country-method-dialog" id="countryMethodDialog" data-el="countryMethodDialog" role="dialog" aria-modal="true" aria-labelledby="countryMethodTitle">
        <div class="country-method-dialog-head">
          <div><span class="pill pill-large">Solo ranked duels</span><h3 id="countryMethodTitle">How country rankings work</h3></div>
          <button class="country-method-close" data-el="countryMethodClose" type="button" aria-label="Close methodology"><span>CLOSE</span></button>
        </div>
        <p class="country-method-lead">Priority shows which countries cost you the most points. It combines how far you are from your usual level there with how often the country appears.</p>
        <div class="country-method-grid">
          <article class="country-method-step"><b>1. Score difference</b><p>In each round, your points minus the opponent’s, before multipliers. Your usual level is the average across all rounds in the window.</p></article>
          <article class="country-method-step"><b>2. Country gap</b><p>Add up how far each round in a country is from your usual level, then divide by its rounds + 15. The extra 15 keep a few rounds from dominating.</p></article>
          <article class="country-method-step"><b>3. Priority</b><p>Multiply the gap by the country’s share of all rounds, then by 100. The result is points per 100 rounds.</p></article>
          <article class="country-method-step"><b>Reading it</b><p>Negative means the country pulls you below your usual level: the lower, the more worth training. Positive means you gain extra there.</p></article>
        </div>
        <div class="country-method-formula">Priority = sum of (difference − usual) / (n + 15) × (n / N) × 100, where n is rounds in the country and N is all rounds in the window.</div>
        <p class="country-method-note">All columns use the same window: your latest 5,000 rounds in the selected mode. Rounds older than a year are left out if at least 2,000 newer ones remain. Priority needs at least 10 in a country, and skips duels where the opponent never guessed. Lists mark countries with fewer than 30 rounds as low data. It measures points, not HP.</p>
      </section>
    </div>
  </div>
</div>
`;

/* ------------------------------------------------------------------ *
 *  Modal: behaviour
 * ------------------------------------------------------------------ */

let activeModal = null;

const closeModal = () => activeModal?.close();
// Only close the modal when the user has actually navigated to another page
const closeModalIfNavigated = () => {
    if (activeModal && activeModal.path !== location.pathname) activeModal.close();
};

const openModal = () => {
    closeModal();

    const host = document.createElement('div');
    host.id = MODAL_HOST_ID;
    const root = host.attachShadow({ mode: 'open' });

    // Constructable stylesheets are not affected by the page's CSP; fall back to <style> otherwise.
    try {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(MODAL_CSS);
        root.adoptedStyleSheets = [sheet];
    } catch {
        const style = document.createElement('style');
        style.textContent = MODAL_CSS;
        root.append(style);
    }
    const template = document.createElement('template');
    template.innerHTML = MODAL_HTML;
    root.append(template.content);
    document.body.append(host);

    const el = {};
    root.querySelectorAll('[data-el]').forEach(node => { el[node.dataset.el] = node; });
    const overlay = root.querySelector('.overlay');

    const view = {
        chart: null,
        series: null,
        data: {},          // mode -> { points, meta }
        mode: 'overall',
        metric: 'rating',
        range: 'All',
        empty: false,
        tab: 'progress',
        actPeriod: String(new Date().getFullYear()), // selected calendar year
        actDays: new Map(),    // day key -> day, for the calendar tooltip
        records: [],
        countrySort: 'priority',
        countrySortAscending: false,
        countryFilter: '',
        countryCache: new Map(),
        rivalsSort: 'games',
        rivalsSortAscending: false,
        rivalsFilter: '',
        teamGames: [],       // team duels, oldest first
        teamPlayers: {},     // partner id -> { nick, avatarUrl, borderUrl, countryCode }
        teamMode: 'overall',
        teamPartner: null,
        teamSort: 'count',
        teamSortAscending: false,
        teamChart: null,
        teamSeries: [],
    };

    /* ---- helpers ---- */

    const setChartState = (html) => {
        el.histState.hidden = html == null;
        if (html != null) el.histState.innerHTML = html;
    };

    const setState = (html) => {
        el.state.hidden = html == null;
        if (html != null) el.state.innerHTML = html;
    };

    const metricData = (d, metric) => {
        if (metric == 'rating') return d.points;

        const points = [];
        for (const point of d.points) {
            const meta = d.meta.get(point.time);
            const value = metric == 'precision'
                ? meta.precisionCount ? meta.precisionHits / meta.precisionCount * 100 : null
                : metric == 'first'
                    ? meta.firstGuessRounds ? meta.firstGuessCount / meta.firstGuessRounds * 100 : null
                    : metric == 'score'
                        ? meta.scoreCount ? meta.scoreTotal / meta.scoreCount : null
                        : meta.guessTimeCount ? meta.guessTimeTotal / meta.guessTimeCount : null;
            if (value != null) points.push({ time: point.time, value });
        }

        return points;
    };

    const movingAverageData = (points, days) => {
        const result = [];
        for (let i = 0; i < points.length; i++) {
            const cutoff = parseDayKey(points[i].time);
            cutoff.setDate(cutoff.getDate() - days + 1);
            const start = dayKey(cutoff);
            let sum = 0, count = 0;
            for (let j = i; j >= 0; j--) {
                if (points[j].time < start) break;
                sum += points[j].value;
                count++;
            }
            result.push({ time: points[i].time, value: sum / count });
        }
        return result;
    };

    const formWindow = games => {
        const cutoff = formCutoff();
        const t = { rounds: 0, scoreTotal: 0, scoreCount: 0, precisionHits: 0, guessTimeTotal: 0,
            guessTimeCount: 0, firstGuessCount: 0, firstGuessRounds: 0 };
        let extended = false;
        for (const game of recentFormGames(games, cutoff)) {
            if (!Array.isArray(game.formRounds)) return { ...t, pending: true };
            for (let i = game.formRounds.length - 1; i >= 0; i--) {
                if (game.time < cutoff && t.rounds >= FORM_ROUNDS) break;
                const round = game.formRounds[i];
                t.rounds++;
                if (game.time < cutoff) extended = true;
                if (round.score != null) {
                    t.scoreTotal += round.score;
                    t.scoreCount++;
                    if (round.score >= 4500) t.precisionHits++;
                }
                if (round.seconds != null) {
                    t.guessTimeTotal += round.seconds;
                    t.guessTimeCount++;
                }
                if (round.first != null) {
                    t.firstGuessRounds++;
                    if (round.first) t.firstGuessCount++;
                }
            }
        }
        const count = plural(t.rounds, 'round', 'rounds');
        t.label = !t.rounds ? 'No round data' : t.rounds < FORM_ROUNDS ? `All ${count}`
            : extended ? `Last ${count}` : `Last ${FORM_DAYS} days · ${count}`;
        if (t.rounds && t.rounds < 30) t.label += ' · small sample';
        return t;
    };

    // Only the opening view gets the full entrance. Filters and sync updates stay immediate.
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const canAnimate = () => !reducedMotion.matches && typeof el.progressView.animate == 'function';
    const easeOut = 'cubic-bezier(.2,.8,.25,1)';
    let introPlayed = false;
    let avatarShown = false;
    let downloadMode = false;
    let fallbackTimer;
    const showStaticAvatar = () => {
        if (el.avatar.classList.contains('live') || !el.avatarImg.naturalWidth) return;
        el.avatarImg.hidden = false;
        revealAvatar();
    };
    const visitedTabs = new Set(['progress']);

    const revealAvatar = () => {
        if (avatarShown) return;
        avatarShown = true;
        if (downloadMode || view.tab != 'progress' || !canAnimate()) return;
        el.avatar.animate([
            { opacity: 0, transform: 'translateY(3cqw)', easing: easeOut },
            { opacity: 1, transform: 'translateY(-.35cqw)', offset: .72, easing: easeOut },
            { opacity: 1, transform: 'none' },
        ], { duration: 620 });
    };

    const rollRating = () => {
        const label = el.value.textContent;
        const reel = document.createElement('span');
        reel.className = 'rating-reel';
        reel.setAttribute('aria-label', label);
        el.value.replaceChildren(reel);

        const animations = [];
        for (const char of label) {
            if (!/[0-9]/.test(char)) {
                reel.append(char);
                continue;
            }
            const digit = document.createElement('span');
            digit.className = 'rating-digit';
            digit.dataset.start = '0';
            digit.dataset.middle = String((Number(char) + 7) % 10);
            digit.textContent = char;
            reel.append(digit);
            animations.push(digit.animate([
                { transform: 'translateY(250%)', easing: 'cubic-bezier(.35,0,.18,1)' },
                { transform: 'translateY(-3%)', offset: .8, easing: easeOut },
                { transform: 'none' },
            ], { duration: 470, delay: animations.length * 52, fill: 'backwards' }));
        }
        Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
            if (reel.isConnected) el.value.textContent = label;
        });
    };

    const playIntro = () => {
        if (introPlayed) return;
        introPlayed = true;
        if (view.tab != 'progress' || !canAnimate()) return;
        rollRating();
        const rise = [
            { opacity: 0, transform: 'translateY(1.3cqw)' },
            { opacity: 1, transform: 'none' },
        ];
        el.delta.animate(rise, { duration: 260, delay: 325, easing: easeOut, fill: 'backwards' });
        el.ratingContext.animate(rise, { duration: 260, delay: 360, easing: easeOut, fill: 'backwards' });
    };

    const updateCurrentPerformance = () => {
        const d = view.data[view.mode];
        const none = '\u2013';
        if (! d || ! d.points.length) {
            for (const name of ['value', 'precision', 'avgGuessTime', 'firstGuess', 'avgGuessScore']) el[name].textContent = none;
            el.delta.textContent = '';
            el.ratingContext.textContent = '';
            el.ratingLabel.textContent = `Rating · ${modeToLabel(view.mode)} · Best —`;
            el.formNote.textContent = '';
            for (const name of ['precisionContext', 'timeContext', 'firstContext', 'scoreContext']) el[name].textContent = 'No data';
            return;
        }

        const value = fmt(d.points[d.points.length - 1].value);
        if (el.value.textContent != value) el.value.textContent = value;
        el.delta.className = `delta ${deltaClass(d.monthlyChange)}`;
        el.delta.textContent = signed(d.monthlyChange);
        const small = document.createElement('small');
        small.textContent = `${FORM_DAYS} days`;
        el.delta.append(' ', small);
        el.delta.title = `Rating change over the last ${FORM_DAYS} days`;
        el.ratingContext.textContent = `Best rating ${fmt(d.peak)}`;
        el.ratingLabel.textContent = `Rating · ${modeToLabel(view.mode)} · Best ${fmt(d.peak)}`;

        const t = d.form;
        if (t.pending) {
            el.formNote.textContent = 'Preparing round history';
            for (const name of ['precision', 'avgGuessTime', 'firstGuess', 'avgGuessScore']) el[name].textContent = none;
            for (const name of ['precisionContext', 'timeContext', 'firstContext', 'scoreContext']) el[name].textContent = '';
            return;
        }
        el.formNote.textContent = t.label;
        el.precision.textContent = t.scoreCount ? percent(t.precisionHits / t.scoreCount * 100) : none;
        el.precisionContext.textContent = t.scoreCount
            ? `${t.precisionHits.toLocaleString()} / ${t.scoreCount.toLocaleString()} guesses`
            : 'No guess data';
        el.avgGuessTime.textContent = t.guessTimeCount ? seconds(t.guessTimeTotal / t.guessTimeCount) : none;
        el.timeContext.textContent = t.guessTimeCount ? `${t.guessTimeCount.toLocaleString()} guesses` : 'No timing data';
        el.firstGuess.textContent = t.firstGuessRounds ? percent(t.firstGuessCount / t.firstGuessRounds * 100) : none;
        el.firstContext.textContent = t.firstGuessRounds
            ? `${t.firstGuessCount.toLocaleString()} / ${t.firstGuessRounds.toLocaleString()} rounds`
            : 'No guess data';
        el.avgGuessScore.textContent = t.scoreCount ? Math.round(t.scoreTotal / t.scoreCount).toLocaleString() : none;
        el.scoreContext.textContent = t.scoreCount ? `${t.scoreCount.toLocaleString()} guesses` : 'No score data';
    };

    const markActiveRange = () => {
        el.ranges.querySelectorAll('button').forEach(b => {
            b.classList.toggle('active', b.dataset.range == view.range);
        });
    };

    const applyRange = (label) => {
        const d = view.data[view.mode];
        if (! d || ! view.chart) return;
        view.range = label;
        const spec = RANGES.find(r => r.label == label);
        const timeScale = view.chart.timeScale();
        if (! spec || ! spec.days) {
            timeScale.fitContent();
        } else {
            const to = d.points[d.points.length - 1].time;
            const fromDate = parseDayKey(to);
            fromDate.setDate(fromDate.getDate() - spec.days + 1);
            timeScale.setVisibleRange({ from: dayKey(fromDate), to });
        }
        markActiveRange();
    };

    const clearActiveRange = () => {
        view.range = null;
        markActiveRange();
    };

    // Keep hovered and focused buttons mounted across background refreshes.
    const renderSelector = (container, key, values, active, labelFor = value => value) => {
        container.hidden = values.length < 2;
        const buttons = container.children;
        if (buttons.length != values.length || values.some((value, i) => buttons[i].dataset[key] != value)) {
            container.replaceChildren(...values.map(value => {
                const button = document.createElement('button');
                button.type = 'button';
                button.dataset[key] = value;
                button.textContent = labelFor(value);
                return button;
            }));
        }
        for (const button of buttons) button.classList.toggle('active', button.dataset[key] == active);
    };

    const renderModes = () => {
        const available = MODES.filter(mode => view.data[mode]);
        for (const node of [el.modes, el.actModes, el.histModes, el.countryModes, el.rivalsModes]) {
            renderSelector(node, 'mode', available, view.mode, modeToLabel);
        }
    };

    const renderRanges = () => {
        const n = view.data[view.mode].points.length;
        const labels = RANGES.filter(r => !r.days || r.days < n - 1).map(r => r.label);
        if (view.range && !labels.includes(view.range)) view.range = 'All';
        renderSelector(el.ranges, 'range', labels, view.range);
    };

    const setMode = (mode) => {
        view.mode = mode;
        renderModes();
        el.ratingLabel.textContent = `Rating · ${modeToLabel(mode)} · Best —`;
        updateCurrentPerformance();
        renderActivity();
        setMetric(view.metric);
        renderCountries();
        renderRivals();
    };

    const setMetric = (metric) => {
        const d = view.data[view.mode];
        if (! d || ! view.chart) return;
        view.metric = metric;
        const points = metricData(d, metric);
        if (metric != 'rating' && ! points.length) {
            setChartState(sync.running
                ? 'Calculating from your older games\u2026<br>This can take a few minutes.'
                : 'No data for this chart yet.');
        } else {
            setChartState(null);
            if (! view.empty) setState(null);
        }
        const hasMovingAverage = metric != 'rating';
        el.histTitle.textContent = `/${METRIC_LABELS[metric]}`;
        el.histNote.textContent = hasMovingAverage ? '30-day rolling average' : 'Rating after each day';
        el.metrics.querySelectorAll('button').forEach(b =>
            b.classList.toggle('active', b.dataset.metric == metric));

        const precision = metric == 'rating' || metric == 'score' ? 0 : 1;
        view.series.applyOptions({
            visible: true,
            priceFormat: { type: 'price', precision, minMove: precision ? 0.1 : 1 },
            lineColor: CHART_ACCENT,
            topColor: 'rgba(220, 255, 112, 0.24)',
            bottomColor: 'rgba(220, 255, 112, 0)',
            crosshairMarkerBackgroundColor: CHART_ACCENT,
        });
        view.series.setData(hasMovingAverage ? movingAverageData(points, 30) : points);
        view.chart.applyOptions({
            localization: {
                priceFormatter: value => metric == 'time'
                    ? seconds(value)
                    : metric == 'score' ? fmt(value)
                    : metric != 'rating' ? percent(value) : Math.round(value).toLocaleString(),
            },
        });
        renderRanges();
        requestAnimationFrame(() => applyRange(view.range || 'All'));
    };

    /* ---- chart ---- */

    const createChart = () => {
        const LW = LightweightCharts;
        const muted = 'rgba(204, 184, 250, 0.8)';

        view.chart = LW.createChart(el.chart, {
            autoSize: true,
            layout: {
                background: { type: 'solid', color: 'transparent' },
                textColor: muted,
                attributionLogo: false,   // the footer link below satisfies the attribution requirement
                fontFamily: FONT,
                fontSize: 13,
            },
            grid: {
                vertLines: { visible: false },
                horzLines: { color: 'rgba(255, 255, 255, 0.07)' },
            },
            rightPriceScale: {
                borderVisible: false,
                scaleMargins: { top: 0.14, bottom: 0.08 },
            },
            timeScale: {
                borderVisible: false,
                timeVisible: false,
                fixLeftEdge: true,
                fixRightEdge: true,
                minBarSpacing: 0.05,
            },
            crosshair: {
                mode: LW.CrosshairMode.Magnet,
                vertLine: { color: 'rgba(204, 184, 250, 0.5)', width: 1, style: LW.LineStyle.Dashed, labelVisible: false },
                horzLine: { visible: false, labelVisible: false },
            },
            localization: { priceFormatter: v => Math.round(v).toLocaleString() },
        });

        view.series = view.chart.addAreaSeries({
            lineColor: CHART_ACCENT,
            lineWidth: 3,
            topColor: 'rgba(220, 255, 112, 0.24)',
            bottomColor: 'rgba(220, 255, 112, 0)',
            priceLineVisible: false,
            lastValueVisible: false,
            crosshairMarkerRadius: 5,
            crosshairMarkerBackgroundColor: CHART_ACCENT,
            crosshairMarkerBorderColor: '#211437',
            crosshairMarkerBorderWidth: 2,
            priceFormat: { type: 'price', precision: 0, minMove: 1 },
        });

        view.chart.subscribeCrosshairMove(param => {
            const tip = el.tip;
            const key = param.point && param.time ? normalizeTime(param.time) : null;
            const d = view.data[view.mode];
            const meta = key && d ? d.meta.get(key) : null;
            const point = meta ? param.seriesData.get(view.series) : null;
            if (! point) {
                tip.classList.remove('on');
                return;
            }

            const dateText = parseDayKey(key).toLocaleDateString(undefined,
                { day: 'numeric', month: 'short', year: 'numeric' });
            const valueText = view.metric == 'time'
                ? seconds(point.value)
                : view.metric == 'score' || view.metric == 'rating' ? fmt(point.value) : percent(point.value);
            const detail = meta.games
                ? `${meta.games} ${meta.games == 1 ? 'game' : 'games'}`
                : 'No games';
            const averageLabel = view.metric == 'rating' ? '' : '30-days rolling avg · ';
            tip.innerHTML = `<div class="d">${dateText}</div><div class="v">${valueText}</div><div class="c">${averageLabel}${detail}</div>`;

            const wrapW = el.wrap.clientWidth, wrapH = el.wrap.clientHeight;
            const w = tip.offsetWidth, h = tip.offsetHeight;
            const x = param.point.x;
            const y = view.series.priceToCoordinate(point.value) ?? param.point.y;
            const left = x + 18 + w > wrapW ? x - w - 18 : x + 18;
            const top = Math.min(Math.max(8, y - h / 2), wrapH - h - 8);
            tip.style.left = `${Math.max(0, left)}px`;
            tip.style.top = `${top}px`;
            tip.classList.add('on');
        });

        el.chart.addEventListener('wheel', clearActiveRange, { passive: true });
        el.chart.addEventListener('pointermove', e => { if (e.buttons) clearActiveRange(); });
        el.chart.addEventListener('dblclick', () => applyRange(view.range || 'All'));
        el.chart.addEventListener('pointerleave', () => el.tip.classList.remove('on'));
    };

    /* ---- activity: calendar heatmap ---- */

    const setStat = (node, value, unit) => {
        node.textContent = value;
        if (unit) {
            const small = document.createElement('small');
            small.textContent = unit;
            node.append(small);
        }
    };

    const renderActivity = () => {
        if (view.tab != 'activity') return;
        const d = view.data[view.mode];
        const hasData = !! d && ! view.empty;
        el.actBody.hidden = ! hasData;
        el.actState.hidden = hasData;
        el.actTip.classList.remove('on');
        if (! hasData) {
            el.actState.innerHTML = emptyStateHtml();
            return;
        }

        // Period selector: calendar years only.
        const firstYear = Number(view.data.overall.points[0].time.slice(0, 4));
        const thisYear = new Date().getFullYear();
        const periods = [];
        for (let y = thisYear; y >= Math.max(firstYear, thisYear - 5); y--) periods.push(String(y));
        if (!periods.includes(view.actPeriod)) view.actPeriod = periods[0] || String(thisYear);
        renderSelector(el.actPeriods, 'period', periods, view.actPeriod);
        // every day of the period, placed into week columns
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const todayKey = dayKey(today);
        const year = Number(view.actPeriod);
        const start = new Date(year, 0, 1);
        const end = year == thisYear ? today : new Date(year, 11, 31);
        const cursor = new Date(start);
        cursor.setDate(cursor.getDate() - (start.getDay() - WEEK_START + 7) % 7);   // back to the start of the week

        const days = [];
        view.actDays = new Map();
        for (let index = 0; cursor <= end; index++, cursor.setDate(cursor.getDate() + 1)) {
            if (cursor < start) continue;
            const key = dayKey(cursor);
            const m = d.meta.get(key) || {};
            const day = {
                key,
                date: new Date(cursor),
                row: index % 7,
                col: Math.floor(index / 7),
                games: m.games || 0,
                change: m.change || 0,
                wins: m.winCount || 0,
                winGames: m.winGames || 0,
            };
            days.push(day);
            view.actDays.set(key, day);
        }
        // A leap year can span 54 week columns.
        const weeks = 54;

        // colours
        const levelOf = makeLevelFn(days.map(day => Math.abs(day.change)).filter(v => v > 0));
        const cellAttrs = (day) => {
            if (! day.games && !day.change) return '';
            if (! day.change) return ' data-t="f"';
            return ` data-t="${day.change > 0 ? 'u' : 'd'}" data-l="${levelOf(Math.abs(day.change))}"`;
        };

        // calendar markup: weekday labels, month labels, cells
        const parts = [];
        for (let r = 0; r < 7; r += 2) {
            parts.push(`<span class="wd" style="grid-area: ${r + 2} / 1">${weekdayName((WEEK_START + r) % 7)}</span>`);
        }
        const firstOfColumn = [];
        for (const day of days) if (! firstOfColumn[day.col]) firstOfColumn[day.col] = day;
        const labels = [];
        let lastMonth = -1;
        firstOfColumn.forEach((day, col) => {
            const month = day.date.getMonth();
            if (month == lastMonth) return;
            lastMonth = month;
            const name = day.date.toLocaleDateString(undefined, { month: 'short' });
            labels.push({ col, text: month == 0 ? `${name} ${day.date.getFullYear()}` : name });   // year marks the year boundary
        });
        labels.forEach((label, i) => {
            const next = labels[i + 1];
            if (i == 0 && next && next.col - label.col < 3) return;       // a sliver of a month: no room for its name
            if (label.col > weeks - 3) return;                            // no room left at the right edge
            parts.push(`<span class="mo" style="grid-area: 1 / ${label.col + 2}">${label.text}</span>`);
        });
        for (const day of days) {
            parts.push(`<div class="cell${day.key == todayKey ? ' today' : ''}" data-day="${day.key}"${cellAttrs(day)}` +
                       ` style="grid-area: ${day.row + 2} / ${day.col + 2}"></div>`);
        }
        el.heat.innerHTML = parts.join('');
        el.heatScroll.scrollLeft = year == thisYear ? el.heatScroll.scrollWidth : 0;

        const swatch = (t, l) => `<i class="cell"${t ? ` data-t="${t}" data-l="${l}"` : ''}></i>`;
        el.legend.innerHTML = `<span>Loss</span>${[4, 3, 2, 1].map(l => swatch('d', l)).join('')}${[1, 2, 3, 4].map(l => swatch('u', l)).join('')}<span>Gain</span>`;

        // summary cards
        let totalGames = 0, activeDays = 0, best = null, run = 0, runStart = null, longest = { len: 0 };
        for (const day of days) {
            totalGames += day.games;
            if (day.games) {
                activeDays++;
                if (! best || day.games > best.games) best = day;
                if (! run) runStart = day;
                run++;
                if (run > longest.len) longest = { len: run, from: runStart, to: day };
            } else {
                run = 0;
            }
        }
        // The streak is still alive if today has no games yet, as long as yesterday had some.
        let current = 0;
        const probe = new Date(today);
        if (! (d.meta.get(dayKey(probe)) || {}).games) probe.setDate(probe.getDate() - 1);
        while ((d.meta.get(dayKey(probe)) || {}).games) {
            current++;
            probe.setDate(probe.getDate() - 1);
        }

        el.actGames.textContent = totalGames.toLocaleString();
        el.actGamesSub.textContent = activeDays
            ? `${(totalGames / activeDays).toLocaleString(undefined, { maximumFractionDigits: 1 })} per active day`
            : 'No games in this period';
        el.actDays.textContent = activeDays.toLocaleString();
        el.actDaysSub.textContent = `${percent(activeDays / days.length * 100)} of ${days.length.toLocaleString()} days`;
        setStat(el.actStreak, longest.len ? longest.len.toLocaleString() : '\u2013', longest.len ? (longest.len == 1 ? 'day' : 'days') : '');
        el.actStreakSub.textContent = `Current: ${plural(current, 'day', 'days')}`;
        setStat(el.actBest, best ? best.games.toLocaleString() : '\u2013', best ? (best.games == 1 ? 'game' : 'games') : '');
        el.actBestSub.textContent = best
            ? best.date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
            : 'No games in this period';

        // games by month of the selected year
        const months = Array.from({ length: 12 }, () => ({ games: 0, wins: 0, winGames: 0 }));
        for (const day of days) {
            const m = months[day.date.getMonth()];
            m.games += day.games;
            m.wins += day.wins;
            m.winGames += day.winGames;
        }
        const nowMonth = today.getMonth();
        const maxMonth = Math.max(...months.map(m => m.games));
        const bestMonth = maxMonth > 0 ? months.findIndex(m => m.games == maxMonth) : -1;
        el.monthsNote.textContent = totalGames ? '' : `No games in ${year} · ${modeToLabel(view.mode)}`;
        el.months.innerHTML = months.map((m, i) => {
            const height = m.games ? Math.max(4, m.games / maxMonth * 100) : 0;
            const isFuture = year > thisYear || (year == thisYear && i > nowMonth);
            const longName = new Date(year, i, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
            const title = isFuture ? longName : [longName, plural(m.games, 'game', 'games'),
                m.winGames ? `${m.wins} / ${m.winGames} wins` : ''].filter(Boolean).join(' \u00b7 ');
            const cls = [i == bestMonth ? 'best' : '', isFuture ? 'future' : '', year == thisYear && i == nowMonth ? 'current' : ''].filter(Boolean).join(' ');
            return `<div class="wd-col ${cls}" title="${title}">` +
                `<div class="wd-track"><div class="wd-bar" style="height: ${height}%"><span class="wd-count">${m.games ? m.games.toLocaleString() : '\u2013'}</span></div></div>` +
                `<span class="wd-name">${new Date(year, i, 1).toLocaleDateString(undefined, { month: 'short' })}</span>` +
                `</div>`;
        }).join('');

        // weekday distribution
        const weekdays = Array.from({ length: 7 }, () => ({ games: 0 }));
        for (const day of days) {
            weekdays[day.row].games += day.games;
        }
        const maxGames = Math.max(...weekdays.map(w => w.games));
        const bestRow = maxGames > 0 ? weekdays.findIndex(w => w.games == maxGames) : -1;
        el.weekdays.innerHTML = weekdays.map((w, r) => {
            const height = w.games ? Math.max(4, w.games / maxGames * 100) : 0;
            return `<div class="wd-col${r == bestRow ? ' best' : ''}">` +
                `<div class="wd-track"><div class="wd-bar" style="height: ${height}%"><span class="wd-count">${w.games ? w.games.toLocaleString() : '\u2013'}</span></div></div>` +
                `<span class="wd-name">${weekdayName((WEEK_START + r) % 7)}</span>` +
                `</div>`;
        }).join('');
    };

    const showActTip = (cell) => {
        const day = view.actDays.get(cell.dataset.day);
        if (! day) return;
        const tip = el.actTip;
        const gamesText = day.games ? plural(day.games, 'game', 'games') : 'No games';
        const changeHtml = `<span class="${deltaClass(day.change)}">${signed(day.change)}</span>`;
        const winsText = day.winGames ? `${day.wins} / ${day.winGames} wins` : '';

        let main, sub;
        if (! day.games && !day.change) {
            main = gamesText;
            sub = '';
        } else {
            main = changeHtml;
            sub = [gamesText, winsText].filter(Boolean).join(' \u00b7 ');
        }
        const dateText = day.date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
        tip.innerHTML = `<div class="d">${dateText}</div><div class="v">${main}</div>${sub ? `<div class="c">${sub}</div>` : ''}`;

        const card = el.heatCard.getBoundingClientRect();
        const box = cell.getBoundingClientRect();
        tip.style.left = '0px';
        const w = tip.offsetWidth, h = tip.offsetHeight;
        const left = Math.min(Math.max(8, box.left - card.left + box.width / 2 - w / 2), card.width - w - 8);
        let top = box.top - card.top - h - 10;
        if (top < 8) top = box.bottom - card.top + 10;       // not enough room above: show below
        tip.style.left = `${left}px`;
        tip.style.top = `${top}px`;
        tip.classList.add('on');
    };

    const TAB_TITLES = { progress: 'Progress', history: 'History', activity: 'Activity', countries: 'Countries', rivals: 'Rivals', teams: 'Teams' };
    const updateRail = () => {
        el.rail.textContent = `/${view.nick || 'stats'} \u00b7 ${TAB_TITLES[view.tab] || ''}`;
    };

    // Keep controls stationary. Slide the main content in from the direction of
    // travel and stagger the supporting cards only on the first visit.
    const animateSection = (tab, direction) => {
        const firstVisit = !visitedTabs.has(tab);
        visitedTabs.add(tab);
        if (!canAnimate()) return;

        const page = root.querySelector('.page:not([hidden])');
        const duration = firstVisit ? 360 : 260;
        const offset = direction * (firstVisit ? 3.2 : 2);
        const enter = (node, x, y, delay) => {
            node.animate([
                { opacity: 0, translate: `${x}cqw ${y}cqw` },
                { opacity: 1, translate: '0 0' },
            ], { duration, delay, easing: 'cubic-bezier(.22,.65,.25,1)', fill: 'backwards' });
        };

        // These containers survive data refreshes, sorting and mode changes.
        const main = page.querySelectorAll('.act-left > *, .act-right > .panel, .who, .rating, .avatar, .form-note');
        main.forEach((node, i) => enter(node, offset, 0, firstVisit ? i * 40 : 0));

        const cards = page.querySelectorAll('.card, .metric-face, .rank-card, .country-meta, .rival-card');
        cards.forEach((node, i) => {
            if (firstVisit) enter(node, 0, 2.6, 55 + i * 42);
            else enter(node, offset, 0, 25);
        });
        const state = page.querySelector('.state:not([hidden])');
        if (state) enter(state, 0, 1, 0);
    };

    const setTab = (tab) => {
        if (!ENABLED_TABS.includes(tab) || tab == view.tab) return;
        const direction = ENABLED_TABS.indexOf(tab) > ENABLED_TABS.indexOf(view.tab) ? 1 : -1;
        introPlayed = true;
        // A fast tab change can interrupt either the intro or a previous entrance.
        const outgoing = root.querySelector('.page:not([hidden])');
        for (const animation of outgoing.getAnimations?.({ subtree: true }) || []) {
            if (!('transitionProperty' in animation)) animation.cancel();
        }
        view.tab = tab;
        overlay.dataset.tab = tab;
        updateRail();
        el.views.querySelectorAll('button').forEach(b => b.classList.toggle('active', b.dataset.view == tab));
        el.progressView.hidden = tab != 'progress';
        el.activityView.hidden = tab != 'activity';
        el.historyView.hidden = tab != 'history';
        if (tab == 'history' && view.empty) setChartState(emptyStateHtml());
        el.countryView.hidden = tab != 'countries';
        el.rivalsView.hidden = tab != 'rivals';
        el.teamsView.hidden = tab != 'teams';
        if (tab == 'activity') renderActivity();
        else if (tab == 'countries') renderCountries();
        else if (tab == 'rivals') renderRivals();
        else if (tab == 'teams') renderTeams();
        else if (view.chart && view.range) requestAnimationFrame(() => applyRange(view.range));   // the chart was hidden and lost its size
        animateSection(tab, direction);
    };

    /* ---- loading and update status ---- */

    const escapeHtml = (text) => String(text).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

    const countryNameFor = code => {
        try {
            return new Intl.DisplayNames(['en'], { type: 'region' }).of(code) || code;
        } catch {
            return code;
        }
    };

    const flagForCountry = code => {
        const normalized = String(code || '').toUpperCase();
        if (!/^[A-Z]{2}$/.test(normalized)) return '';
        const fallback = String.fromCodePoint(...[...normalized].map(char => 127397 + char.charCodeAt(0)));
        return `<img class="country-flag" src="https://www.geoguessr.com/static/flags/${normalized}.svg" alt="" aria-hidden="true" loading="lazy" decoding="async" data-fallback="${fallback}" onerror="this.onerror=null;this.replaceWith(document.createTextNode(this.dataset.fallback || ''))">`;
    };

    const countryLabels = {
        dealt: 'damage dealt', taken: 'damage taken', net: 'net HP', priority: 'training priority',
        country: 'country name', rounds: 'rounds played', avgScore: 'average score',
    };
    const metricText = (stat, key) => stat[key] == null ? '—' :
        ['net', 'priority'].includes(key) ? signed(Math.round(stat[key])) : fmt(stat[key]);

    const buildCountryStats = () => {
        const key = view.mode;
        if (view.countryCache.has(key)) return view.countryCache.get(key);
        const { countries, since, trimmed } = countryWindows(view.records, view.mode);
        const priorities = trainingPriority(countries);
        const stats = countries.map(country => ({
            ...measureCountry(country), ...priorities.get(country.code),
            name: countryNameFor(country.code), flag: flagForCountry(country.code),
        }));
        Object.assign(stats, { since, trimmed });
        view.countryCache.set(key, stats);
        return stats;
    };

    const renderCountries = () => {
        if (view.tab !== 'countries') return;
        const stats = buildCountryStats();
        const metric = 'priority';
        const key = view.countrySort;
        const up = view.countrySortAscending;
        const count = field => stats.reduce((total, stat) => total + stat[field], 0);
        const total = count('rounds');
        el.countryBody.hidden = !total;
        el.countryState.hidden = !!total;
        el.countryState.textContent = sync.running ? 'Preparing your country statistics…' :
            sync.error || 'No rated solo rounds for this mode yet.';
        el.countryCount.textContent = stats.length.toLocaleString();
        el.countryRounds.textContent = total.toLocaleString();
        el.countryWindowNote.textContent = stats.since == null ? 'rounds analysed' :
            (stats.trimmed ? 'latest rounds' : 'all rounds') + ' since ' +
            new Date(stats.since).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
        el.countrySortNote.textContent = 'Sorted by ' + countryLabels[key] + (up ? ' ↑' : ' ↓');
        for (const button of el.countryTable.querySelectorAll('button[data-country-sort]')) {
            const active = button.dataset.countrySort === key;
            button.classList.toggle('active', active);
            button.querySelector('span').textContent = active ? (up ? '↑' : '↓') : '';
        }

        const ranked = stats.filter(s => s.priority != null)
            .sort((a, b) => b.priority - a.priority || b.priorityRounds - a.priorityRounds);
        const best = ranked.filter(s => s.priority > 0).slice(0, 5);
        const worst = ranked.filter(s => s.priority < 0).reverse().slice(0, 5);
        const rankMarkup = (stat, i) => `<div class="country-rank-row">
            <span class="country-rank-number">${i + 1}</span>
            <span class="country-rank-country">${stat.flag}<span>${escapeHtml(stat.name)}${stat.priorityRounds < 30 ? ' <small title="Fewer than 30 rounds">low data</small>' : ''}</span></span>
            <span class="country-rank-value">${metricText(stat, metric)}</span>
        </div>`;
        const rankList = (items, empty) => items.map(rankMarkup).join('') ||
            '<div class="country-rank-empty">' + empty + '</div>';
        el.countryBestList.innerHTML = rankList(best, 'No countries above your usual level yet. At least 10 rounds required.');
        el.countryWorstList.innerHTML = rankList(worst, 'No countries below your usual level yet. At least 10 rounds required.');
        const search = view.countryFilter.trim().toLocaleLowerCase();
        const field = key === 'country' ? 'name' : key;
        const rows = stats.filter(s => s.name.toLocaleLowerCase().includes(search) ||
            s.code.toLowerCase().includes(search)).sort((a, b) => {
            const x = a[field], y = b[field];
            if (x == null || y == null) return Number(x == null) - Number(y == null) || a.name.localeCompare(b.name);
            return (up ? 1 : -1) * (key === 'country' ? x.localeCompare(y) : x - y);
        });
        el.countryRows.innerHTML = rows.map(s => `<tr title="${s.games} duels · ${s.damageRounds} damage rounds · ${s.scoredRounds} rounds with both scores">
            <td class="country-name-cell">${s.flag}<span>${escapeHtml(s.name)}</span></td>
            ${['dealt','taken','net',metric,'avgScore'].map(k =>
                '<td class="' + (metric === k ? 'country-active' : '') + '">' + metricText(s, k) + '</td>').join('')}
            <td>${s.rounds}</td>
        </tr>`).join('') || '<tr><td class="country-empty-row" colspan="7">No countries match your search.</td></tr>';
    };

    const playerAvatarMarkup = (info) => {
        const initial = Array.from((info?.nick && info.nick != 'Unknown player' ? info.nick : '').trim())[0]?.toLocaleUpperCase() || '?';
        return `<span class="rivals-player-avatar-wrap">
            <span class="rivals-player-avatar-fallback" aria-hidden="true">${escapeHtml(initial)}</span>
            ${info?.avatarUrl ? `<img class="rivals-player-avatar" src="${escapeHtml(info.avatarUrl)}" alt="" loading="lazy">` : ''}
            ${info?.borderUrl ? `<img class="rivals-player-border" src="${escapeHtml(info.borderUrl)}" alt="" loading="lazy">` : ''}
        </span>`;
    };

    const playerLink = (id, name, info) => {
        const flag = flagForCountry(info?.countryCode);
        const content = playerAvatarMarkup(info) + `<span class="rivals-player-identity"><span class="rivals-player-name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>` +
            (flag ? `<span class="rivals-player-flag" title="${escapeHtml(info.countryCode)}">${flag}</span>` : '') + '</span>';
        return id && id != 'unknown'
            ? `<a class="rivals-player-link" href="/user/${encodeURIComponent(id)}" target="_blank" rel="noopener noreferrer">${content}</a>`
            : `<span class="rivals-player-link">${content}</span>`;
    };

    // Locations: loader
    let locationLoadState = 'idle';
    const locationActions = {
        running: 'Pause', pausing: 'Pausing…', paused: 'Resume', failed: 'Retry',
    };

    const loadLocationGame = async (db, gameId) => {
        // Use the ordinary history lock one game at a time, so that a manual
        // sync can run between downloads without overwriting newer metadata.
        return navigator.locks.request('userscript_rating_history_sync', {}, async () => {
            if (locationLoadState === 'pausing' || !host.isConnected) return false;
            const game = await idbRequest(db.transaction('games').objectStore('games').get(gameId));
            if (!game || Array.isArray(game.locationRounds)) return true;
            const startedAt = Date.now();
            try {
                const duel = await fetchDuel(gameId);
                const rounds = duel && extractGameMetrics(duel, view.userId, true).locationRounds;
                if (!rounds) throw new Error('Duel details unavailable');
                const tx = db.transaction('games', 'readwrite');
                tx.objectStore('games').put({ ...game, locationRounds: rounds });
                await idbDone(tx);
                return true;
            } finally {
                await delay(Math.max(0, DUEL_DOWNLOAD_SPACING_MS - (Date.now() - startedAt)));
            }
        });
    };

    const showLocationProgress = (completed, total) => {
        if (locationLoadState === 'idle') {
            const remaining = total - completed;
            el.locationLoader.innerHTML = `
                <h3>Explore your locations</h3>
                <p>Revisit every location you've played in Solo Ranked Duels. Find your perfect 5Ks, explore your biggest misses, and discover where you need more practice.</p>
                <p>Filter locations by country, game mode, and score. Open any round in Google Street View or export your selection as a JSON file to create a custom practice map in Map Making.</p>
                <strong>${remaining.toLocaleString('en-US')} ${remaining === 1 ? 'duel' : 'duels'} available to download</strong>
                <button class="btn" type="button">Load locations</button>
                <small>The initial download may take some time. You can pause and resume it at any moment.</small>`;
            return;
        }
        const loader = el.locationLoader;
        if (!loader.querySelector('progress')) {
            loader.innerHTML = `
                <h3></h3>
                <progress aria-label="Duels processed"></progress>
                <output aria-live="off"></output>
                <button class="btn" type="button"></button>`;
        }
        loader.querySelector('h3').textContent = locationLoadState === 'failed' ? 'Could not load all locations'
            : locationLoadState === 'paused' ? 'Download paused' : 'Loading locations…';
        const bar = loader.querySelector('progress');
        bar.max = total;
        bar.value = completed;
        loader.querySelector('output').textContent = completed + ' / ' + total + ' duels processed';
        const button = loader.querySelector('button');
        button.textContent = locationActions[locationLoadState];
        button.disabled = locationLoadState === 'pausing';
    };

    const locationDownloadKey = () => 'locationDownload:' + view.userId;

    const renderLocationLoader = (games, pending) => {
        // The active queue owns its progress until the final database reload.
        if (locationLoadState === 'running' || locationLoadState === 'pausing') return;
        const total = games.length;
        let completed = total - pending.length;
        if (locationLoadState === 'idle') {
            try {
                if (localStorage.getItem(locationDownloadKey())) locationLoadState = 'paused';
            } catch { /* Completed duels remain in IndexedDB even without preferences. */ }
        }
        showLocationProgress(completed, total);
        el.locationLoader.onclick = async event => {
            if (!event.target.closest('button')) return;
            if (locationLoadState === 'running') {
                locationLoadState = 'pausing';
                showLocationProgress(completed, total);
                return;
            }
            locationLoadState = 'running';
            try { localStorage.setItem(locationDownloadKey(), 'started'); } catch { /* Optional. */ }
            showLocationProgress(completed, total);
            try {
                const db = await getHistoryDB(view.userId);
                for (const game of pending) {
                    if (!await loadLocationGame(db, game.gameId)) break;
                    showLocationProgress(++completed, total);
                }
            } catch (error) {
                locationLoadState = 'failed';
                console.warn('[GeoGuessr Advanced Statistics] location download failed', error);
            } finally {
                if (locationLoadState !== 'failed') {
                    locationLoadState = locationLoadState === 'pausing' ? 'paused' : 'idle';
                }
                el.locationLoader.onclick = null;
                syncChannel.postMessage('synced');
                if (host.isConnected) await load();
            }
        };
    };

    // Locations: filters
    let locationMode = 'overall';
    const maxLocationScore = 5000;
    const defaultLocationFilters = () => ({ min: 0, max: maxLocationScore, countries: [] });
    let locationFilters = defaultLocationFilters();
    let locationFilterKey;
    const restoreLocationFilters = () => {
        const key = 'locationFilters:' + view.userId;
        if (key === locationFilterKey) return;
        locationFilterKey = key;
        locationFilters = defaultLocationFilters();
        try {
            const saved = JSON.parse(localStorage.getItem(key));
            if (saved && Number.isInteger(saved.min) && Number.isInteger(saved.max) &&
                0 <= saved.min && saved.min <= saved.max && saved.max <= maxLocationScore &&
                Array.isArray(saved.countries) && saved.countries.every(code => /^[A-Z]{2}$/.test(code))) {
                locationFilters = saved;
            }
        } catch { /* Storage is optional. */ }
        syncScoreControls();
    };
    const applyLocationFilters = () => {
        try {
            localStorage.setItem(locationFilterKey, JSON.stringify(locationFilters));
        } catch { /* Keep filters available during this session. */ }
        renderLocation();
    };

    el.locationFilters.innerHTML = `
        <details>
          <summary>Country</summary>
          <section>
            <input type="search" aria-label="Search countries" placeholder="Search countries">
            <div></div>
          </section>
        </details>
        <span>Score</span>
        <input type="number" aria-label="Minimum score" data-bound="min" min="0" max="${maxLocationScore}">
        <span aria-hidden="true">–</span>
        <input type="number" aria-label="Maximum score" data-bound="max" min="0" max="${maxLocationScore}">
        <button type="button">Reset filters</button>`;
    const scoreControls = el.locationFilters.querySelectorAll('[data-bound]');
    const syncScoreControls = () => {
        for (const input of scoreControls) input.value = locationFilters[input.dataset.bound];
    };
    for (const input of scoreControls) {
        const bound = input.dataset.bound;
        const update = () => {
            const score = Math.round(input.valueAsNumber);
            if (!Number.isFinite(score)) return syncScoreControls();
            locationFilters[bound] = bound === 'min'
                ? Math.max(0, Math.min(score, locationFilters.max))
                : Math.min(maxLocationScore, Math.max(score, locationFilters.min));
            syncScoreControls();
            applyLocationFilters();
        };
        input.addEventListener('input', () => {
            // Let the user finish typing a multi-digit value before clamping.
            if (!input.validity.valid || !input.value ||
                (bound === 'min' ? input.valueAsNumber > locationFilters.max : input.valueAsNumber < locationFilters.min)) return;
            update();
        });
        input.addEventListener('change', update);
        input.addEventListener('blur', syncScoreControls);
    }
    const picker = el.locationFilters.querySelector('details');
    const countrySearch = picker.querySelector('input');
    const countryList = picker.querySelector('div');
    const pickerSummary = picker.querySelector('summary');
    const searchCountries = () => {
        const query = countrySearch.value.trim().toLowerCase();
        for (const label of countryList.children) label.hidden = !label.dataset.search.includes(query);
    };
    countrySearch.addEventListener('input', searchCountries);
    host.shadowRoot.addEventListener('click', event => {
        if (!picker.contains(event.target)) picker.open = false;
    });
    countryList.addEventListener('change', () => {
        locationFilters.countries = [...countryList.querySelectorAll(':checked')].map(input => input.value);
        applyLocationFilters();
    });

    el.locationFilters.querySelector('button').addEventListener('click', () => {
        locationFilters = defaultLocationFilters();
        countrySearch.value = '';
        searchCountries();
        syncScoreControls();
        applyLocationFilters();
    });

    const getLocationCountryOptions = rounds => {
        const codes = new Set(locationFilters.countries);
        for (const row of rounds) if (row.countryCode) codes.add(row.countryCode);
        return [...codes].map(code => ({ code, name: countryNameFor(code) }))
            .sort((a, b) => a.name.localeCompare(b.name));
    };

    const filterLocationRounds = rounds => {
        restoreLocationFilters();
        const { min, max, countries } = locationFilters;
        const matching = rounds.filter(row => (locationMode === 'overall' || row.gameMode === locationMode)
            && Number.isFinite(row.score) && row.score >= min && row.score <= max);
        const counts = new Map();
        for (const row of matching) counts.set(row.countryCode, (counts.get(row.countryCode) || 0) + 1);
        renderLocationCountries(getLocationCountryOptions(rounds), countries, counts);
        return countries.length ? matching.filter(row => countries.includes(row.countryCode)) : matching;
    };

    const renderLocationCountries = (options, countries, counts) => {
        if (options.length !== countryList.children.length ||
            options.some(({ code }, i) => countryList.children[i].dataset.code !== code)) {
            countryList.innerHTML = options.map(({ code, name }) => `
                <label data-code="${escapeHtml(code)}" data-search="${escapeHtml((name + ' ' + code).toLowerCase())}">
                    <input type="checkbox" value="${escapeHtml(code)}">${flagForCountry(code)}${escapeHtml(name)}<b></b>
                </label>`).join('');
            searchCountries();
        }
        for (const label of countryList.children) {
            const input = label.querySelector('input');
            input.checked = countries.includes(input.value);
            label.querySelector('b').textContent = counts.get(input.value) || 0;
        }
        pickerSummary.textContent = countries.length ? 'Country (' + countries.length + ')' : 'Country';
    };

    // Locations: table
    const buildStreetViewUrl = ({ panoId, lat, lng, heading, pitch }) => {
        if (!panoId) return null;
        const params = new URLSearchParams({ api: '1', map_action: 'pano', pano: panoId });
        if (Number.isFinite(lat) && Number.isFinite(lng)) params.set('viewpoint', lat + ',' + lng);
        if (Number.isFinite(heading)) params.set('heading', heading);
        if (Number.isFinite(pitch)) params.set('pitch', pitch);
        return 'https://www.google.com/maps/@?' + params;
    };

    const locationDate = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
    const locationRow = row => {
        const url = buildStreetViewUrl(row);
        const date = escapeHtml(locationDate.format(row.time));
        const name = escapeHtml(locationName(row.countryCode));
        const country = url
            ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer"
                aria-label="Open Street View for ${name}, ${date} in a new tab">${name}</a>`
            : name;
        return `<tr title="${url ? 'Open Street View in a new tab' : 'Street View unavailable'}">
            <td class="country-name-cell">${flagForCountry(row.countryCode)}${country}</td>
            ${[row.score, row.damageDealt, row.damageTaken].map(n => '<td>' + escapeHtml(n ?? '—') + '</td>').join('')}
            <td>${date}</td>
        </tr>`;
    };
    const locationColumns = { countryCode: 'Country', score: 'Score', damageDealt: 'Dealt', damageTaken: 'Taken', time: 'Date' };
    const locationNames = new Map();
    const locationName = code => {
        if (!locationNames.has(code)) locationNames.set(code, countryNameFor(code || '—'));
        return locationNames.get(code);
    };
    let locationSort = 'time', locationAscending = false;
    const renderLocationTable = rows => {
        const sorted = rows.slice().sort((a, b) => {
            const x = a[locationSort], y = b[locationSort];
            if (x == null || y == null) return Number(x == null) - Number(y == null);
            const delta = locationSort === 'countryCode' ? locationName(x).localeCompare(locationName(y)) : x - y;
            return locationAscending ? delta : -delta;
        });
        const headers = Object.entries(locationColumns).map(([key, title]) => {
            const active = locationSort === key;
            return `<th><button type="button" class="${active ? 'active' : ''}" data-sort="${key}">
                ${title}<span>${active ? (locationAscending ? '↑' : '↓') : ''}</span></button></th>`;
        }).join('');
        el.locationTable.innerHTML = `<div class="country-scroll"><table class="country-table">
            <thead><tr>${headers}</tr></thead>
            <tbody></tbody></table></div>
            <div class="location-pages">
                <button type="button" aria-label="Previous page">‹ Previous</button>
                <output></output>
                <button type="button" aria-label="Next page">Next ›</button>
            </div>`;
        const tbody = el.locationTable.querySelector('tbody');
        const pageSize = 50;
        const pages = Math.ceil(sorted.length / pageSize);
        const previous = el.locationTable.querySelector('[aria-label="Previous page"]');
        const next = el.locationTable.querySelector('[aria-label="Next page"]');
        const showPage = page => {
            const start = page * pageSize;
            tbody.innerHTML = sorted.slice(start, start + pageSize).map(locationRow).join('') ||
                '<tr><td class="country-empty-row" colspan="5">No matching rounds.</td></tr>';
            el.locationTable.querySelector('.country-scroll').scrollTop = 0;
            el.locationTable.querySelector('output').textContent = (pages ? page + 1 : 0) + ' / ' + pages;
            previous.disabled = !page;
            next.disabled = page + 1 >= pages;
            previous.onclick = () => showPage(page - 1);
            next.onclick = () => showPage(page + 1);
        };
        showPage(0);
        for (const button of el.locationTable.querySelectorAll('[data-sort]')) {
            button.onclick = () => {
                locationAscending = locationSort !== button.dataset.sort || !locationAscending;
                locationSort = button.dataset.sort;
                renderLocationTable(rows);
            };
        }
    };

    // Locations: export
    const prepareLocationExport = rows => {
        const worst = new Map();
        let missingPanoId = 0;
        for (const row of rows) {
            if (!row.panoId) {
                missingPanoId++;
                continue;
            }
            if (!Number.isFinite(row.lat) || !Number.isFinite(row.lng)) continue;
            const prev = worst.get(row.panoId);
            if (!prev || row.score < prev.score || (row.score === prev.score && row.time > prev.time)) {
                worst.set(row.panoId, row);
            }
        }
        const points = Array.from(worst.values(), ({ lat, lng, panoId, heading, pitch, zoom }) =>
            ({ lat, lng, panoId, heading, pitch, zoom }));
        return { points, missingPanoId };
    };

    const downloadLocationJson = points => {
        const name = 'Solo Ranked Duels ' + dayKey(new Date());
        const json = JSON.stringify({ name, customCoordinates: points });
        saveFile(new Blob([json], { type: 'application/json' }), 'geoguessr-locations-' + dayKey(new Date()) + '.json');
    };

    const renderLocationExport = rows => {
        const { points, missingPanoId } = prepareLocationExport(rows);
        const count = (n, noun) => n + ' ' + noun + (n === 1 ? '' : 's');
        const summary = count(rows.length, 'round') + ' · ' + count(points.length, 'unique location')
            + (missingPanoId ? ' · ' + missingPanoId + ' without panorama ID' : '');
        el.locationExport.innerHTML = '<output>' + summary + '</output> <button type="button">Export JSON</button>';
        const button = el.locationExport.querySelector('button');
        button.disabled = !points.length;
        button.onclick = () => downloadLocationJson(points);
    };


    // Locations: selection
    const renderLocationSelection = rows => {
        renderLocationExport(rows);
        renderLocationTable(rows);
    };

    // Locations: refresh
    const renderLocation = () => {
        if (!el.locationView.open || !view.userId) return;
        if (sync.running || sync.error || view.historyPending) {
            el.locationResults.hidden = true;
            el.locationLoader.hidden = false;
            el.locationLoader.textContent = sync.running || (view.historyPending && !sync.error) ? 'Loading your duel history…' :
                'Couldn’t update your duel history. Use Refresh to try again.';
            return;
        }
        const games = view.records.filter(game => game.ratingAfter != null && !game.skipped && !game.isTeamDuel);
        const pending = games.filter(game => !Array.isArray(game.locationRounds));
        el.locationResults.hidden = pending.length > 0;
        el.locationLoader.hidden = !pending.length;
        if (pending.length) return renderLocationLoader(games, pending);
        if (games.length) {
            try { localStorage.removeItem(locationDownloadKey()); } catch { /* Optional. */ }
        }
        const modes = MODES.filter(mode => view.data[mode]);
        if (!modes.includes(locationMode)) locationMode = 'overall';
        renderSelector(el.locationModes, 'mode', modes, locationMode, modeToLabel);
        const rounds = games.flatMap(({ gameId, gameMode, time, locationRounds }) =>
            locationRounds.map(round => ({ ...round, gameId, gameMode, time })));
        renderLocationSelection(filterLocationRounds(rounds));
    };

    const buildRivalsStats = () => {
        const stats = new Map();
        for (const game of view.records) {
            if (view.mode != 'overall' && game.gameMode != view.mode) continue;
            if (game.ratingAfter == null || !Array.isArray(game.opponents)) continue;
            const before = view.mode == 'overall' ? game.ratingBefore : game.modeRatingBefore;
            const after = view.mode == 'overall' ? game.ratingAfter : game.modeRatingAfter;
            for (const opponent of game.opponents) {
                const id = opponent.playerId || '';
                const nick = opponent.nick || 'Unknown player';
                const avatarUrl = opponent.avatarUrl || null;
                const borderUrl = opponent.borderUrl || null;
                const countryCode = opponent.countryCode || null;
                const key = id ? `id:${id}` : `nick:${nick.toLocaleLowerCase()}`;
                let stat = stats.get(key);
                if (!stat) {
                    stat = {
                        id, nick, avatarUrl, borderUrl, countryCode,
                        games: 0, wins: 0, losses: 0, resultCount: 0, delta: 0, deltaCount: 0,
                    };
                    stats.set(key, stat);
                } else {
                    if (stat.nick == 'Unknown player' && nick != 'Unknown player') stat.nick = nick;
                    if (!stat.avatarUrl && avatarUrl) stat.avatarUrl = avatarUrl;
                    if (!stat.borderUrl && borderUrl) stat.borderUrl = borderUrl;
                    if (!stat.countryCode && countryCode) stat.countryCode = countryCode;
                }
                stat.games++;
                if (game.outcome == 'win') stat.wins++;
                if (game.outcome == 'loss') stat.losses++;
                stat.resultCount = stat.wins + stat.losses;
                if (Number.isFinite(before) && Number.isFinite(after)) {
                    stat.delta += after - before;
                    stat.deltaCount++;
                }
            }
        }
        return [...stats.values()]
            .filter(stat => stat.games >= RIVALS_MIN_GAMES);
    };

    const renderRivals = () => {
        if (view.tab != 'rivals') return;
        const rivals = buildRivalsStats();
        const rivalSortValue = (rival, key) => {
            if (key == 'player') return rival.nick || '';
            if (key == 'record') return rival.resultCount ? rival.wins - rival.losses : null;
            if (key == 'delta') return rival.deltaCount ? rival.delta : null;
            return rival.games;
        };
        const sortDirection = view.rivalsSortAscending ? 1 : -1;
        rivals.sort((a, b) => {
            const av = rivalSortValue(a, view.rivalsSort);
            const bv = rivalSortValue(b, view.rivalsSort);
            if (av == null && bv == null) return a.nick.localeCompare(b.nick);
            if (av == null) return 1;
            if (bv == null) return -1;
            const comparison = view.rivalsSort == 'player'
                ? av.localeCompare(bv)
                : av - bv;
            return comparison * sortDirection;
        });
        el.rivalsTable.querySelectorAll('button[data-rivals-sort]').forEach(button => {
            const active = button.dataset.rivalsSort == view.rivalsSort;
            button.classList.toggle('active', active);
            button.querySelector('span').textContent = active
                ? (view.rivalsSortAscending ? '↑' : '↓')
                : '';
        });
        // best and toughest matchup by total rating change
        const withDelta = rivals.filter(rival => rival.deltaCount);
        const best = withDelta.reduce((a, r) => (!a || r.delta > a.delta) ? r : a, null);
        const worst = withDelta.reduce((a, r) => (!a || r.delta < a.delta) ? r : a, null);
        const renderRivalCard = (container, rival, wantPositive) => {
            const label = wantPositive ? 'Best matchup' : 'Toughest rival';
            const hit = rival && (wantPositive ? rival.delta > 0 : rival.delta < 0);
            if (! hit) {
                container.innerHTML = `<div class="rival-card-body"><span class="pill metric-label">${label}</span>` +
                    `<span class="rival-card-none">${wantPositive ? 'No frequent opponent has earned you rating yet.' : 'No frequent opponent has cost you rating yet.'}</span></div>`;
                return;
            }
            const flag = flagForCountry(rival.countryCode);
            const name = escapeHtml(rival.nick);
            const nameMarkup = rival.id
                ? `<a class="rival-card-name" href="/user/${encodeURIComponent(rival.id)}" target="_blank" rel="noopener noreferrer" title="${name}">${name}</a>`
                : `<span class="rival-card-name" title="${name}">${name}</span>`;
            const record = rival.resultCount ? `${rival.wins}\u2013${rival.losses} \u00b7 ` : '';
            container.innerHTML = `<div class="rival-card-body"><span class="pill metric-label">${label}</span>` +
                `<div class="rival-card-identity">${playerAvatarMarkup(rival)}${nameMarkup}${flag}</div>` +
                `<div class="rival-card-stats"><span class="rivals-delta ${deltaClass(rival.delta)}">${signed(rival.delta)} ELO</span>` +
                `<span class="rival-card-sub">${record}${plural(rival.games, 'game', 'games')}</span></div></div>`;
        };
        renderRivalCard(el.rivalsBest, best, true);
        renderRivalCard(el.rivalsWorst, worst, false);

        const hasData = rivals.length > 0;
        el.rivalsBody.hidden = !hasData;
        el.rivalsState.hidden = hasData;
        if (!hasData) {
            el.rivalsState.innerHTML = sync.running
                ? 'Collecting opponent data from your duel history…<br>This may take a little while on the first update.'
                : sync.error
                    ? `Couldn’t load opponent statistics.<br>${escapeHtml(sync.error)}`
                    : view.records.some(game => !game.opponentsFetched)
                        ? 'Opponent history is still being prepared. Reopen this section after the update finishes.'
                        : `No frequent opponents yet. Players appear here after ${RIVALS_MIN_GAMES} rated duels in this selection.`;
            return;
        }

        const query = (view.rivalsFilter || '').trim().toLocaleLowerCase();
        const visible = query ? rivals.filter(rival => (rival.nick || '').toLocaleLowerCase().includes(query)) : rivals;
        if (! visible.length) {
            el.rivalsRows.innerHTML = `<tr><td class="rivals-empty" colspan="4">No players match \u201c${escapeHtml(view.rivalsFilter.trim())}\u201d.</td></tr>`;
            return;
        }

        const deltaMarkup = stat => stat.deltaCount
            ? `<span class="rivals-table-delta ${deltaClass(stat.delta)}">${signed(stat.delta)}</span>`
            : '<span class="rivals-none">\u2013</span>';
        el.rivalsRows.innerHTML = visible.map(rival => {
            const record = rival.resultCount ? `${rival.wins}–${rival.losses}` : '–';
            return `<tr>
                <td class="rivals-player-cell">${playerLink(rival.id, rival.nick, rival)}</td>
                <td>${rival.games.toLocaleString()}</td>
                <td>${record}</td>
                <td>${deltaMarkup(rival)}</td>
            </tr>`;
        }).join('');
    };

    /* ---- teams ---- */

    const TEAM_COLORS = ['#dcff70', '#ff7155', '#64efcd', '#ccb8fa', '#f5f0e6', '#ffb86b'];

    const teamName = (id) => (view.teamPlayers[id] && view.teamPlayers[id].nick) || (id && id != 'unknown' ? `Player ${String(id).slice(0, 7)}` : 'Unknown player');

    const agoText = (time) => {
        const days = Math.floor((Date.now() - new Date(time).getTime()) / 86400000);
        return days <= 0 ? 'today' : days == 1 ? 'yesterday' : `${days} days ago`;
    };

    const summarizeTeam = (list) => {
        let wins = 0, losses = 0, draws = 0, last = 0, maxElo = null;
        for (const game of list) {
            if (game.draw) draws++;
            else if (game.won === true) wins++;
            else if (game.won === false) losses++;
            if (game.ratingAfter != null) maxElo = maxElo == null ? game.ratingAfter : Math.max(maxElo, game.ratingAfter);
            last = Math.max(last, new Date(game.time).getTime());
        }
        return { count: list.length, wins, losses, draws, last, maxElo };
    };

    // One line per pair of partners. If the rating does not continue from game to game, the modes are separate ladders.
    const buildTeamSeries = (rated) => {
        const group = (keyOf) => {
            const groups = new Map();
            for (const game of rated) {
                const key = keyOf(game);
                if (! groups.has(key)) groups.set(key, []);
                groups.get(key).push(game);
            }
            return groups;
        };
        let groups = group(game => game.partnerId || 'unknown');
        let split = false;
        for (const list of groups.values()) {
            for (let i = 1; i < list.length; i++) if (list[i].ratingBefore != list[i - 1].ratingAfter) split = true;
        }
        if (split) groups = group(game => `${game.partnerId || 'unknown'}|${game.gameMode || ''}`);
        return [...groups.entries()]
            .sort((a, b) => b[1].length - a[1].length)
            .slice(0, TEAM_COLORS.length)
            .map(([key, list], i) => ({
                key, list, color: TEAM_COLORS[i],
                name: split ? `${teamName(list[0].partnerId)} \u00b7 ${modeToLabel(list[0].gameMode) || 'Other'}` : teamName(list[0].partnerId),
            }));
    };

    const ensureTeamChart = () => {
        if (view.teamChart) return;
        const LW = LightweightCharts;
        view.teamChart = LW.createChart(el.teamChart, {
            autoSize: true,
            layout: {
                background: { type: 'solid', color: 'transparent' },
                textColor: 'rgba(204, 184, 250, 0.8)',
                attributionLogo: false,
                fontFamily: FONT,
                fontSize: 12,
            },
            grid: { vertLines: { visible: false }, horzLines: { color: 'rgba(255, 255, 255, 0.07)' } },
            rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.14, bottom: 0.08 } },
            timeScale: { borderVisible: false, timeVisible: false, fixLeftEdge: true, fixRightEdge: true },
            crosshair: {
                mode: LW.CrosshairMode.Magnet,
                vertLine: { color: 'rgba(204, 184, 250, 0.5)', width: 1, style: LW.LineStyle.Dashed, labelVisible: false },
                horzLine: { visible: false, labelVisible: false },
            },
            localization: { priceFormatter: v => Math.round(v).toLocaleString() },
        });
        view.teamChart.subscribeCrosshairMove(param => {
            const tip = el.teamTip;
            if (! param.point || ! param.time) { tip.classList.remove('on'); return; }
            const rows = view.teamSeries.map(item => {
                const point = param.seriesData.get(item.series);
                return point ? `<div class="team-tip-row"><i style="background:${item.color}"></i>${escapeHtml(item.name)}<b>${fmt(point.value)}</b></div>` : '';
            }).join('');
            if (! rows) { tip.classList.remove('on'); return; }
            const dateText = new Date(param.time * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
            tip.innerHTML = `<div class="d">${dateText}</div>${rows}`;
            const wrapW = el.teamChartWrap.clientWidth, wrapH = el.teamChartWrap.clientHeight;
            const w = tip.offsetWidth, h = tip.offsetHeight;
            const x = param.point.x, y = param.point.y;
            const left = x + 18 + w > wrapW ? x - w - 18 : x + 18;
            tip.style.left = `${Math.max(0, left)}px`;
            tip.style.top = `${Math.min(Math.max(8, y - h / 2), Math.max(8, wrapH - h - 8))}px`;
            tip.classList.add('on');
        });
        el.teamChart.addEventListener('pointerleave', () => el.teamTip.classList.remove('on'));
    };

    const renderTeamChart = (rated) => {
        ensureTeamChart();
        for (const item of view.teamSeries) view.teamChart.removeSeries(item.series);
        view.teamSeries = [];
        const series = buildTeamSeries(rated);
        for (const item of series) {
            const line = view.teamChart.addLineSeries({
                color: item.color, lineWidth: 3, priceLineVisible: false, lastValueVisible: false,
                crosshairMarkerRadius: 4, priceFormat: { type: 'price', precision: 0, minMove: 1 },
            });
            const points = [];
            let lastTime = 0;
            const push = (ms, value) => {
                let t = Math.floor(ms / 1000);
                if (t <= lastTime) t = lastTime + 1;       // the chart needs strictly increasing times
                lastTime = t;
                points.push({ time: t, value });
            };
            const first = item.list[0];
            if (first.ratingBefore != null) push(new Date(first.time).getTime() - 1000, first.ratingBefore);
            for (const game of item.list) push(new Date(game.time).getTime(), game.ratingAfter);
            line.setData(points);
            view.teamSeries.push({ ...item, series: line });
        }
        el.teamLegend.innerHTML = series.map(item =>
            `<span><i style="background:${item.color}"></i>${escapeHtml(item.name)} \u00b7 ${fmt(item.list[item.list.length - 1].ratingAfter)}</span>`).join('');
        requestAnimationFrame(() => view.teamChart && view.teamChart.timeScale().fitContent());
    };

    const renderTeams = () => {
        if (view.tab != 'teams') return;
        const usable = view.teamGames.filter(game => !game.unavailable && game.rated);
        el.teamsBody.hidden = !usable.length;
        el.teamsState.hidden = usable.length > 0;
        if (!usable.length) {
            el.teamsState.innerHTML = sync.running
                ? 'Looking for your team duels…<br>The first scan of your history can take a few minutes.'
                : sync.error ? `Couldn’t load team duels.<br>${escapeHtml(sync.error)}`
                    : 'No ranked team duels yet.<br>Play a ranked team duel and it will appear here after the next update.';
            return;
        }

        const mode = view.teamMode;
        el.teamModes.querySelectorAll('button').forEach(b => b.classList.toggle('active', b.dataset.teamMode == mode));
        const inMode = usable.filter(game => mode == 'overall' || game.gameMode == mode);
        const byPartner = new Map();
        for (const game of inMode) {
            const key = game.partnerId || 'unknown';
            if (!byPartner.has(key)) byPartner.set(key, { id:key, list:[] });
            byPartner.get(key).list.push(game);
        }
        const partners = [...byPartner.values()].map(item => ({...item, ...summarizeTeam(item.list)}))
            .sort((a,b) => b.count-a.count || b.last-a.last || (b.maxElo ?? -Infinity) - (a.maxElo ?? -Infinity));
        const frequent = [...partners].sort((a,b) => b.count-a.count || (b.maxElo ?? -Infinity)-(a.maxElo ?? -Infinity))[0] || null;
        if (!byPartner.has(view.teamPartner)) view.teamPartner = frequent?.id || null;

        el.teamPartner.innerHTML = partners.map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(teamName(p.id))} (${p.count})</option>`).join('');
        el.teamPartner.value = view.teamPartner || '';
        const selected = byPartner.get(view.teamPartner) || frequent;
        const games = selected ? selected.list : inMode;
        const total = summarizeTeam(inMode);
        const decided = total.wins + total.losses;
        const globalPeak = partners.reduce((best,p) => p.maxElo == null ? best : Math.max(best ?? -Infinity,p.maxElo), null);
        const peakPartner = partners.find(p => p.maxElo === globalPeak);

        const frequentDecided = frequent ? frequent.wins + frequent.losses : 0;
        const frequentInfo = frequent ? view.teamPlayers[frequent.id] : null;
        const frequentFlag = frequentInfo?.countryCode ? flagForCountry(frequentInfo.countryCode) : '';
        el.teamFrequent.innerHTML = frequent ? `
            <div class="team-hero">
              <div class="team-hero-main">
                <span class="pill">Most frequent teammate</span>
                <div class="team-hero-identity"><b class="team-frequency-name" title="${escapeHtml(teamName(frequent.id))}">${escapeHtml(teamName(frequent.id))}</b>${frequentFlag}</div>
                <div class="team-hero-metrics">
                  <div><b class="max">${frequent.maxElo == null ? '\u2013' : fmt(frequent.maxElo)}</b><span>Max ELO</span></div>
                  <div><b>${frequent.count.toLocaleString()}</b><span>Games</span></div>
                  <div><b>${frequent.wins.toLocaleString()}</b><span>Wins</span></div>
                  <div><b>${frequent.losses.toLocaleString()}</b><span>Losses</span></div>
                  <div><b>${frequentDecided ? percent(frequent.wins / frequentDecided * 100) : '\u2013'}</b><span>Win rate</span></div>
                </div>
              </div>
              <div class="team-hero-figure-wrap">
                <span class="team-hero-pin">${playerAvatarMarkup(view.teamPlayers[frequent.id])}</span>
                <img class="team-hero-figure" data-id="${escapeHtml(frequent.id)}" alt="">
              </div>
            </div>` : '<div class="team-hero empty"><span class="rival-card-none">No partner data in this mode yet.</span></div>';
        if (frequent) fillTeammateFigure(el.teamFrequent, frequent.id);

        el.teamMaxElo.textContent = globalPeak == null ? '–' : fmt(globalPeak);
        el.teamMaxEloSub.textContent = peakPartner ? `with ${teamName(peakPartner.id)}` : 'No rating data yet';
        el.teamGamesCount.textContent = total.count.toLocaleString();
        el.teamGamesSub.textContent = total.count ? `Last played ${agoText(total.last)}` : '';
        el.teamWins.textContent = total.wins.toLocaleString();
        el.teamWinsSub.textContent = total.draws ? `${total.draws} draws` : 'Team duel wins';
        el.teamLosses.textContent = total.losses.toLocaleString();
        el.teamLossesSub.textContent = 'Team duel losses';
        el.teamWinRate.textContent = decided ? percent(total.wins/decided*100) : '–';
        el.teamWinRateSub.textContent = decided ? `${total.wins} wins out of ${decided} decided games` : 'No decided games yet';

        const ratedGames = games.filter(game => game.ratingAfter != null);
        el.teamChartCard.hidden = !ratedGames.length;
        if (ratedGames.length) renderTeamChart(ratedGames);
        else { for (const item of view.teamSeries) view.teamChart?.removeSeries(item.series); view.teamSeries=[]; el.teamLegend.innerHTML=''; }

        const teamSortValue = (partner, key) => {
            if (key == 'player') return teamName(partner.id).toLocaleLowerCase();
            if (key == 'record') return partner.wins - partner.losses;
            if (key == 'winRate') return partner.wins + partner.losses ? partner.wins / (partner.wins + partner.losses) : null;
            return partner[key];
        };
        const teamSortDirection = view.teamSortAscending ? 1 : -1;
        partners.sort((a, b) => {
            const av = teamSortValue(a, view.teamSort);
            const bv = teamSortValue(b, view.teamSort);
            if (av == null && bv == null) return teamName(a.id).localeCompare(teamName(b.id));
            if (av == null) return 1;
            if (bv == null) return -1;
            const comparison = typeof av == 'string' ? av.localeCompare(bv) : av - bv;
            return comparison * teamSortDirection;
        });
        el.teamsBody.querySelectorAll('button[data-team-sort]').forEach(button => {
            const active = button.dataset.teamSort == view.teamSort;
            button.classList.toggle('active', active);
            button.querySelector('span').textContent = active ? (view.teamSortAscending ? '↑' : '↓') : '';
        });
        el.teamRows.innerHTML = partners.length ? partners.map(p => {
            const info = view.teamPlayers[p.id];
            const player = playerLink(p.id, teamName(p.id), info);
            const decidedPartner = p.wins+p.losses;
            const record = decidedPartner ? `${p.wins}–${p.losses}${p.draws ? ` · ${p.draws}D` : ''}` : '–';
            const winRate = decidedPartner ? percent(p.wins/decidedPartner*100) : '–';
            return `<tr><td class="rivals-player-cell">${player}</td><td>${p.maxElo == null ? '–' : fmt(p.maxElo)}</td><td>${p.count.toLocaleString()}</td><td>${record}</td><td>${winRate}</td></tr>`;
        }).join('') : '<tr><td class="rivals-empty" colspan="5">No team duels in this mode.</td></tr>';
    };

    const syncStatusText = () => sync.backfillTotal && sync.backfilled < sync.backfillTotal
        ? `Updating duel data · ${sync.backfilled} / ${sync.backfillTotal}`
        : `${plural(sync.added, 'game', 'games')} downloaded`;

    const emptyStateHtml = () => {
        if (sync.running) return `Loading your duel history…<br>${syncStatusText()}`;
        if (sync.error) return `Couldn’t load your duel history.<br>${escapeHtml(sync.error)}`;
        return 'No rated games to show yet.';
    };

    const updateStatus = () => {
        const text = sync.running ? syncStatusText() : sync.error ? `Couldn’t update (${sync.error}), will retry later` : '';
        el.status.textContent = text;
        el.status.title = text;
        el.refresh.disabled = sync.running;
        if (view.empty) {
            setState(emptyStateHtml());
            if (view.tab == 'activity') el.actState.innerHTML = emptyStateHtml();
            if (view.tab == 'history') setChartState(emptyStateHtml());
        }
    };

    const readProfile = async () => {
        try {
            return await fetchPlayerProfile(await fetchUserId());
        } catch (e) {
            console.warn('[GeoGuessr Advanced Statistics] failed to load profile', e);
            return null;
        }
    };
    let loadVersion = 0;
    const load = async () => {
        const version = ++loadVersion;
        const profilePromise = readProfile();
        if (version === 1) profilePromise.then(loadIdentity);
        let snapshot;
        try {
            snapshot = await loadGames();
        } catch (e) {
            console.error('[GeoGuessr Advanced Statistics] failed to load games', e);
            setState('Couldn\u2019t load your games. Make sure you are logged in and reload the page.');
            return;
        }

        try {
            const teamData = await loadTeamData();
            view.teamGames = teamData.games;
            view.teamPlayers = teamData.players;
        } catch (e) {
            console.warn('[GeoGuessr Advanced Statistics] failed to load team duels', e);
        }

        const profile = await profilePromise;
        if (version !== loadVersion || !host.isConnected) return;
        const profileRating = overallRatingFor(profile);
        const { records, userId, historyPending } = snapshot;
        Object.assign(view, { records, userId, historyPending });
        view.countryCache.clear();
        view.data = {};
        for (const mode of MODES) {
            const games = mode == 'overall' ? records : records.filter(record => record.gameMode == mode);
            const daily = buildDaily(games, mode, profileRating);
            if (daily) view.data[mode] = { ...daily, form: formWindow(games) };
        }
        if (! view.data.overall) {
            view.empty = true;
            setState(emptyStateHtml());
            renderActivity();
            renderCountries();
            renderRivals();
            renderLocation();
            renderTeams();
            return;
        }

        view.empty = false;
        setState(null);
        if (! view.chart) createChart();
        if (! view.data[view.mode]) view.mode = 'overall';
        setMode(view.mode);
        renderLocation();
        updateDownload();
        playIntro();
        renderTeams();
    };

    // Show new data when an update finishes; during the very first download, show what we have so far.
    let wasRunning = sync.running;
    let lastProgressLoad = 0;
    const onSync = () => {
        updateStatus();
        if (!wasRunning && sync.running) renderLocation();
        if (wasRunning && ! sync.running) {
            load();
        } else if (sync.running && view.empty && sync.added > 0 && Date.now() - lastProgressLoad > 8000) {
            lastProgressLoad = Date.now();
            load();
        }
        wasRunning = sync.running;
    };
    syncListeners.add(onSync);

    /* ---- events ---- */

    const onModeClick = (e) => {
        const button = e.target.closest('button[data-mode]');
        if (button && button.dataset.mode != view.mode) setMode(button.dataset.mode);
    };
    el.modes.addEventListener('click', onModeClick);
    el.actModes.addEventListener('click', onModeClick);
    el.histModes.addEventListener('click', onModeClick);
    el.countryModes.addEventListener('click', onModeClick);
    el.locationModes.addEventListener('click', event => {
        const mode = event.target.closest('button[data-mode]')?.dataset.mode;
        if (!mode || mode === locationMode) return;
        locationMode = mode;
        renderLocation();
    });
    el.rivalsModes.addEventListener('click', onModeClick);
    el.views.addEventListener('click', (e) => {
        const button = e.target.closest('button[data-view]');
        if (button && button.dataset.view != view.tab) setTab(button.dataset.view);
    });
    el.countrySearch.addEventListener('input', () => {
        view.countryFilter = el.countrySearch.value;
        renderCountries();
    });

    const closeCountryMethod = () => {
        el.countryMethodOverlay.hidden = true;
        el.stage.inert = false;
        el.countryMethodButton.setAttribute('aria-expanded', 'false');
        el.countryMethodButton.focus();
    };
    el.countryMethodButton.addEventListener('click', () => {
        el.stage.inert = true;
        el.countryMethodOverlay.hidden = false;
        el.countryMethodButton.setAttribute('aria-expanded', 'true');
        el.countryMethodClose.focus();
    });
    el.countryMethodClose.addEventListener('click', closeCountryMethod);
    el.countryMethodOverlay.addEventListener('click', (e) => {
        if (e.target === el.countryMethodOverlay) closeCountryMethod();
    });

    el.countryTable.addEventListener('click', (e) => {
        const button = e.target.closest('button[data-country-sort]');
        if (!button) return;
        const key = button.dataset.countrySort;
        if (view.countrySort == key) {
            view.countrySortAscending = !view.countrySortAscending;
        } else {
            view.countrySort = key;
            view.countrySortAscending = key == 'country';
        }
        renderCountries();
    });
    root.addEventListener('error', (e) => {
        if (e.target.classList.contains('rivals-player-avatar')) {
            e.target.closest('.rivals-player-avatar-wrap')?.classList.add('is-broken');
        } else if (e.target.classList.contains('rivals-player-border')) {
            e.target.hidden = true;
        }
    }, true);
    el.teamPartner.addEventListener('change', () => {
        view.teamPartner = el.teamPartner.value;
        renderTeams();
    });
    el.teamModes.addEventListener('click', (e) => {
        const button = e.target.closest('button[data-team-mode]');
        if (button && button.dataset.teamMode != view.teamMode) {
            view.teamMode = button.dataset.teamMode;
            renderTeams();
        }
    });
    el.teamsBody.querySelector('.teams-table').addEventListener('click', (e) => {
        const button = e.target.closest('button[data-team-sort]');
        if (!button) return;
        const key = button.dataset.teamSort;
        if (view.teamSort == key) view.teamSortAscending = !view.teamSortAscending;
        else {
            view.teamSort = key;
            view.teamSortAscending = key == 'player';
        }
        renderTeams();
    });
    el.rivalsSearch.addEventListener('input', () => {
        view.rivalsFilter = el.rivalsSearch.value;
        renderRivals();
    });
    el.rivalsTable.addEventListener('click', (e) => {
        const button = e.target.closest('button[data-rivals-sort]');
        if (!button) return;
        const key = button.dataset.rivalsSort;
        if (view.rivalsSort == key) {
            view.rivalsSortAscending = !view.rivalsSortAscending;
        } else {
            view.rivalsSort = key;
            view.rivalsSortAscending = key == 'player';
        }
        renderRivals();
    });
    el.actPeriods.addEventListener('click', (e) => {
        const button = e.target.closest('button[data-period]');
        if (button && button.dataset.period != view.actPeriod) {
            view.actPeriod = button.dataset.period;
            renderActivity();
        }
    });
    el.heat.addEventListener('pointerover', (e) => {
        const cell = e.target.closest('.cell[data-day]');
        if (cell) showActTip(cell);
        else el.actTip.classList.remove('on');
    });
    // a finger lifting off a cell must not close its tooltip; touch taps elsewhere close it instead
    el.heat.addEventListener('pointerleave', (e) => { if (e.pointerType == 'mouse') el.actTip.classList.remove('on'); });
    el.activityView.addEventListener('pointerdown', (e) => { if (! e.target.closest('.cell[data-day]')) el.actTip.classList.remove('on'); });
    el.heatScroll.addEventListener('scroll', () => el.actTip.classList.remove('on'), { passive: true });
    el.ranges.addEventListener('click', (e) => {
        const button = e.target.closest('button[data-range]');
        if (button) applyRange(button.dataset.range);
    });
    el.metrics.addEventListener('click', (e) => {
        const button = e.target.closest('button[data-metric]');
        if (button && button.dataset.metric != view.metric) setMetric(button.dataset.metric);
    });
    el.close.addEventListener('click', close);
    const updateDownload = () => {
        el.download.disabled = !view.data[view.mode] || !view.nick || view.data[view.mode].form.pending;
    };
    const setMenu = open => {
        el.actionMenu.hidden = !open;
        el.more.setAttribute('aria-expanded', String(open));
        if (open) {
            updateDownload();
            el.actionMenu.querySelector('button:enabled')?.focus();
        }
    };
    el.more.addEventListener('click', () => setMenu(el.actionMenu.hidden));
    root.addEventListener('pointerdown', event => {
        if (!event.target.closest('.more-actions')) setMenu(false);
    });
    root.addEventListener('focusin', event => {
        if (!event.target.closest('.more-actions')) setMenu(false);
    });
    el.actionMenu.addEventListener('keydown', event => {
        if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
        event.preventDefault();
        const items = [...el.actionMenu.querySelectorAll('button:enabled, a[href]')];
        const step = event.key === 'ArrowDown' ? 1 : -1;
        items[(items.indexOf(root.activeElement) + step + items.length) % items.length]?.focus();
    });
    const closeMenu = () => {
        setMenu(false);
        el.more.focus();
    };
    el.openLocation.addEventListener('click', () => {
        closeMenu();
        el.locationView.showModal();
        renderLocation();
    });
    el.locationClose.addEventListener('click', () => el.locationView.close());
    el.locationView.addEventListener('click', event => {
        if (event.target === el.locationView) el.locationView.close();
    });
    el.locationView.addEventListener('close', () => {
        picker.open = false;
        el.more.focus();
    });
    el.refresh.addEventListener('click', () => {
        closeMenu();
        runSync(true);
    });
    el.exportDb.addEventListener('click', async () => {
        closeMenu();
        el.exportDb.disabled = true;
        try {
            const blob = await exportHistory();
            saveFile(blob, `geoguessr-history-${dayKey(new Date())}.json`);
        } catch (error) {
            el.status.textContent = 'Database export failed. Please try again.';
            console.error('[GeoGuessr Advanced Statistics] database export failed', error);
        } finally {
            el.exportDb.disabled = false;
        }
    });
    el.documentation.addEventListener('click', closeMenu);

    // Freeze the values and the avatar together so the download matches the preview.
    let poster = null;
    const renderPoster = () => {
        const portrait = el.vertical.checked;
        drawProgressPoster(el.preview, poster, portrait);
        el.preview.setAttribute('aria-label', `${poster.name} · ${poster.mode} · Best rating ${poster.best}`);
        el.jpegError.textContent = '';
    };
    el.download.addEventListener('click', () => {
        closeMenu();
        downloadMode = true;
        el.avatar.getAnimations().forEach(animation => animation.cancel());
        const data = view.data[view.mode];
        poster = {
            name: view.nick.toUpperCase(),
            mode: modeToLabel(view.mode),
            best: fmt(data.peak),
            period: el.formNote.textContent,
            cards: [...el.progressView.querySelectorAll('.cards .card')].map(card => ({
                title: card.querySelector('.pill').textContent,
                value: card.querySelector('.v').textContent,
                lime: card.classList.contains('lime'),
            })),
            avatar: printableImage(el.avatar.querySelector('canvas')) || printableImage(el.avatarImg),
            flag: printableImage(el.flag.querySelector('img')),
        };
        el.jpegDialog.showModal();
        renderPoster();
    });
    el.jpegDialog.addEventListener('change', renderPoster);
    el.jpegClose.addEventListener('click', () => el.jpegDialog.close());
    el.jpegDialog.addEventListener('click', event => {
        if (event.target === el.jpegDialog) el.jpegDialog.close();
    });
    el.jpegDialog.addEventListener('close', () => {
        poster = null;
        downloadMode = false;
        el.preview.width = 0;
        el.more.focus();
    });
    el.saveJpeg.addEventListener('click', async () => {
        el.saveJpeg.disabled = true;
        const orientation = el.vertical.checked ? 'vertical' : 'horizontal';
        try {
            const blob = await new Promise(resolve => el.preview.toBlob(resolve, 'image/jpeg', .95));
            if (!blob) throw new Error('Empty image');
            saveFile(blob, `geoguessr-${orientation}-${dayKey(new Date())}.jpg`);
        } catch {
            el.jpegError.textContent = 'Could not save this image. Please try again.';
        } finally {
            el.saveJpeg.disabled = false;
        }
    });


    // Block page scrolling behind the modal, but preserve scrolling inside the modal's
    // own vertically scrollable views. Countries uses a single scroll container so the
    // pointer/wheel behaviour is consistent and the scrollbar is easy to grab.
    overlay.addEventListener('wheel', (e) => {
        const path = e.composedPath();
        if (path.includes(countryList) || path.includes(el.locationTable.querySelector('.country-scroll'))) return;
        if (!path.includes(el.jpegDialog) && !path.includes(el.actBody) && !path.includes(el.countryScroll) &&
            !path.includes(el.rivalsScroll) && !path.includes(el.teamsScroll) && !path.includes(el.countryMethodDialog)) e.preventDefault();
    }, { passive: false });

    const onKeyDown = (e) => {
        if (el.jpegDialog.open) return;
        if (e.key == 'Escape' && !el.actionMenu.hidden) {
            e.stopPropagation();
            closeMenu();
            return;
        }
        if (el.locationView.open) {
            if (e.key !== 'Escape') return;
            e.preventDefault();
            e.stopPropagation();
            if (picker.open) {
                picker.open = false;
                pickerSummary.focus();
            } else el.locationView.close();
            return;
        }
        if (e.key == 'Escape' && !el.countryMethodOverlay.hidden) {
            e.stopPropagation();
            closeCountryMethod();
        } else if (e.key == 'Escape') {
            e.stopPropagation();
            close();
        }
    };
    document.addEventListener('keydown', onKeyDown, true);

    function close() {
        document.removeEventListener('keydown', onKeyDown, true);
        clearTimeout(fallbackTimer);
        nickObserver.disconnect();
        syncListeners.delete(onSync);
        if (view.chart) {
            view.chart.remove();
            view.chart = null;
        }
        if (view.teamChart) {
            view.teamChart.remove();
            view.teamChart = null;
        }
        if (view.avatar) {
            view.avatar.destroy();
            view.avatar = null;
        }
        host.remove();
        if (activeModal === api) activeModal = null;
    }

    const api = { close, reload: load, path: location.pathname };
    activeModal = api;

    requestAnimationFrame(() => {
        overlay.classList.add('open');
        if (view.tab != 'progress' || !canAnimate()) return;
        el.progressView.querySelectorAll('.cards .card').forEach((card, index) => {
            card.animate([
                { opacity: 0, transform: 'translateY(4cqw) scale(.955)', easing: easeOut },
                { opacity: 1, transform: 'translateY(-.2cqw)', offset: .8, easing: easeOut },
                { opacity: 1, transform: 'none' },
            ], { duration: 385, delay: 165 + index * 65, fill: 'backwards' });
        });
    });
    el.close.focus();

    // Reserve room for the flag. Measure the actual rendered glyphs, including
    // uppercase expansion and emoji, once the Progress page has a layout.
    const fitNick = () => {
        const unit = el.stage.clientWidth / 100;
        if (!unit || !el.nick.offsetWidth) return;
        const setSize = size => el.nick.style.setProperty('--nick-size', size + 'cqw');
        el.nick.classList.remove('multiline');
        setSize(8.4);
        const size = 8.4 * (49.5 * unit) / el.nick.offsetWidth;
        if (size >= 3.5) {
            setSize(Math.min(size, 8.4));
            return;
        }
        // Prefer two legible lines to a tiny single line. Native wrapping keeps
        // emoji sequences together and handles names without any spaces.
        el.nick.classList.add('multiline');
        let low = 0, high = 3.8;
        for (let i = 0; i < 8; i++) {
            const mid = (low + high) / 2;
            setSize(mid);
            if (el.nick.offsetHeight <= (2.2 * mid + .4) * unit + 1 &&
                el.nick.scrollWidth <= el.nick.clientWidth + 1) low = mid;
            else high = mid;
        }
        setSize(low);
    };
    const nickObserver = new ResizeObserver(fitNick);

    // Nickname, flag and avatar of the signed-in player
    const loadIdentity = profile => {
        if (! host.isConnected) return;

        const user = profileUser(profile) || {};
        const nick = playerNickFor(profile) || 'Player';
        el.nick.textContent = nick;
        el.nick.title = nick;
        nickObserver.observe(el.nick.parentElement);
        fitNick();
        document.fonts.ready.then(fitNick);
        view.nick = nick;
        updateDownload();
        updateRail();

        const code = countryCodeForProfile(profile);
        if (code) {
            const flag = document.createElement('img');
            flag.alt = code;
            flag.src = `https://www.geoguessr.com/static/flags/${code}.svg`;
            flag.addEventListener('error', () => { el.flag.textContent = flagForCountryCode(code); });
            el.flag.append(flag);
        }

        // Use the profile image when the animated canvas is unavailable.
        const picture = user.avatar && user.avatar.fullBodyPath || user.fullBodyPin;
        if (typeof picture == 'string' && picture) {
            // Give the live frame priority so the larger still image doesn't flash first.
            el.avatarImg.addEventListener('load', () => {
                if (host.isConnected && !el.avatar.classList.contains('live')) {
                    fallbackTimer = setTimeout(showStaticAvatar, 1500);
                }
            }, { once: true });
            el.avatarImg.src = /^https?:/.test(picture) ? picture : `https://www.geoguessr.com/images/plain/${picture}`;
        }
    };

    view.avatar = startProfileMirror(
        el.avatar,
        () => {
            clearTimeout(fallbackTimer);
            el.avatar.classList.add('live');
            revealAvatar();
        },
        () => {
            el.avatar.classList.remove('live');
            showStaticAvatar();
        }
    );

    updateStatus();
    load();
    maybeSync(MODAL_SYNC_INTERVAL_MS);
};

// Another tab finished updating the shared database
syncChannel.onmessage = (event) => {
    if (activeModal && (event.data == 'synced' || event.data == 'syncing')) activeModal.reload();
};

/* ------------------------------------------------------------------ *
 *  Profile page integration: the button
 * ------------------------------------------------------------------ */

const BUTTON_GRADIENT = (alpha) =>
    `linear-gradient(oklch(0.806396 0.103763 288.819 / ${alpha}) 0%, oklch(0.66903 0.139642 286.276 / ${alpha}) 100%)`;
const BUTTON_SHADOW =
    'rgba(0, 0, 0, 0.25) 0px 3.3px 13.5px 0px, ' +
    'oklch(0.999994 0.0000497986 none / 0.2) 0px 0.75px 0px 0px inset, ' +
    'rgba(0, 0, 0, 0.3) 0px -1.5px 0px 0px inset';
const BUTTON_SHADOW_PRESSED =
    'rgba(0, 0, 0, 0.2) 0px 1.5px 6px 0px, ' +
    'oklch(0.999994 0.0000497986 none / 0.15) 0px 0.75px 0px 0px inset, ' +
    'rgba(0, 0, 0, 0.3) 0px -0.75px 0px 0px inset';

// Styled to match GeoGuessr's own secondary buttons
const makeButton = () => {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.ratingModalButton = '';
    Object.assign(button.style, {
        position: 'relative',
        display: 'flex',
        flexShrink: '0',
        alignItems: 'center',
        justifyContent: 'center',
        columnGap: '6px',
        rowGap: '6px',
        boxSizing: 'border-box',
        height: '31px',
        minHeight: '28.002px',
        minWidth: '28.002px',
        margin: '0',
        padding: '3px 12px 4.5px',
        border: 'none',
        borderRadius: '28.002px',
        backgroundColor: 'rgba(0, 0, 0, 0)',
        backgroundImage: BUTTON_GRADIENT(0.2),
        backdropFilter: 'blur(4.5px)',
        boxShadow: BUTTON_SHADOW,
        color: 'oklch(0.999994 0.0000497986 none)',
        fontFamily: 'GeoGuessr, sans-serif',
        fontSize: '12px',
        fontStyle: 'italic',
        fontWeight: '700',
        lineHeight: '18px',
        textAlign: 'center',
        textTransform: 'uppercase',
        whiteSpace: 'nowrap',
        userSelect: 'none',
        cursor: 'pointer',
        outline: '1.5px solid rgba(0, 0, 0, 0)',
        outlineOffset: '1.5px',
        transitionProperty: 'translate, box-shadow, background-image',
        transitionDuration: '0.3s',
        transitionTimingFunction: 'cubic-bezier(0.215, 0.61, 0.355, 1)',
    });
    button.style.setProperty('-webkit-font-smoothing', 'antialiased');

    button.addEventListener('mouseenter', () => { button.style.backgroundImage = BUTTON_GRADIENT(0.3); });
    button.addEventListener('mouseleave', () => {
        button.style.backgroundImage = BUTTON_GRADIENT(0.2);
        button.style.translate = '';
        button.style.boxShadow = BUTTON_SHADOW;
    });
    button.addEventListener('mousedown', () => {
        button.style.translate = '0 1.5px';
        button.style.boxShadow = BUTTON_SHADOW_PRESSED;
    });
    button.addEventListener('mouseup', () => {
        button.style.translate = '';
        button.style.boxShadow = BUTTON_SHADOW;
    });
    button.addEventListener('focus', () => {
        if (button.matches(':focus-visible')) button.style.outlineColor = 'oklch(0.999994 0.0000497986 none / 0.8)';
    });
    button.addEventListener('blur', () => { button.style.outlineColor = 'rgba(0, 0, 0, 0)'; });

    const buttonLabel = document.createElement('span');
    buttonLabel.textContent = 'STATS';
    Object.assign(buttonLabel.style, {
        textShadow: '0 1px 0 rgba(0, 0, 0, 0.55), 0 2px 2px rgba(0, 0, 0, 0.28)',
        filter: 'drop-shadow(0 1px 0 rgba(0, 0, 0, 0.12))',
        WebkitTextStroke: '0.55px rgba(0, 0, 0, 0.55)',
        paintOrder: 'stroke fill',
    });
    button.append(buttonLabel);
    return button;
};

let graphButton = null;

const runOnProfilePage = () => {
    // some styles are loaded later
    if (! cn('profile-v2', '_buttons')) return;
    const buttonContainer = document.querySelector(`.${cn('profile-v2', '_buttons')}`);
    if (! buttonContainer) return;
    if (graphButton && buttonContainer.contains(graphButton)) return;   // already in place

    if (graphButton) graphButton.remove();
    graphButton = makeButton();
    buttonContainer.insertAdjacentElement('afterbegin', graphButton);
    graphButton.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        try {
            openModal();
        } catch (e) {
            console.error('[GeoGuessr Advanced Statistics] failed to open', e);
        }
    });
};

let lastSyncedPath = null;
const run = () => {
    if (location.pathname != lastSyncedPath) {
        lastSyncedPath = location.pathname;
        // A finished duel (summary page) or the profile page: look for new games shortly after
        if (/^\/(..\/)?(duels\/[^/]+\/summary|me\/profile)/.test(location.pathname)) {
            setTimeout(() => maybeSync(FOCUS_SYNC_INTERVAL_MS), 4000);
        }
    }
    if (location.pathname.match(/^\/(..\/)?me\/profile$/)) {
        scanStyles().then(() => runOnProfilePage()).catch(error => {
            console.error('[GeoGuessr Advanced Statistics] style scan failed', error);
        });
    } else {
        graphButton = null;
        closeModalIfNavigated();
    }
};
new MutationObserver(run).observe(document.body, { subtree: true, childList: true });
run();

// Keep the history up to date in the background (never in two tabs at once)
setTimeout(() => maybeSync(AUTO_SYNC_INTERVAL_MS), 5000);
setInterval(() => maybeSync(AUTO_SYNC_INTERVAL_MS), 5 * 60 * 1000);
// Coming back to the tab (e.g. after playing a game) checks for new games
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState == 'visible') maybeSync(FOCUS_SYNC_INTERVAL_MS);
});
window.addEventListener('focus', () => maybeSync(FOCUS_SYNC_INTERVAL_MS));

})();
