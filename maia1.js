// Maia 1 in plain JavaScript: loads an lc0 weights file (.pb.gz), encodes a FEN
// into the 112 input planes and runs the network on the CPU, with no search.
// The input encoding, policy map and layer maths follow lc0 (GPL-3.0).
// Needs ChessSan (san.js) and Maia1Tables (maia1-tables.js).
(function (root) {
    'use strict';
    const FILES = 'abcdefgh';
    const BN_EPSILON = 1e-5;

    // ---- Weights file ----------------------------------------------------

    function readFields(buf, start, end) {
        const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const out = {};
        let pos = start;
        const varint = () => {
            let value = 0;
            let scale = 1;
            for (;;) {
                const byte = buf[pos++];
                value += (byte & 0x7f) * scale;
                if (byte < 0x80) return value;
                scale *= 128;
            }
        };
        while (pos < end) {
            const tag = varint();
            const field = Math.floor(tag / 8);
            let value;
            switch (tag & 7) {
                case 0: value = varint(); break;
                case 1: pos += 8; continue;
                case 2: { const length = varint(); value = { start: pos, end: pos + length }; pos += length; break; }
                case 5: value = view.getFloat32(pos, true); pos += 4; break;
                default: throw new Error('Unsupported protobuf wire type');
            }
            (out[field] || (out[field] = [])).push(value);
        }
        return out;
    }

    // A Layer holds min/max and the parameters, 16-bit linear by default.
    function readLayer(buf, range) {
        if (!range) return new Float32Array(0);
        const layer = readFields(buf, range.start, range.end);
        const params = layer[3] && layer[3][0];
        if (!params) return new Float32Array(0);
        const encoding = layer[4] ? layer[4][0] : 1;
        const bytes = buf.slice(params.start, params.end);
        if (encoding === 4) return new Float32Array(bytes.buffer);
        if (encoding !== 1) throw new Error('Unsupported weight encoding ' + encoding);
        const min = layer[1] ? layer[1][0] : 0;
        const max = layer[2] ? layer[2][0] : 0;
        const raw = new Uint16Array(bytes.buffer);
        const out = new Float32Array(raw.length);
        for (let i = 0; i < raw.length; i++) {
            const theta = raw[i] / 0xffff;
            out[i] = min * (1 - theta) + max * theta;
        }
        return out;
    }

    // Batch norm is folded into the convolution weights and biases.
    function readConv(buf, range) {
        const block = readFields(buf, range.start, range.end);
        const weights = readLayer(buf, block[1] && block[1][0]);
        let biases = readLayer(buf, block[2] && block[2][0]);
        const means = readLayer(buf, block[3] && block[3][0]);
        const stddivs = readLayer(buf, block[4] && block[4][0]);
        let gammas = readLayer(buf, block[5] && block[5][0]);
        let betas = readLayer(buf, block[6] && block[6][0]);
        const outputs = means.length || biases.length;
        if (!biases.length) biases = new Float32Array(outputs);
        if (!means.length) return { weights, biases };
        if (!betas.length) { betas = new Float32Array(outputs); gammas = new Float32Array(outputs).fill(1); }
        const inputs = weights.length / outputs;
        for (let o = 0; o < outputs; o++) {
            const gamma = gammas[o] / Math.sqrt(stddivs[o] + BN_EPSILON);
            const mean = means[o] - biases[o];
            for (let i = 0; i < inputs; i++) weights[o * inputs + i] *= gamma;
            biases[o] = -gamma * mean + betas[o];
        }
        return { weights, biases };
    }

    // Accepts the raw bytes of a weights file, gzipped or not.
    async function load(bytes) {
        let data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
        if (data[0] === 0x1f && data[1] === 0x8b) {
            const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'));
            data = new Uint8Array(await new Response(stream).arrayBuffer());
        }
        return parseNet(data);
    }

    function parseNet(buf) {
        const net = readFields(buf, 0, buf.length);
        const format = net[4] && readFields(buf, net[4][0].start, net[4][0].end);
        const networkFormat = format && format[2] && readFields(buf, format[2][0].start, format[2][0].end);
        // 1 = classical 112 planes, network 3 = SE with head format, policy 2 = convolution, value 2 = WDL.
        if (networkFormat && (networkFormat[1] || [0])[0] !== 1) throw new Error('Unsupported input format');
        if (networkFormat && (networkFormat[4] || [0])[0] !== 2) throw new Error('Not a convolutional policy network');
        if (networkFormat && (networkFormat[5] || [0])[0] !== 2) throw new Error('Not a WDL value network');
        if (!net[10]) throw new Error('No weights in file');
        const w = readFields(buf, net[10][0].start, net[10][0].end);
        const layer = field => readLayer(buf, w[field] && w[field][0]);
        const blocks = (w[2] || []).map(range => {
            const block = readFields(buf, range.start, range.end);
            if (!block[3]) throw new Error('Network has no squeeze-excitation units');
            const se = readFields(buf, block[3][0].start, block[3][0].end);
            const seLayer = field => readLayer(buf, se[field] && se[field][0]);
            return {
                conv1: readConv(buf, block[1][0]),
                conv2: readConv(buf, block[2][0]),
                se: { w1: seLayer(1), b1: seLayer(2), w2: seLayer(3), b2: seLayer(4) }
            };
        });
        const input = readConv(buf, w[1][0]);
        return {
            channels: input.biases.length,
            input,
            blocks,
            policy1: readConv(buf, w[11][0]),
            policy: readConv(buf, w[3][0]),
            value: readConv(buf, w[6][0]),
            ip1w: layer(7), ip1b: layer(8), ip2w: layer(9), ip2b: layer(10)
        };
    }

    // ---- Input planes ----------------------------------------------------

    const PIECE_PLANE = { P: 0, N: 1, B: 2, R: 3, Q: 4, K: 5 };
    const START_BOARD = 'RNBQKBNRPPPPPPPP' + ''.padEnd(32, ' ') + 'pppppppprnbqkbnr';

    function parseClock(fen) {
        const clock = Number(fen.trim().split(/\s+/)[4]);
        return Number.isFinite(clock) && clock > 0 ? clock : 0;
    }

    // The board is seen from the side to move: ranks are flipped for Black and
    // "ours" is the mover. Only the position is known, so the 8 history slots
    // all repeat it, as lc0 does when given a bare FEN.
    function encode(fen, state = root.ChessSan.parseFen(fen)) {
        const black = state.turn === 'b';
        const planes = new Float32Array(112 * 64);
        const view = square => black ? (7 - (square >> 3)) * 8 + (square & 7) : square;
        for (let square = 0; square < 64; square++) {
            const piece = state.board[square];
            if (!piece) continue;
            const mine = (piece === piece.toUpperCase()) !== black;
            planes[(mine ? 0 : 6) * 64 + PIECE_PLANE[piece.toUpperCase()] * 64 + view(square)] = 1;
        }
        const first = planes.subarray(0, 13 * 64);
        const isStart = !black && state.castling === 'KQkq' &&
            state.board.map(piece => piece || ' ').join('') === START_BOARD;
        const lastHistory = isStart ? 1 : 8;
        for (let i = 1; i < lastHistory; i++) planes.set(first, i * 13 * 64);
        // After a double pawn push the previous position had the pawn two squares back.
        if (state.ep >= 0 && !isStart) {
            const file = state.ep & 7;
            for (let i = 1; i < lastHistory; i++) {
                planes[(i * 13 + 6) * 64 + 32 + file] = 0;
                planes[(i * 13 + 6) * 64 + 48 + file] = 1;
            }
        }
        const rights = state.castling;
        const [ourKing, ourQueen, theirKing, theirQueen] = black ? ['k', 'q', 'K', 'Q'] : ['K', 'Q', 'k', 'q'];
        const fill = (plane, value) => planes.fill(value, plane * 64, plane * 64 + 64);
        if (rights.includes(ourQueen)) fill(104, 1);
        if (rights.includes(ourKing)) fill(105, 1);
        if (rights.includes(theirQueen)) fill(106, 1);
        if (rights.includes(theirKing)) fill(107, 1);
        if (black) fill(108, 1);
        fill(109, state.clock || 0);
        fill(111, 1);
        return planes;
    }

    // ---- Network ---------------------------------------------------------

    // 3x3 convolution with zero padding over an 8x8 board; weights are [out][in][3][3].
    function conv3(input, inputs, weights, biases, outputs, out) {
        const active = [];
        for (let c = 0; c < inputs; c++) {
            const base = c * 64;
            for (let i = 0; i < 64; i++) if (input[base + i] !== 0) { active.push(c); break; }
        }
        for (let o = 0; o < outputs; o++) {
            const base = o * 64;
            out.fill(biases ? biases[o] : 0, base, base + 64);
            for (const c of active) {
                const inBase = c * 64;
                const weightBase = (o * inputs + c) * 9;
                for (let ky = 0; ky < 3; ky++) {
                    const dy = ky - 1;
                    const y0 = Math.max(0, -dy);
                    const y1 = Math.min(8, 8 - dy);
                    for (let kx = 0; kx < 3; kx++) {
                        const weight = weights[weightBase + ky * 3 + kx];
                        if (weight === 0) continue;
                        const dx = kx - 1;
                        const x0 = Math.max(0, -dx);
                        const x1 = Math.min(8, 8 - dx);
                        for (let y = y0; y < y1; y++) {
                            const outRow = base + y * 8;
                            const inRow = inBase + (y + dy) * 8 + dx;
                            for (let x = x0; x < x1; x++) out[outRow + x] += weight * input[inRow + x];
                        }
                    }
                }
            }
        }
    }

    const relu = array => { for (let i = 0; i < array.length; i++) if (array[i] < 0) array[i] = 0; };

    function dense(input, weights, biases, outputs, activate) {
        const inputs = input.length;
        const out = new Float32Array(outputs);
        for (let o = 0; o < outputs; o++) {
            let sum = biases[o];
            const base = o * inputs;
            for (let i = 0; i < inputs; i++) sum += weights[base + i] * input[i];
            out[o] = activate && sum < 0 ? 0 : sum;
        }
        return out;
    }

    // Returns the convolutional policy output (73 planes x 64 squares) and the
    // value head's win/draw/loss probabilities for the side to move.
    function run(net, planes) {
        const n = net.channels;
        let x = new Float32Array(n * 64);
        let y = new Float32Array(n * 64);
        let z = new Float32Array(n * 64);
        conv3(planes, 112, net.input.weights, net.input.biases, n, x);
        relu(x);
        for (const block of net.blocks) {
            conv3(x, n, block.conv1.weights, block.conv1.biases, n, y);
            relu(y);
            conv3(y, n, block.conv2.weights, null, n, z);
            const bias = block.conv2.biases;
            const pooled = new Float32Array(n);
            for (let c = 0; c < n; c++) {
                let sum = 0;
                for (let i = 0; i < 64; i++) sum += z[c * 64 + i];
                pooled[c] = sum / 64 + bias[c];
            }
            const hidden = dense(pooled, block.se.w1, block.se.b1, block.se.b1.length, true);
            const scale = dense(hidden, block.se.w2, block.se.b2, 2 * n, false);
            for (let c = 0; c < n; c++) {
                const gamma = 1 / (1 + Math.exp(-scale[c]));
                const beta = scale[c + n] + gamma * bias[c];
                for (let i = c * 64; i < c * 64 + 64; i++) {
                    const value = gamma * z[i] + x[i] + beta;
                    x[i] = value > 0 ? value : 0;
                }
            }
        }
        conv3(x, n, net.policy1.weights, net.policy1.biases, n, y);
        relu(y);
        const policy = new Float32Array(73 * 64);
        conv3(y, n, net.policy.weights, net.policy.biases, 73, policy);

        const valueChannels = net.value.biases.length;
        const flat = new Float32Array(valueChannels * 64);
        for (let o = 0; o < valueChannels; o++) {
            for (let i = 0; i < 64; i++) {
                let sum = net.value.biases[o];
                for (let c = 0; c < n; c++) sum += net.value.weights[o * n + c] * x[c * 64 + i];
                flat[o * 64 + i] = sum > 0 ? sum : 0;
            }
        }
        const hidden = dense(flat, net.ip1w, net.ip1b, net.ip1b.length, true);
        const logits = dense(hidden, net.ip2w, net.ip2b, 3, false);
        const top = Math.max(logits[0], logits[1], logits[2]);
        const [win, draw, loss] = Array.from(logits, value => Math.exp(value - top));
        const total = win + draw + loss;
        return { policy, win: win / total, draw: draw / total, loss: loss / total };
    }

    // ---- Moves -----------------------------------------------------------

    let moveIndex = null;
    function indexOfMove(uci) {
        if (!moveIndex) {
            moveIndex = new Map();
            root.Maia1Tables.MOVES.forEach((move, index) => moveIndex.set(move, index));
        }
        return moveIndex.get(uci);
    }

    const squareName = square => FILES[square & 7] + ((square >> 3) + 1);
    const mirrorSquare = square => (7 - (square >> 3)) * 8 + (square & 7);

    // Same result shape as MaiaCore.decode: the most likely moves with their
    // probability among the legal moves, and the mover's expected score.
    function predict(net, fen, limit = 3, chess = root.ChessSan) {
        const state = chess.parseFen(fen);
        state.clock = parseClock(fen);
        const legal = chess.legalMoves(state);
        if (!legal.length) return null;
        const black = state.turn === 'b';
        const { policy, win, draw } = run(net, encode(fen, state));
        const scored = [];
        for (const move of legal) {
            // lc0 writes castling as the king moving onto its own rook.
            const target = move.castle ? move.to + (move.castle === 'K' ? 1 : -2) : move.to;
            const from = black ? mirrorSquare(move.from) : move.from;
            const to = black ? mirrorSquare(target) : target;
            const index = indexOfMove(squareName(from) + squareName(to) + (move.promo === 'n' ? '' : move.promo));
            if (index === undefined) continue;
            scored.push({ move: squareName(move.from) + squareName(move.to) + move.promo, logit: policy[root.Maia1Tables.CONV[index]] });
        }
        const top = Math.max(...scored.map(item => item.logit));
        const weights = scored.map(item => Math.exp(item.logit - top));
        const total = weights.reduce((sum, value) => sum + value, 0);
        const moves = scored.map((item, index) => ({ move: item.move, prob: weights[index] / total }))
            .sort((a, b) => b.prob - a.prob).slice(0, limit);
        return { moves, win: win + draw / 2 };
    }

    const api = { load, parseNet, encode, run, predict };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.Maia1 = api;
})(globalThis);
