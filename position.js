(function (root) {
    'use strict';
    const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
    function validatedFen(value, pieces) {
        const fields = value.trim().split(/\s+/);
        if (fields.length !== 6) return null;
        const [placement, turn, castling, ep, halfmoves, move] = fields;
        if (!/^[wb]$/.test(turn) || !/^(?:-|K?Q?k?q?)$/.test(castling) ||
            !(ep === '-' || (turn === 'w' ? /^[a-h]6$/ : /^[a-h]3$/).test(ep)) ||
            !/^\d+$/.test(halfmoves) || !/^[1-9]\d*$/.test(move)) return null;
        if (castling !== '-') {
            for (const right of castling) {
                const white = right === right.toUpperCase();
                const rank = white ? '1' : '8', color = white ? 'w' : 'b';
                const rookFile = right.toLowerCase() === 'k' ? 'h' : 'a';
                if (pieces['e' + rank] !== color + 'k' || pieces[rookFile + rank] !== color + 'r') return null;
            }
        }
        if (ep !== '-' && (pieces[ep] ||
            pieces[ep[0] + (turn === 'w' ? '5' : '4')] !== (turn === 'w' ? 'bp' : 'wp'))) return null;
        const rows = placement.split('/');
        if (rows.length !== 8) return null;
        let count = 0;
        for (let i = 0; i < 8; i++) {
            let file = 0;
            if (!/^[prnbqkPRNBQK1-8]+$/.test(rows[i]) || /\d\d/.test(rows[i])) return null;
            for (const char of rows[i]) {
                if (/[1-8]/.test(char)) {
                    file += Number(char);
                    continue;
                }
                const square = String.fromCharCode(97 + file) + (8 - i);
                const expected = (char === char.toUpperCase() ? 'w' : 'b') + char.toLowerCase();
                if (pieces[square] !== expected) return null;
                count++;
                file++;
            }
            if (file !== 8) return null;
        }
        return count && count === Object.keys(pieces).length ? fields.join(' ') : null;
    }

    class PositionHistory {
        reset() { this.previous = null; this.rights = ''; this.enPassant = '-'; this.enPassantTurn = null; }
        constructor() { this.reset(); }
        fen(positions, turn) {
            const rows = [];
            for (let rank = 8; rank >= 1; rank--) {
                let row = '', empty = 0;
                for (const file of 'abcdefgh') {
                    const piece = positions[file + rank];
                    if (!piece) { empty++; continue; }
                    if (empty) { row += empty; empty = 0; }
                    row += piece.type[0] === 'w' ? piece.type[1].toUpperCase() : piece.type[1];
                }
                if (empty) row += empty;
                rows.push(row);
            }
            const placement = rows.join('/');
            if (!this.previous || this.previous.placement !== placement) {
                if (placement === START) this.rights = 'KQkq';
                // Without move history, do not invent castling rights when
                // attaching midgame. Once lost, a right cannot be restored.
                const homes = { K: ['e1', 'wk', 'h1', 'wr'], Q: ['e1', 'wk', 'a1', 'wr'], k: ['e8', 'bk', 'h8', 'br'], q: ['e8', 'bk', 'a8', 'br'] };
                this.rights = [...this.rights].filter(right => {
                    const [king, kingType, rook, rookType] = homes[right];
                    return positions[king]?.type === kingType && positions[rook]?.type === rookType;
                }).join('');
                this.enPassant = '-';
                this.enPassantTurn = null;
                if (this.previous) {
                    const before = this.previous.positions;
                    const squares = new Set([...Object.keys(before), ...Object.keys(positions)]);
                    const changed = [...squares].filter(square => before[square]?.type !== positions[square]?.type);
                    if (changed.length === 2) {
                        const from = changed.find(square => before[square] && !positions[square]);
                        const to = changed.find(square => positions[square] && !before[square]);
                        const pawn = from && before[from]?.type;
                        if (from && to && ['wp', 'bp'].includes(pawn) && positions[to]?.type === pawn && from[0] === to[0] && from[1] === (pawn === 'wp' ? '2' : '7') && to[1] === (pawn === 'wp' ? '4' : '5')) {
                            this.enPassant = from[0] + (pawn === 'wp' ? '3' : '6');
                            this.enPassantTurn = pawn === 'wp' ? 'b' : 'w';
                        }
                    }
                }
            }
            this.previous = { positions: structuredClone(positions), placement, turn };
            return `${placement} ${turn} ${this.rights || '-'} ${turn === this.enPassantTurn ? this.enPassant : '-'} 0 1`;
        }
    }
    PositionHistory.validatedFen = validatedFen;
    if (typeof module !== 'undefined' && module.exports) module.exports = PositionHistory;
    else root.PositionHistory = PositionHistory;
})(globalThis);
