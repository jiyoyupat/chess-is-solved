'use strict';

// Runs the bundled Maia 3 network (ONNX) locally. Started by engine-host.js.
importScripts('san.js', 'maia-core.js', 'maia/ort/ort.wasm.min.js');

// One thread: extension pages are not cross-origin isolated.
ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = new URL('maia/ort/', self.location.href).href;

let loading;
function load() {
    loading ??= (async () => {
        const [model, moveIndex] = await Promise.all([
            fetch('maia/maia3_simplified.onnx').then(response => {
                if (!response.ok) throw new Error('Maia model file is missing.');
                return response.arrayBuffer();
            }),
            fetch('maia/all_moves_maia3.json').then(response => response.json())
        ]);
        // 'basic' keeps the outputs identical to the unoptimised model.
        const session = await ort.InferenceSession.create(new Uint8Array(model), { graphOptimizationLevel: 'basic' });
        return { session, moveIndex };
    })();
    loading.catch(() => { loading = null; });
    return loading;
}

self.onmessage = async ({ data }) => {
    const { id, fen, elo, limit, moves } = data;
    try {
        const { session, moveIndex } = await load();
        const prepared = MaiaCore.prepare(fen, moveIndex);
        if (!prepared) {
            postMessage({ id, moves: [], win: 0.5, probs: {} });
            return;
        }
        const output = await session.run({
            tokens: new ort.Tensor('float32', prepared.tokens, [1, 64, 12]),
            elo_self: new ort.Tensor('float32', Float32Array.of(elo), [1]),
            elo_oppo: new ort.Tensor('float32', Float32Array.of(elo), [1])
        });
        if (moves) {
            // Probability of specific moves, whether or not they are among the top few.
            const probs = Object.fromEntries(MaiaCore.probabilities(output.logits_move.data, prepared).map(item => [item.move, item.prob]));
            postMessage({ id, probs: Object.fromEntries(moves.map(move => [move, probs[move] ?? 0])) });
            return;
        }
        postMessage({ id, ...MaiaCore.decode(output.logits_move.data, output.logits_value.data, prepared, limit) });
    } catch (error) {
        postMessage({ id, error: error?.message || String(error) });
    }
};
