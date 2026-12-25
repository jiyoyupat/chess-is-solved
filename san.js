// Converts engine (UCI) moves to standard algebraic notation for display.
(function (root) {
    'use strict';
    const FILES = 'abcdefgh';
    const KNIGHT = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
    const KING = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
    const BISHOP = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
    const ROOK = [[1, 0], [-1, 0], [0, 1], [0, -1]];

    // Squares are rank * 8 + file with a1 = 0.
    const fileOf = square => square & 7;
    const rankOf = square => square >> 3;
    const nameOf = square => FILES[fileOf(square)] + (rankOf(square) + 1);
    const squareOf = name => (name.charCodeAt(1) - 49) * 8 + name.charCodeAt(0) - 97;
    const isWhite = piece => piece === piece.toUpperCase();

    function parseFen(fen) {
        const [placement, turn, castling, ep] = fen.trim().split(/\s+/);
        const board = new Array(64).fill('');
        placement.split('/').forEach((row, index) => {
            let file = 0;
            for (const char of row) {
                if (/\d/.test(char)) file += Number(char);
                else board[(7 - index) * 8 + file++] = char;
            }
        });
        return {
            board,
            turn: turn === 'b' ? 'b' : 'w',
            castling: castling && castling !== '-' ? castling : '',
            ep: ep && ep !== '-' ? squareOf(ep) : -1
        };
    }

    function attacked(board, square, byWhite) {
        const file = fileOf(square);
        const rank = rankOf(square);
        const at = (f, r) => (f >= 0 && f < 8 && r >= 0 && r < 8) ? board[r * 8 + f] : '';
        const pawn = byWhite ? 'P' : 'p';
        const dir = byWhite ? -1 : 1;
        if (at(file - 1, rank + dir) === pawn || at(file + 1, rank + dir) === pawn) return true;
        const knight = byWhite ? 'N' : 'n';
        if (KNIGHT.some(([df, dr]) => at(file + df, rank + dr) === knight)) return true;
        const king = byWhite ? 'K' : 'k';
        if (KING.some(([df, dr]) => at(file + df, rank + dr) === king)) return true;
        const slide = (directions, kinds) => directions.some(([df, dr]) => {
            for (let i = 1; i < 8; i++) {
                const f = file + df * i;
                const r = rank + dr * i;
                if (f < 0 || f > 7 || r < 0 || r > 7) return false;
                const piece = board[r * 8 + f];
                if (!piece) continue;
                return isWhite(piece) === byWhite && kinds.includes(piece.toUpperCase());
            }
            return false;
        });
        return slide(BISHOP, 'BQ') || slide(ROOK, 'RQ');
    }

    function kingSquare(board, white) {
        return board.indexOf(white ? 'K' : 'k');
    }

    function pseudoMoves(state) {
        const { board, turn, castling, ep } = state;
        const white = turn === 'w';
        const moves = [];
        const add = (from, to, extra = {}) => moves.push({
            from, to, piece: board[from], capture: !!board[to], promo: '', ep: false, castle: null, ...extra
        });
        for (let from = 0; from < 64; from++) {
            const piece = board[from];
            if (!piece || isWhite(piece) !== white) continue;
            const file = fileOf(from);
            const rank = rankOf(from);
            const type = piece.toUpperCase();
            if (type === 'P') {
                const dir = white ? 1 : -1;
                const last = white ? 7 : 0;
                const push = (to, extra = {}) => {
                    if (rankOf(to) === last) for (const promo of 'qrbn') add(from, to, { ...extra, promo });
                    else add(from, to, extra);
                };
                const one = from + dir * 8;
                if (rank + dir >= 0 && rank + dir < 8 && !board[one]) {
                    push(one);
                    const start = white ? 1 : 6;
                    if (rank === start && !board[one + dir * 8]) add(from, one + dir * 8);
                }
                for (const df of [-1, 1]) {
                    const f = file + df;
                    if (f < 0 || f > 7 || rank + dir < 0 || rank + dir > 7) continue;
                    const to = (rank + dir) * 8 + f;
                    if (board[to] && isWhite(board[to]) !== white) push(to);
                    else if (to === ep && !board[to]) push(to, { ep: true, capture: true });
                }
            } else if (type === 'N' || type === 'K') {
                for (const [df, dr] of type === 'N' ? KNIGHT : KING) {
                    const f = file + df;
                    const r = rank + dr;
                    if (f < 0 || f > 7 || r < 0 || r > 7) continue;
                    const to = r * 8 + f;
                    if (!board[to] || isWhite(board[to]) !== white) add(from, to);
                }
            } else {
                const directions = type === 'B' ? BISHOP : type === 'R' ? ROOK : [...BISHOP, ...ROOK];
                for (const [df, dr] of directions) {
                    for (let i = 1; i < 8; i++) {
                        const f = file + df * i;
                        const r = rank + dr * i;
                        if (f < 0 || f > 7 || r < 0 || r > 7) break;
                        const to = r * 8 + f;
                        if (board[to]) {
                            if (isWhite(board[to]) !== white) add(from, to);
                            break;
                        }
                        add(from, to);
                    }
                }
            }
        }
        // Castling: rights, empty squares and the squares the king crosses.
        const home = white ? 0 : 56;
        const king = white ? 'K' : 'k';
        const rook = white ? 'R' : 'r';
        if (board[home + 4] === king && !attacked(board, home + 4, !white)) {
            if (castling.includes(white ? 'K' : 'k') && board[home + 7] === rook && !board[home + 5] && !board[home + 6] &&
                !attacked(board, home + 5, !white)) add(home + 4, home + 6, { castle: 'K' });
            if (castling.includes(white ? 'Q' : 'q') && board[home] === rook && !board[home + 1] && !board[home + 2] && !board[home + 3] &&
                !attacked(board, home + 3, !white)) add(home + 4, home + 2, { castle: 'Q' });
        }
        return moves;
    }

    function make(state, move) {
        const board = state.board.slice();
        const white = state.turn === 'w';
        let piece = board[move.from];
        board[move.from] = '';
        if (move.ep) board[move.to + (white ? -8 : 8)] = '';
        if (move.promo) piece = white ? move.promo.toUpperCase() : move.promo;
        board[move.to] = piece;
        if (move.castle) {
            const home = white ? 0 : 56;
            const [rookFrom, rookTo] = move.castle === 'K' ? [home + 7, home + 5] : [home, home + 3];
            board[rookTo] = board[rookFrom];
            board[rookFrom] = '';
        }
        let castling = state.castling;
        const lose = (square, rights) => { if (move.from === square || move.to === square) castling = castling.replace(new RegExp(`[${rights}]`, 'g'), ''); };
        lose(4, 'KQ'); lose(60, 'kq'); lose(0, 'Q'); lose(7, 'K'); lose(56, 'q'); lose(63, 'k');
        const double = move.piece.toUpperCase() === 'P' && Math.abs(move.to - move.from) === 16;
        return { board, turn: white ? 'b' : 'w', castling, ep: double ? (move.from + move.to) / 2 : -1 };
    }

    function legalMoves(state) {
        const white = state.turn === 'w';
        return pseudoMoves(state).filter(move => {
            const next = make(state, move);
            return !attacked(next.board, kingSquare(next.board, white), !white);
        });
    }

    function sanOf(state, move, legal) {
        let text;
        if (move.castle) text = move.castle === 'K' ? 'O-O' : 'O-O-O';
        else {
            const type = move.piece.toUpperCase();
            const target = nameOf(move.to);
            if (type === 'P') {
                text = (move.capture ? FILES[fileOf(move.from)] + 'x' : '') + target + (move.promo ? '=' + move.promo.toUpperCase() : '');
            } else {
                const others = legal.filter(other => other !== move && other.piece === move.piece && other.to === move.to);
                let from = '';
                if (others.length) {
                    if (!others.some(other => fileOf(other.from) === fileOf(move.from))) from = FILES[fileOf(move.from)];
                    else if (!others.some(other => rankOf(other.from) === rankOf(move.from))) from = String(rankOf(move.from) + 1);
                    else from = nameOf(move.from);
                }
                text = type + from + (move.capture ? 'x' : '') + target;
            }
        }
        const next = make(state, move);
        const white = next.turn === 'b';
        if (attacked(next.board, kingSquare(next.board, !white), white)) text += legalMoves(next).length ? '+' : '#';
        return text;
    }

    // Returns the SAN of each UCI move in order, stopping at the first illegal one.
    function line(fen, uciMoves, maxPlies = 8) {
        const result = [];
        let state;
        try { state = parseFen(fen); } catch (error) { return result; }
        for (const uci of uciMoves.slice(0, maxPlies)) {
            if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) break;
            const legal = legalMoves(state);
            const move = legal.find(item => item.from === squareOf(uci.slice(0, 2)) && item.to === squareOf(uci.slice(2, 4)) &&
                item.promo === (uci[4] || ''));
            if (!move) break;
            result.push(sanOf(state, move, legal));
            state = make(state, move);
        }
        return result;
    }

    // Material the side to move gives up by playing a line. Positive = given up.
    //  - first/final: balance along the principal variation, counted only where
    //    the mover is to move again so a pending recapture is not a sacrifice.
    //  - exposed: what the opponent can win right after the first move by
    //    capturing (with recaptures). Engines assume the opponent defends best,
    //    so a sacrifice that the opponent should decline never shows up in the
    //    PV; this catches it.
    const VALUE = { P: 1, N: 3, B: 3, R: 5, Q: 9, K: 0 };
    function sacrifice(fen, uciMoves, maxPlies = 6) {
        let state;
        try { state = parseFen(fen); } catch (error) { return null; }
        const white = state.turn === 'w';
        const balance = current => current.board.reduce((sum, piece) =>
            piece ? sum + (isWhite(piece) === white ? 1 : -1) * VALUE[piece.toUpperCase()] : sum, 0);
        // Captures only; either side may stop capturing at any time.
        const settle = (current, depth) => {
            const stand = balance(current);
            if (depth === 0) return stand;
            const captures = legalMoves(current).filter(item => item.capture);
            const moverToMove = (current.turn === 'w') === white;
            let result = stand;
            for (const item of captures) {
                const value = settle(make(current, item), depth - 1);
                result = moverToMove ? Math.max(result, value) : Math.min(result, value);
            }
            return result;
        };
        const start = balance(state);
        const given = [];
        let exposed = 0;
        let plies = 0;
        for (const uci of uciMoves.slice(0, maxPlies)) {
            if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) break;
            const move = legalMoves(state).find(item => item.from === squareOf(uci.slice(0, 2)) &&
                item.to === squareOf(uci.slice(2, 4)) && item.promo === (uci[4] || ''));
            if (!move) break;
            state = make(state, move);
            if (++plies === 1) exposed = start - settle(state, 4);
            else if (plies % 2 === 0) given.push(start - balance(state));
        }
        if (!plies) return null;
        return { first: given[0] ?? 0, final: given[given.length - 1] ?? 0, exposed };
    }

    const api = { line, parseFen, legalMoves, sacrifice };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.ChessSan = api;
})(globalThis);
