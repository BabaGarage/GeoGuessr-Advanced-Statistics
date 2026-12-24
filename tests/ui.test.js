const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openStats, game, waitFor } = require('./stats');

async function location(t) {
    const stats = await openStats(t, { games: [game({ locationRounds: [{ countryCode: 'BR', score: 100 }] })] });
    stats.$('[data-el=openLocation]').click();
    await waitFor(() => stats.$('[data-el=locationTable] tbody td'));
    return stats;
}

test('The Locations dialog permits wheel scrolling on table and country options while keeping the backdrop locked', async t => {
    const { $, window } = await location(t);
    const wheel = selector => $(selector).dispatchEvent(new window.WheelEvent('wheel', {
        deltaY: 100, bubbles: true, cancelable: true, composed: true,
    }));
    assert.equal(wheel('[data-el=openLocation]'), false);
    assert.equal(wheel('[data-el=locationTable] tbody td'), true);
    $('[data-el=locationFilters] summary').click();
    assert.equal(wheel('[data-el=locationFilters] details label'), true);
});

test('Escape dismisses the country picker before closing STATS', async t => {
    const { $, window, root } = await location(t);
    const summary = $('[data-el=locationFilters] summary');
    summary.click();
    $('[aria-label="Search countries"]').focus();
    const escape = () => root.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: 'Escape', bubbles: true, composed: true,
    }));
    escape();
    assert.equal(root.host.isConnected, true);
    assert.equal(summary.parentElement.open, false);
    assert.equal(root.activeElement, summary);
    escape();
    assert.equal($('[data-el=locationView]').open, false);
    assert.equal(root.host.isConnected, true);
    escape();
    assert.equal(root.host.isConnected, false);
});
