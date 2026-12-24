const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openStats, game, waitFor } = require('./stats');

test('Locations opens from More actions and hides results for unprocessed rated games', async t => {
    const { $ } = await openStats(t, { games: [game()] });
    assert.equal($('[data-view=location]'), null);
    $('[data-view=rivals]').click();
    $('[data-el=more]').click();
    const button = $('[data-el=actionMenu] [data-el=openLocation]');
    assert.equal(button?.textContent, 'Locations');
    button.click();
    assert.equal($('[data-el=actionMenu]').hidden, true);
    assert.equal($('dialog[data-el=locationView]').open, true);
    $('[data-el=locationClose]').click();
    assert.equal($('[data-el=locationView]').open, false);
    assert.equal($('[data-el=rivalsView]').hidden, false);
    button.click();
    const intro = await waitFor(() => $('[data-el=locationLoader] button')?.parentElement);
    assert.match(intro.textContent, /Explore your locations/);
    assert.match(intro.textContent, /perfect 5Ks/);
    assert.match(intro.textContent, /country, game mode, and score/);
    assert.match(intro.textContent, /JSON.*Map Making/);
    assert.match(intro.textContent, /1 duel available to download/);
    assert.equal(intro.querySelector('progress'), null);
    assert.equal($('[data-el=locationResults]').hidden, true);
});

test('Metrics refresh keeps a real zero and omits missed guesses and non-solo games', async t => {
    const duel = {
        rounds: [1, 2].map(roundNumber => ({
            roundNumber, panorama: { countryCode: 'br', lat: 0, lng: -39, panoId: '616263', heading: 209, pitch: 15, zoom: 0 },
        })),
        teams: [{
            players: [{ playerId: 'me', guesses: [{ roundNumber: 1, score: 0 }] }],
            roundResults: [{ roundNumber: 1, damageTaken: 387, damageDealt: 0 }, { roundNumber: 2, score: 0 }],
        }],
    };
    const games = [
        game({ metricsVersion: 10 }), game({ gameId: 'team', isTeamDuel: true }),
        game({ gameId: 'skip', skipped: true }), game({ gameId: 'unrated', ratingAfter: null }),
    ];
    const { $, indexedDB } = await openStats(t, { games, duels: { game: duel } });
    for (const find of [$, (await openStats(t, { indexedDB })).$]) {
        find('[data-el=openLocation]').click();
        const row = await waitFor(() => find('[data-el=locationTable] tbody tr'));
        assert.equal(row.parentElement.children.length, 1);
        assert.equal(row.cells[1].textContent.trim(), '0');
        assert.match(row.cells[3].textContent, /387/);
    }
});
