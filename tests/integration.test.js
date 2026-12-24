const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openStats, game, waitFor } = require('./stats');

test('An old duel becomes a pinned map after loading and reopening STATS', async t => {
    const panorama = { lat: -9.589923994270666, lng: -39.90992588136694, heading: 209, pitch: 15, zoom: 0 };
    const panoId = 'UjV0vIUtL-9Ge5n9MGQzbw';
    const duel = {
        rounds: [{ roundNumber: 1, panorama: { ...panorama, countryCode: 'br', panoId: Buffer.from(panoId).toString('hex') } }],
        teams: [{ players: [{ playerId: 'me', guesses: [{ roundNumber: 1, score: 4277 }] }] }],
    };
    const first = await openStats(t, { games: [game()], duels: { game: duel } });
    first.$('[data-view=location]').click();
    (await waitFor(() => first.$('[data-el=locationLoader] button'))).click();
    await waitFor(() => !first.$('[data-el=locationResults]').hidden);

    let file;
    const { $, root } = await openStats(t, { indexedDB: first.indexedDB, setup(w) {
        w.Blob = Blob;
        w.URL.createObjectURL = blob => { file = blob; return 'blob:map'; };
        w.HTMLAnchorElement.prototype.click = () => {};
    } });
    $('[data-view=location]').click();
    const link = await waitFor(() => $('[data-el=locationTable] a'));
    assert.equal(new URL(link.href).searchParams.get('pano'), panoId);
    $('[data-el=locationExport] button').click();
    assert.deepEqual(JSON.parse(await file.text()).customCoordinates, [{ ...panorama, panoId }]);

    for (const tab of ['teams', 'rivals', 'countries', 'activity', 'history', 'progress', 'location']) {
        $('[data-view=' + tab + ']').click();
        const pages = root.querySelectorAll('.page:not([hidden])');
        assert.equal(pages.length, 1);
        assert.equal(pages[0].dataset.el, (tab === 'countries' ? 'country' : tab) + 'View');
    }
});

test('A 10,000-round history limits rendered rows and filters across games', async t => {
    const games = Array.from({ length: 1000 }, (_, i) => game({
        gameId: String(i),
        locationRounds: Array.from({ length: 10 }, (_, j) => ({
            roundNumber: j + 1, score: j * 500, countryCode: 'BR', lat: 1, lng: 2, panoId: i + '-' + j,
        })),
    }));
    const { $, root, window } = await openStats(t, { games });
    $('[data-view=location]').click();
    await waitFor(() => $('[data-el=locationTable] tbody tr'));
    assert.equal(root.querySelectorAll('[data-el=locationTable] tbody tr').length, 50);
    assert.match($('[data-el=locationExport]').textContent, /10000 rounds/);
    const max = $('[aria-label="Maximum score"]');
    max.value = 0;
    max.dispatchEvent(new window.Event('input'));
    assert.match($('[data-el=locationExport]').textContent, /1000 rounds · 1000 unique locations/);
});

test('An empty history offers no export or history download', async t => {
    const { $ } = await openStats(t);
    $('[data-view=location]').click();
    await waitFor(() => $('[data-el=locationResults]').hidden === false);
    assert.ok($('[data-el=locationExport] button')?.disabled);
    assert.ok($('[data-el=locationLoader]').hidden);
});
