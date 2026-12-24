const { JSDOM } = require('jsdom');
const { IDBFactory } = require('fake-indexeddb');
const script = require('node:fs').readFileSync('GeoGuessr_Advanced_Statistics.user.js', 'utf8');

const game = (overrides = {}) => ({
    gameId: 'game', time: new Date(), gameMode: 'StandardDuels', ratingBefore: 900, ratingAfter: 920,
    formRounds: [], metricsVersion: 11, opponentsFetched: true, ...overrides,
});

async function waitFor(check) {
    for (let i = 0; i < 300; i++) {
        const result = check();
        if (result) return result;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Timed out waiting for ' + check);
}

async function openStats(t, { games = [], userId = 'me', indexedDB = new IDBFactory(), feed = { entries: [] }, duels = {}, setup } = {}) {
    if (games.length) {
        const req = indexedDB.open('userscript_rating_history_' + userId, 1);
        req.onupgradeneeded = () => {
            req.result.createObjectStore('games', { keyPath: 'gameId' }).createIndex('timeIndex', 'time');
            req.result.createObjectStore('meta', { keyPath: 'key' });
        };
        await new Promise((resolve, reject) => {
            req.onsuccess = resolve;
            req.onerror = () => reject(req.error);
        });
        const tx = req.result.transaction('games', 'readwrite');
        for (const record of games) tx.objectStore('games').put(record);
        req.result.close();
    }
    const { window } = new JSDOM('<div class="profile-buttons"></div>', {
        url: 'https://www.geoguessr.com/me/profile', runScripts: 'outside-only', pretendToBeVisual: true,
    });
    t.after(() => window.close());
    // jsdom exposes dialog.open but does not implement modal methods yet.
    const dialog = window.HTMLDialogElement.prototype;
    dialog.showModal ??= function () { this.open = true; };
    dialog.close ??= function () { this.open = false; this.dispatchEvent(new window.Event('close')); };
    const noop = () => {};
    const requests = [];
    let syncs = 0;
    Object.assign(window, {
        indexedDB, scanStyles: async () => {}, cn: () => 'profile-buttons',
        matchMedia: () => ({ matches: true }),
        ResizeObserver: class { observe() {} disconnect() {} },
        BroadcastChannel: class { postMessage(message) { if (message === 'synced') syncs++; } },
        LightweightCharts: { CrosshairMode: {}, LineStyle: {}, createChart: () => ({
            addAreaSeries: () => ({ setData: noop, applyOptions: noop }),
            subscribeCrosshairMove: noop, applyOptions: noop, remove: noop,
            timeScale: () => ({ fitContent: noop, setVisibleRange: noop }),
        }) },
        fetch: async url => {
            requests.push(url);
            const path = new URL(url).pathname;
            const value = path.includes('/duels/') ? duels[path.split('/').pop()] :
                path.includes('/feed/') ? feed : { user: { id: userId, nick: 'Player' } };
            return value == null ? { ok: false, status: 404 } : { ok: true, json: async () => value };
        },
    });
    window.navigator.locks = { request: async (name, options, run) => run({ name }) };
    window.document.fonts = { ready: Promise.resolve() };
    window.HTMLCanvasElement.prototype.getContext = noop;
    let file, filename;
    window.Blob = Blob;
    window.URL.createObjectURL = blob => { file = blob; return 'blob:locations'; };
    window.HTMLAnchorElement.prototype.click = function () { filename = this.download; };
    setup?.(window);
    window.eval(script);
    const open = async () => {
        const before = syncs;
        (await waitFor(() => window.document.querySelector('[data-rating-modal-button]'))).click();
        const root = window.document.querySelector('#__userscript_rating_modal').shadowRoot;
        await waitFor(() => syncs > before);
        return root;
    };
    const root = await open();
    const $ = selector => root.querySelector(selector);
    const download = async () => {
        file = filename = null;
        $('[data-el=locationExport] button').click();
        if (!filename?.endsWith('.json') || !file) throw new Error('Expected a JSON download');
        return JSON.parse(await file.text()).customCoordinates;
    };
    return { window, root, $, open, requests, indexedDB, download };
}

module.exports = { openStats, game, waitFor };
