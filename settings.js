(function (root) {
    'use strict';

    // Rating labels are training presets, not calibrated Chess.com Elo ratings.
    const LEVELS = Object.freeze([
        { rating: 800, name: 'Beginner', skill: 0, depth: 5 },
        { rating: 1000, name: 'Casual', skill: 2, depth: 6 },
        { rating: 1200, name: 'Developing', skill: 4, depth: 7 },
        { rating: 1400, name: 'Intermediate', skill: 7, depth: 9 },
        { rating: 1600, name: 'Club', skill: 10, depth: 11 },
        { rating: 1800, name: 'Advanced', skill: 13, depth: 13 },
        { rating: 2000, name: 'Expert', skill: 16, depth: 15 },
        { rating: 2200, name: 'Master', skill: 18, depth: 16 }
    ].map(Object.freeze));
    const KEY = 'chessAnalyzerSettings';
    const DEFAULT_KEY = 'chessAnalyzerDefaults';
    const DEFAULTS = Object.freeze({
        safeMode: false, rating: 1200, progressive: false,
        targetRating: 1800, progressEvery: 10, completed: 0,
        recentPositions: [], analysisDepth: 12, sideToMove: 'auto',
        showEvalBar: true, showMoveHints: false, showThreats: true, showBrilliant: false, showMateHint: false, showMateThreat: false,
        hintEngine: 'stockfish', maiaRating: 1500
    });
    // Locked mode: eval bar, accuracy, threatened pieces and Maia's move list (no arrows).
    const LITE = Object.freeze({
        safeMode: false, progressive: false, analysisDepth: 12, sideToMove: 'auto',
        showEvalBar: true, showMoveHints: true, showThreats: true, showBrilliant: false,
        showMateHint: false, showMateThreat: false, hintEngine: 'maia', maiaRating: 1500
    });
    // Unlock password, read from unlock-config.js (git-ignored; copy unlock-config.example.js).
    // Missing or empty keeps the full features locked.
    const UNLOCK_PASSWORD = String(root.CHESS_UNLOCK_PASSWORD || '');
    async function checkPassword(text) {
        return UNLOCK_PASSWORD !== '' && typeof text === 'string' && text === UNLOCK_PASSWORD;
    }
    const bounded = (value, fallback, min, max) =>
        Number.isFinite(Number(value)) ? Math.min(max, Math.max(min, Math.round(Number(value)))) : fallback;
    const ratingValue = (value, fallback) => LEVELS.some(level => level.rating === Number(value)) ? Number(value) : fallback;

    function normalize(input = {}) {
        if (!input || typeof input !== 'object') input = {};
        const rating = ratingValue(input.rating, DEFAULTS.rating);
        const full = {
            safeMode: input.safeMode === true,
            rating,
            progressive: input.progressive === true,
            targetRating: Math.max(rating, ratingValue(input.targetRating, DEFAULTS.targetRating)),
            progressEvery: [5, 10, 20].includes(Number(input.progressEvery)) ? Number(input.progressEvery) : 10,
            completed: bounded(input.completed, 0, 0, 100000),
            recentPositions: Array.isArray(input.recentPositions)
                ? input.recentPositions.filter(fen => typeof fen === 'string' && fen.length < 150).slice(-64) : [],
            analysisDepth: bounded(input.analysisDepth, 12, 6, 20),
            sideToMove: ['auto', 'w', 'b'].includes(input.sideToMove) ? input.sideToMove : 'auto',
            showEvalBar: input.showEvalBar !== false,
            showMoveHints: input.showMoveHints === true,
            showThreats: input.showThreats !== false,
            showBrilliant: input.showBrilliant === true,
            showMateHint: input.showMateHint === true,
            showMateThreat: input.showMateThreat === true,
            hintEngine: input.hintEngine === 'maia' ? 'maia' : 'stockfish',
            maiaRating: bounded(Math.round(Number(input.maiaRating) / 100) * 100, 1500, 1100, 1900)
        };
        return input.unlocked === true ? { ...full, unlocked: true } : { ...full, ...LITE, unlocked: false };
    }

    function currentRating(input) {
        const settings = normalize(input);
        return settings.progressive
            ? Math.min(settings.targetRating, settings.rating + Math.floor(settings.completed / settings.progressEvery) * 200)
            : settings.rating;
    }

    function engineConfig(input) {
        const settings = normalize(input);
        const level = LEVELS.find(item => item.rating === currentRating(settings));
        return settings.safeMode
            ? { limited: true, rating: level.rating, skill: level.skill, depth: level.depth, multiPV: 4, moveTime: 4000 }
            : { limited: false, rating: null, skill: 20, depth: settings.analysisDepth, multiPV: settings.showBrilliant ? 5 : 4, moveTime: 5000 };
    }

    function recordPosition(input, fen) {
        const settings = normalize(input);
        // Ignore move counters: revisiting a board must not award extra progress.
        const key = fen.split(' ').slice(0, 4).join(' ');
        if (!settings.safeMode || !settings.progressive || currentRating(settings) >= settings.targetRating || settings.recentPositions.includes(key)) return settings;
        return normalize({ ...settings, completed: settings.completed + 1, recentPositions: [...settings.recentPositions, key] });
    }

    function editSetting(input, name, value) {
        const settings = normalize(input);
        const next = { ...settings, [name]: value };
        if (name === 'rating') {
            next.completed = 0;
            next.recentPositions = [];
        } else if (name === 'progressEvery' && [5, 10, 20].includes(value)) {
            const levels = Math.floor(settings.completed / settings.progressEvery);
            const fraction = (settings.completed % settings.progressEvery) / settings.progressEvery;
            next.completed = levels * value + Math.floor(fraction * value);
        } else if (name === 'progressive' && value === false && settings.progressive) {
            // Turning progression off freezes the strength already earned.
            next.rating = currentRating(settings);
            next.completed = 0;
        }
        return normalize(next);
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
        const store = {
            ready,
            get: () => state,
            subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
            // Remembers the current choices (not the training progress) as the startup defaults.
            async saveDefault() {
                await ready;
                const { completed, recentPositions, unlocked, ...saved } = state;
                await storage.local.set({ [DEFAULT_KEY]: saved });
            },
            // Restores the saved defaults, keeping training progress. Returns false when none were saved.
            async applyDefault() {
                await ready;
                const saved = (await storage.local.get(DEFAULT_KEY))[DEFAULT_KEY];
                if (!saved || typeof saved !== 'object') return false;
                await store.update(value => ({ ...value, ...saved, completed: value.completed, recentPositions: value.recentPositions, unlocked: value.unlocked }));
                return true;
            },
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
        return store;
    }

    const api = { LEVELS, KEY, DEFAULTS, normalize, currentRating, engineConfig, recordPosition, editSetting, createStore, checkPassword };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.ChessAnalyzerSettings = api;
})(globalThis);
