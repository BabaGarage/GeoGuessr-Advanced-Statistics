const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openStats, game, waitFor } = require('./stats');

const games = [
    game({ modeRatingBefore: 890, modeRatingAfter: 920, locationRounds: [{ countryCode: 'BR', score: 0 }, { countryCode: 'CA', score: 5000 }] }),
    game({ modeRatingBefore: 890, modeRatingAfter: 920, gameId: 'n', gameMode: 'NmpzDuels', locationRounds: [
        { countryCode: 'BR', score: 1500 }, { countryCode: 'ID', score: 2000 }, { countryCode: 'CA', score: 2200 },
    ] }),
];

async function filters(t, options) {
    const { $, window, root } = await openStats(t, { games, ...options });
    $('[data-el=openLocation]').click();
    await waitFor(() => $('[data-el=locationTable] tbody tr'));
    const control = label => $(`[data-el=locationFilters] [aria-label="${label}"]`);
    const enter = (label, value) => {
        const input = control(label);
        input.value = value;
        input.dispatchEvent(new window.Event('input', { bubbles: true }));
    };
    const count = () => root.querySelectorAll('[data-el=locationTable] tbody tr td:nth-child(2)').length;
    return { $, window, control, enter, count };
}

test('Two numeric fields without sliders apply inclusive scores alongside the Locations mode', async t => {
    const { $, enter, control, count } = await filters(t);
    assert.equal(count(), 5);
    enter('Maximum score', 2000);
    assert.equal($('[data-el=locationFilters] input[type=range]'), null);
    assert.equal(control('Maximum score').type, 'number');
    assert.equal(control('Minimum score').type, 'number');
    assert.equal(count(), 3);
    enter('Minimum score', 1500);
    assert.equal(control('Minimum score').value, '1500');
    assert.equal(count(), 2);
    $('[data-el=locationModes] [data-mode=StandardDuels]').click();
    assert.equal(count(), 0);
    enter('Maximum score', 5000);
    assert.equal(count(), 1);
});

test('Country picker searches names and counts by mode and score before country selection', async t => {
    const { $, enter, count } = await filters(t);
    $('[data-el=locationFilters] summary').click();
    const country = code => $(`[data-el=locationFilters] [value="${code}"]`).closest('label');
    assert.match(country('BR').textContent, /Brazil\s*2/);
    assert.ok(country('BR').querySelector('img'));
    enter('Search countries', 'bra');
    assert.equal(country('ID').hidden, true);
    country('BR').click();
    enter('Search countries', '');
    country('ID').click();
    assert.equal(count(), 3);
    $('[data-el=locationModes] [data-mode=NmpzDuels]').click();
    assert.equal(count(), 2);
    assert.match(country('BR').textContent, /Brazil\s*1/);
    enter('Maximum score', 1600);
    assert.match(country('ID').textContent, /Indonesia\s*0/);
    assert.equal(count(), 1);
});

test('Locations preferences persist per player and reset leaves the Locations mode intact', async t => {
    const original = await filters(t);
    original.enter('Minimum score', 500);
    original.$('[data-el=locationFilters] summary').click();
    original.$('[data-el=locationFilters] [value=BR]').click();
    const setup = window => Object.assign(window.localStorage, original.window.localStorage);
    const mine = await filters(t, { setup });
    assert.equal(mine.count(), 1);
    mine.$('[data-el=locationModes] [data-mode=NmpzDuels]').click();
    mine.$('[data-el=locationFilters] button').click();
    assert.equal(mine.count(), 3);
    assert.equal(mine.control('Minimum score').value, '0');
    const other = await filters(t, { setup, userId: 'other' });
    assert.equal(other.count(), 5);
});

test('Locations and the underlying statistics keep independent game modes', async t => {
    const { $, count } = await filters(t);
    $('[data-el=locationModes] [data-mode=NmpzDuels]').click();
    assert.equal(count(), 3);
    assert.equal($('[data-el=modes] .active').dataset.mode, 'overall');
    $('[data-el=locationClose]').click();
    $('[data-el=modes] [data-mode=StandardDuels]').click();
    $('[data-el=openLocation]').click();
    assert.equal($('[data-el=locationModes] .active').dataset.mode, 'NmpzDuels');
    assert.equal(count(), 3);
    $('[data-el=locationModes] [data-mode=overall]').click();
    assert.equal(count(), 5);
    assert.equal($('[data-el=modes] .active').dataset.mode, 'StandardDuels');
});
