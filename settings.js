(function (root) {
    'use strict';

    const KEY = 'chessAnalyzerSettings';
    const DEFAULTS = Object.freeze({
        analysisDepth: 12, sideToMove: 'auto', showEvalBar: true, showThreats: true
    });
    const bounded = (value, fallback, min, max) =>
        Number.isFinite(Number(value)) ? Math.min(max, Math.max(min, Math.round(Number(value)))) : fallback;

    function normalize(input = {}) {
        if (!input || typeof input !== 'object') input = {};
        return {
            analysisDepth: bounded(input.analysisDepth, DEFAULTS.analysisDepth, 6, 20),
            sideToMove: ['auto', 'w', 'b'].includes(input.sideToMove) ? input.sideToMove : 'auto',
            showEvalBar: input.showEvalBar !== false,
            showThreats: input.showThreats !== false
        };
    }

    function engineConfig(input) {
        const settings = normalize(input);
        return { skill: 20, depth: settings.analysisDepth, multiPV: 1, moveTime: 5000 };
    }

    function createStore(storage = root.chrome.storage) {
        let state = normalize();
        let queue = Promise.resolve();
        const listeners = new Set();
        const apply = value => {
            const next = normalize(value);
            if (JSON.stringify(next) === JSON.stringify(state)) return;
            const previous = state;
            state = next;
            listeners.forEach(listener => listener(state, previous));
        };
        const ready = storage.local.get(KEY).then(result => { apply(result[KEY]); return state; });
        storage.onChanged.addListener((changes, area) => {
            if (area === 'local' && changes[KEY]) apply(changes[KEY].newValue);
        });
        return {
            ready,
            get: () => state,
            subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
            update(change) {
                const write = queue.catch(() => {}).then(async () => {
                    await ready;
                    const next = normalize(typeof change === 'function' ? change(state) : { ...state, ...change });
                    await storage.local.set({ [KEY]: next });
                    apply(next);
                    return state;
                });
                queue = write;
                return write;
            }
        };
    }

    const api = { KEY, DEFAULTS, normalize, engineConfig, createStore };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.ChessAnalyzerSettings = api;
})(globalThis);
