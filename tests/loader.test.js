const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openStats, game, waitFor } = require('./stats');

const duel = {
    rounds: [{ roundNumber: 1, panorama: { lat: 1, lng: 2, panoId: 'original', countryCode: 'br' } }],
    teams: [{ players: [{ playerId: 'me', guesses: [{ roundNumber: 1, score: 321 }] }] }],
};

async function showLoader(stats) {
    stats.$('[data-el=openLocation]').click();
    await waitFor(() => stats.$('[data-el=locationLoader] button'));
    const button = stats.$('[data-el=locationLoader] button');
    assert.ok(button);
    return button;
}

test('Load locations only requests unprocessed games and exposes results when complete', async t => {
    const stats = await openStats(t, {
        games: [game(), game({ gameId: 'done', locationRounds: [] })], duels: { game: duel },
    });
    const button = await showLoader(stats);
    assert.equal(button.textContent, 'Load locations');
    assert.match(button.parentElement.textContent, /1 duel available to download/);
    button.click();
    await waitFor(() => !stats.$('[data-el=locationResults]').hidden);
    assert.match(stats.$('[data-el=locationTable]').textContent, /321/);
    assert.deepEqual(stats.requests.filter(r => r.includes('/duels/')), ['https://game-server.geoguessr.com/api/duels/game']);
});

test('Pause retains completed work across reload, including a duel without guesses', async t => {
    const stats = await openStats(t, {
        games: [game({ gameId: 'old', time: new Date(2023, 0) }), game()],
        duels: { old: { ...duel, teams: [{ players: [{ playerId: 'me', guesses: [] }] }] }, game: duel },
    });
    (await showLoader(stats)).click();
    const button = () => stats.$('[data-el=locationLoader] button');
    await waitFor(() => stats.requests.some(r => r.endsWith('/duels/old')));
    const bar = () => stats.$('[data-el=locationLoader] progress');
    assert.equal(bar()?.max, 2);
    assert.equal(bar().value, 0);
    assert.equal(button().textContent, 'Pause');
    button().click();
    await waitFor(() => button().textContent === 'Resume' && !button().disabled);
    assert.match(stats.$('[data-el=locationLoader]').textContent, /1 \/ 2/);
    assert.equal(stats.$('[data-el=locationResults]').hidden, true);

    assert.equal(bar().value, 1);
    const next = await openStats(t, { indexedDB: stats.indexedDB, duels: { game: duel },
        setup: w => Object.assign(w.localStorage, stats.window.localStorage) });
    const resume = await showLoader(next);
    assert.equal(resume.textContent, 'Resume');
    assert.equal(next.$('progress').value, 1);
    resume.click();
    await waitFor(() => !next.$('[data-el=locationResults]').hidden);
    assert.equal(next.requests.some(r => r.endsWith('/duels/old')), false);
    assert.match(next.$('[data-el=locationTable]').textContent, /321/);
});

test('An unavailable duel keeps results locked until retry succeeds', async t => {
    const duels = { old: duel };
    const stats = await openStats(t, {
        games: [game({ gameId: 'old', time: new Date(2023, 0) }), game({ gameMode: 'NmpzDuels' })],
        duels,
    });
    (await showLoader(stats)).click();
    const button = () => stats.$('[data-el=locationLoader] button');
    await waitFor(() => button().textContent === 'Retry');
    assert.match(stats.$('[data-el=locationLoader]').textContent, /1 \/ 2/);
    assert.equal(stats.$('[data-el=locationResults]').hidden, true);
    assert.equal(stats.$('progress').value, 1);
    duels.game = duel;
    button().click();
    await waitFor(() => !stats.$('[data-el=locationResults]').hidden);
    assert.equal(stats.requests.filter(r => r.endsWith('/duels/old')).length, 1);
    assert.equal(stats.requests.filter(r => r.endsWith('/duels/game')).length, 2);
});

test('Missing guesses in an incomplete replay require a retry, unlike an explicit empty list', async t => {
    const incomplete = { ...duel, teams: [{ players: [{ playerId: 'me' }] }] };
    const stats = await openStats(t, { games: [game()], duels: { game: incomplete } });
    (await showLoader(stats)).click();
    await waitFor(() => !stats.$('[data-el=locationResults]').hidden ||
        stats.$('[data-el=locationLoader] button')?.textContent === 'Retry');
    assert.equal(stats.$('[data-el=locationResults]').hidden, true);
});

test('Reopening Locations during a download keeps the last completed count', async t => {
    const stats = await openStats(t, {
        games: [game({ gameId: 'old', time: new Date(2023, 0) }), game()],
        duels: { old: duel, game: duel },
    });
    (await showLoader(stats)).click();
    const progress = () => stats.$('[data-el=locationLoader]').textContent;
    await waitFor(() => progress().includes('1 / 2'));
    stats.$('[data-el=locationClose]').click();
    stats.$('[data-el=openLocation]').click();
    const count = progress();
    await waitFor(() => !stats.$('[data-el=locationResults]').hidden);
    assert.match(count, /1 \/ 2/);
});
