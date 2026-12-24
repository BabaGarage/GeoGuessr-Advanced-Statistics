const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openStats, game, waitFor } = require('./stats');

const point = { lat: 0, lng: -39, panoId: 'UjV0vIUtL-9Ge5n9MGQzbw', heading: 209, pitch: 0, zoom: 0 };
const round = { ...point, score: 100, countryCode: 'BR', roundNumber: 1 };

async function download(t, games) {
    let file, filename;
    const { $ } = await openStats(t, { games, setup(window) {
        window.Blob = Blob;
        window.URL.createObjectURL = blob => { file = blob; return 'blob:locations'; };
        window.HTMLAnchorElement.prototype.click = function () { filename = this.download; };
    } });
    $('[data-view=location]').click();
    await waitFor(() => $('[data-el=locationTable] tbody tr'));
    const button = $('[data-el=locationExport] button');
    assert.ok(button, 'Export JSON action is available');
    button.click();
    assert.match(filename, /\.json$/);
    return JSON.parse(await file.text()).customCoordinates;
}

test('Export JSON preserves pinned Street View and zero values without tags or game data', async t => {
    const points = await download(t, [game({ locationRounds: [round] })]);
    assert.deepEqual(points, [point]);
});

test('Only pinned locations export, keeping the worst view and breaking ties by latest game', async t => {
    const other = { ...point, panoId: 'YukGKVeHvpvWn6Ikm3Eh5w' };
    const points = await download(t, [
        game({ time: new Date('2024-01-02'), locationRounds: [round, { ...round, ...other, roundNumber: 2 }] }),
        game({ gameId: 'older', time: new Date('2024-01-01'), locationRounds: [{ ...round, heading: 150 }] }),
        game({ gameId: 'newer', time: new Date('2024-01-03'), locationRounds: [
            { ...round, heading: 123, score: 101 }, { ...round, roundNumber: 2, panoId: null },
        ] }),
    ]);
    assert.deepEqual(points, [point, other]);
});
