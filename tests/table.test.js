const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openStats, game, waitFor } = require('./stats');

const show = async (t, games) => {
    const { $ } = await openStats(t, { games: games.map(g => ({ ...g, modeRatingBefore: 900, modeRatingAfter: 920 })) });
    $('[data-el=openLocation]').click();
    await waitFor(() => $('[data-el=locationTable] tbody tr'));
    return $('[data-el=locationTable]');
};

test('The Locations table lists latest duels first and opens the original Street View camera', async t => {
    const table = await show(t, [
        game({ time: new Date(2023, 10, 4), locationRounds: [{ countryCode: 'CA', score: 100 }] }),
        game({ gameId: 'new', time: new Date(2024, 1, 23), locationRounds: [{ countryCode: 'BR', score: 4277, damageDealt: 371, damageTaken: 0,
            lat: -9.589923994270666, lng: -39.90992588136694, panoId: 'UjV0vIUtL-9Ge5n9MGQzbw', heading: 209, pitch: 15 }] }),
    ]);
    const [br, ca] = table.querySelectorAll('tbody tr');
    assert.deepEqual([...br.cells].slice(0, 4).map(c => c.textContent.trim()), ['Brazil','4277','371','0']);
    const link = br.querySelector('a');
    assert.equal(link.target, '_blank');
    assert.match(link.getAttribute('aria-label'), /Street View.*Brazil/i);
    assert.match(ca.title, /unavailable/i);
    const url = new URL(link.href);
    assert.equal(url.origin, 'https://www.google.com');
    assert.deepEqual(Object.fromEntries(url.searchParams), {
        api: '1', map_action: 'pano', pano: 'UjV0vIUtL-9Ge5n9MGQzbw',
        viewpoint: '-9.589923994270666,-39.90992588136694', heading: '209', pitch: '15',
    });
    assert.match(table.querySelector('th:last-child').textContent, /Date/);
    assert.doesNotMatch(table.querySelector('thead').textContent, /Street View/);
    assert.match(br.cells[4].textContent, /2024/);
    assert.match(ca.cells[4].textContent, /2023/);
    table.querySelector('th:last-child button').click();
    assert.equal(table.querySelector('tbody tr').cells[0].textContent.trim(), 'Canada');
    assert.equal(ca.querySelector('a'), null);
});

test('Country and numeric headers toggle the ordering and keep duplicate visits', async t => {
    const table = await show(t, [game({ locationRounds: [
        { countryCode: 'BR', score: 90, damageDealt: 0, damageTaken: 100, panoId: 'same' },
        { countryCode: 'AR', score: 100, damageDealt: 50, damageTaken: 0, panoId: 'same' },
    ] })]);
    const first = () => table.querySelector('tbody tr').cells[0].textContent;
    for (const [index, asc] of ['Argentina', 'Brazil', 'Brazil', 'Argentina'].entries()) {
        const sort = () => table.querySelectorAll('th button')[index].click();
        sort();
        assert.equal(first(), asc);
        sort();
        assert.notEqual(first(), asc);
    }
});

test('Paging handles 50, 51 and hundreds of rows and resets after changing mode', async t => {
    const rounds = count => Array.from({ length: count }, (_, score) => ({ score, countryCode: 'BR' }));
    const table = await show(t, [
        game({ locationRounds: rounds(51) }),
        game({ gameId: 'n', gameMode: 'NoMoveDuels', locationRounds: rounds(50) }),
        game({ gameId: 'p', gameMode: 'NmpzDuels', locationRounds: rounds(100) }),
    ]);
    const count = () => table.querySelectorAll('tbody tr').length;
    const next = () => table.querySelector('[aria-label="Next page"]');
    const mode = name => table.getRootNode().querySelector('[data-el=locationModes] [data-mode=' + name + ']').click();
    assert.equal(count(), 50);
    for (let i = 0; i < 4; i++) next().click();
    assert.equal(count(), 1);
    assert.ok(next().disabled);
    mode('StandardDuels');
    assert.equal(count(), 50);
    next().click();
    assert.equal(count(), 1);
    table.querySelector('[aria-label="Previous page"]').click();
    assert.equal(count(), 50);
    mode('NoMoveDuels');
    assert.equal(count(), 50);
    assert.ok(next().disabled);
});

test('No matching rounds has an explicit empty state', async t => {
    const table = await show(t, [game({ locationRounds: [] })]);
    assert.match(table.textContent, /No matching rounds/);
});
