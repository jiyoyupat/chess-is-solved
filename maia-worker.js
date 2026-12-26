'use strict';

// Runs the bundled Maia 1 networks locally, one per rating. Started by engine-host.js.
importScripts('san.js', 'maia1-tables.js', 'maia1.js');

const nets = new Map();
const MAX_CACHED = 2;

function load(rating) {
    if (!nets.has(rating)) {
        const loading = fetch(`maia1/maia-${rating}.pb.gz`).then(response => {
            if (!response.ok) throw new Error('Maia network file is missing.');
            return response.arrayBuffer();
        }).then(bytes => Maia1.load(new Uint8Array(bytes)));
        loading.catch(() => nets.delete(rating));
        nets.set(rating, loading);
        while (nets.size > MAX_CACHED) nets.delete(nets.keys().next().value);
    } else {
        // Keep the most recently used network last.
        const net = nets.get(rating);
        nets.delete(rating);
        nets.set(rating, net);
    }
    return nets.get(rating);
}

self.onmessage = async ({ data }) => {
    const { id, fen, elo, limit, moves } = data;
    try {
        const rating = Math.min(1900, Math.max(1100, Math.round(elo / 100) * 100));
        const net = await load(rating);
        const result = Maia1.predict(net, fen, moves ? 256 : limit);
        if (!result) {
            postMessage({ id, moves: [], win: 0.5, probs: {} });
            return;
        }
        if (moves) {
            // Probability of specific moves, whether or not they are among the top few.
            const probs = Object.fromEntries(result.moves.map(item => [item.move, item.prob]));
            postMessage({ id, probs: Object.fromEntries(moves.map(move => [move, probs[move] ?? 0])) });
            return;
        }
        postMessage({ id, ...result });
    } catch (error) {
        postMessage({ id, error: error?.message || String(error) });
    }
};
