const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openStats, waitFor, game } = require('./stats');

const duel = {
    rounds: [{ roundNumber: 1, panorama: { lat: 1, lng: 2, panoId: 'original', countryCode: 'br' } }],
    teams: [{ players: [{
        playerId: 'me', guesses: [{ roundNumber: 1, score: 321 }],
        progressChange: { rankedSystemProgress: { ratingBefore: 980, ratingAfter: 990 } },
    }] }],
};
const entry = (gameId, gameMode = 'Duels') => ({
    type: 6, time: new Date().toISOString(),
    payload: JSON.stringify({ gameMode, gameId, competitiveGameMode: 'StandardDuels' }),
});

test('Fresh solo rounds appear once from the ordinary feed and survive a second sync', async t => {
    const feed = { entries: [entry('new'), entry('team', 'TeamDuels')] };
    const duels = { new: duel, team: duel };
    const first = await openStats(t, { feed, duels });
    const check = async ({ $ }) => {
        $('[data-view=location]').click();
        await waitFor(() => $('[data-el=locationTable] tr') || $('[data-el=locationLoader] button'));
        assert.equal($('[data-el=locationResults]').hidden, false);
        const body = $('[data-el=locationTable] tbody');
        assert.equal(body.rows.length, 1);
        assert.equal(body.rows[0].cells[1].textContent, '321');
    };
    await check(first);
    const second = await openStats(t, { feed, duels, indexedDB: first.indexedDB });
    await check(second);
    assert.equal(first.requests.concat(second.requests).filter(url => url.endsWith('/duels/new')).length, 1);
});

test('Refresh locks the visible export through a failed sync until a successful retry', async t => {
    const feed = { entries: [] };
    const { $, window } = await openStats(t, { games: [game({ locationRounds: [] })], feed, duels: { new: duel } });
    $('[data-view=location]').click();
    await waitFor(() => $('[data-el=locationTable] tr'));
    const refresh = $('[data-el=refresh]');
    const fetch = window.fetch;
    window.fetch = url => url.includes('/feed/') ? Promise.resolve({ ok: false, status: 403 }) : fetch(url);
    refresh.click();
    assert.equal($('[data-el=locationResults]').hidden, true);
    await waitFor(() => !refresh.disabled);
    assert.equal($('[data-el=locationResults]').hidden, true);
    window.fetch = fetch;
    feed.entries.push(entry('new'));
    refresh.click();
    await waitFor(() => !$('[data-el=locationResults]').hidden);
    assert.match($('[data-el=locationTable]').textContent, /321/);
});

test('An opponent refresh also recovers a missing location with no additional request', async t => {
    const { $, requests } = await openStats(t, {
        games: [game({ opponentsFetched: false })], duels: { game: duel },
    });
    $('[data-view=location]').click();
    await waitFor(() => $('[data-el=locationTable] tr') || $('[data-el=locationLoader] button'));
    assert.match($('[data-el=locationTable]').textContent, /321/);
    assert.equal(requests.filter(url => url.endsWith('/duels/game')).length, 1);
});

test('A single truncated duel keeps the page pending and retry reuses its other games', async t => {
    const feed = { entries: [] };
    const { $, requests, window } = await openStats(t, { feed, duels: { good: duel, broken: duel } });
    $('[data-view=location]').click();
    await waitFor(() => $('[data-el=locationTable] tr'));
    feed.entries.push(entry('broken'), entry('good'));
    const fetch = window.fetch;
    window.fetch = url => url.endsWith('/broken')
        ? Promise.resolve({ ok: true, json: async () => { throw new SyntaxError('Truncated JSON'); } })
        : fetch(url);
    const refresh = $('[data-el=refresh]');
    refresh.click();
    await waitFor(() => !refresh.disabled);
    await waitFor(() => $('[data-el=locationLoader]').textContent.includes('Refresh') ||
        !$('[data-el=locationResults]').hidden);
    assert.equal($('[data-el=locationResults]').hidden, true);

    window.fetch = fetch;
    refresh.click();
    await waitFor(() => !$('[data-el=locationResults]').hidden);
    assert.equal($('[data-el=locationTable] tbody').rows.length, 2);
    assert.equal(requests.filter(url => url.endsWith('/good')).length, 1);
});

test('A second tab sees pending history and reloads the completed snapshot on synced', async t => {
    let channel;
    const observer = await openStats(t, {
        games: [game({ locationRounds: [] })],
        setup(window) {
            window.BroadcastChannel = class extends window.BroadcastChannel {
                constructor() { super(); channel = this; }
            };
        },
    });
    const owner = await openStats(t, {
        indexedDB: observer.indexedDB,
        setup(window) {
            window.BroadcastChannel = class extends window.BroadcastChannel {
                postMessage(data) {
                    super.postMessage(data);
                    channel.onmessage({ data });
                }
            };
        },
    });
    const { $ } = observer;
    $('[data-view=location]').click();
    await waitFor(() => $('[data-el=locationTable] tr'));

    let release;
    const fetch = owner.window.fetch;
    owner.window.fetch = url => url.includes('/feed/') ? new Promise(resolve => {
        release = () => resolve(fetch(url));
    }) : fetch(url);
    owner.$('[data-el=refresh]').click();
    await waitFor(() => release);
    await waitFor(() => $('[data-el=locationResults]').hidden);
    release();
    await waitFor(() => !owner.$('[data-el=refresh]').disabled);
    await waitFor(() => !$('[data-el=locationResults]').hidden);
});
