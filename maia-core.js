// Maia 3 input and output handling: turns a FEN into model inputs and the
// model's logits into the most likely moves. Needs ChessSan (san.js).
(function (root) {
    'use strict';
    const PIECES = 'PNBRQKpnbrqk';
    const FILES = 'abcdefgh';
    const MOVE_COUNT = 4352;
    const squareName = square => FILES[square & 7] + ((square >> 3) + 1);
    const swapColor = piece => piece === piece.toUpperCase() ? piece.toLowerCase() : piece.toUpperCase();
    const mirrorSquare = square => (7 - (square >> 3)) * 8 + (square & 7);
    const mirrorName = name => name[0] + (9 - Number(name[1]));

    // The model always sees the board from White's side, so a position with
    // Black to move is flipped and its colours swapped. moveIndex maps a
    // UCI move (in that view) to its output index.
    function prepare(fen, moveIndex, chess = root.ChessSan) {
        const state = chess.parseFen(fen);
        const black = state.turn === 'b';
        const legal = chess.legalMoves(state);
        if (!legal.length) return null;
        const tokens = new Float32Array(64 * 12);
        state.board.forEach((piece, square) => {
            if (!piece) return;
            tokens[(black ? mirrorSquare(square) : square) * 12 + PIECES.indexOf(black ? swapColor(piece) : piece)] = 1;
        });
        const moves = [];
        for (const move of legal) {
            const from = squareName(move.from);
            const to = squareName(move.to);
            const index = moveIndex[(black ? mirrorName(from) + mirrorName(to) : from + to) + move.promo];
            if (index !== undefined) moves.push({ move: from + to + move.promo, index });
        }
        return { tokens, moves };
    }

    // Move probabilities are a softmax over the legal moves only.
    function probabilities(logitsMove, prepared) {
        const logits = prepared.moves.map(item => logitsMove[item.index]);
        const top = Math.max(...logits);
        const weights = logits.map(value => Math.exp(value - top));
        const total = weights.reduce((sum, value) => sum + value, 0);
        return prepared.moves.map((item, index) => ({ move: item.move, prob: weights[index] / total }));
    }

    // win is the side to move's expected score (win + half a draw) from the value head.
    function decode(logitsMove, logitsValue, prepared, limit = 3) {
        const moves = probabilities(logitsMove, prepared).sort((a, b) => b.prob - a.prob).slice(0, limit);
        const best = Math.max(logitsValue[0], logitsValue[1], logitsValue[2]);
        const [loss, draw, win] = [0, 1, 2].map(index => Math.exp(logitsValue[index] - best));
        return { moves, win: (win + draw / 2) / (loss + draw + win) };
    }

    const api = { MOVE_COUNT, prepare, probabilities, decode };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.MaiaCore = api;
})(globalThis);
