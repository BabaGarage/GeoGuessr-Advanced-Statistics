const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openStats, game, waitFor } = require('./stats');

const point = { lat: 1, lng: 2, heading: 120, pitch: 0, zoom: 1, countryCode: 'BR', score: 1000, panoId: 'original' };

test('Export uses the complete filtered selection across pages, sorts and modes', async t => {
    const ratings = { modeRatingBefore: 890, modeRatingAfter: 920 };
    const games = Array.from({ length: 52 }, (_, i) => game({
        ...ratings, gameId: String(i), time: new Date(2025, 0, 52 - i),
        gameMode: i === 51 ? 'NmpzDuels' : 'StandardDuels',
        locationRounds: [i === 0 ? { ...point, score: 0, heading: 45 }
            : i === 51 ? point : { ...point, panoId: 'other' + i }],
    }));
    let file;
    const { $, window } = await openStats(t, { games, setup(w) {
        w.Blob = Blob;
        w.URL.createObjectURL = blob => { file = blob; return 'blob:locations'; };
        w.HTMLAnchorElement.prototype.click = () => {};
    } });
    $('[data-view=location]').click();
    const bar = await waitFor(() => $('[data-el=locationExport] button')?.parentElement);
    const download = async () => {
        file = null;
        bar.querySelector('button').click();
        return JSON.parse(await file.text()).customCoordinates;
    };
    assert.match(bar.textContent, /52 rounds · 51 unique locations/);
    const first = await download();
    assert.equal(first.length, 51);
    assert.equal(first.find(p => p.panoId === 'original').heading, 45);
    $('[data-el=locationTable] [aria-label="Next page"]').click();
    assert.deepEqual(await download(), first);
    $('[data-el=locationTable] [data-sort=score]').click();
    assert.deepEqual(await download(), first);
    const min = $('[aria-label="Minimum score"]');
    min.value = 1;
    min.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.match(bar.textContent, /51 rounds · 51 unique locations/);
    assert.equal((await download()).find(p => p.panoId === 'original').heading, 120);
    $('[data-el=locationModes] [data-mode=NmpzDuels]').click();
    assert.match(bar.textContent, /1 round · 1 unique location\b/);
    assert.equal((await download()).length, 1);
});

test('Unpinned rounds are counted separately and cannot be downloaded', async t => {
    const { $ } = await openStats(t, { games: [game({ locationRounds: [{ ...point, panoId: null }] })] });
    $('[data-view=location]').click();
    const button = await waitFor(() => $('[data-el=locationExport] button'));
    assert.match(button.parentElement.textContent, /1 round · 0 unique locations · 1 without panorama ID/);
    assert.ok(button.disabled);
});
