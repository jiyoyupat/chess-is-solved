// Read the shared DOM. Chessground's per-node JavaScript properties live in the
// page's JavaScript world and are unavailable to Chrome's content scripts.
(function (root) {
    'use strict';
    const PositionHistory = root.PositionHistory || (typeof require === 'function' && require('./position.js'));

    const roles = { pawn: 'p', knight: 'n', bishop: 'b', rook: 'r', queen: 'q', king: 'k' };
    const boardSelector = [
        '.analyse__board.main-board cg-board',
        '.round__app__board.main-board cg-board',
        '.puzzle__board.main-board cg-board',
        '#mainboard cg-board'
    ].join(', ');

    function isStandardBoard(board) {
        if (board.closest('.is3d, .blindfold')) return false;
        if (!board.closest('.orientation-white, .orientation-black, .orientation-p1, .orientation-p2')) return false;
        const pychess = board.closest('body#pychess-variants');
        if (pychess) {
            return board.closest('#mainboard') && pychess.dataset.variant === 'chess' &&
                pychess.dataset.chess960?.toLowerCase() !== 'true';
        }
        const variant = board.closest('[class*="variant-"]');
        if (variant) return variant.matches('.variant-standard, .variant-fromPosition');
        // Lichess standard puzzles have no variant class. PlayStrategy puzzles
        // declare the actual game variant on the board itself.
        return board.matches('main.puzzle .puzzle__board.main-board cg-board') &&
            /(^|\.)lichess\.org$/.test(board.ownerDocument.location.hostname);
    }

    function getBoard() {
        for (const board of document.querySelectorAll(boardSelector)) {
            if (!isStandardBoard(board)) continue;
            const rect = board.getBoundingClientRect();
            if (rect.width && rect.height && Math.abs(rect.width - rect.height) < 2) return board;
        }
        return null;
    }

    function isFlipped(board) {
        return Boolean(board?.closest('.orientation-black, .orientation-p2'));
    }

    function getOverlayHost(board) {
        // The renderer owns every child of cg-board. cg-container shares its
        // size and origin and already hosts the site's own overlay layers.
        return board?.parentElement ?? null;
    }

    function squareOf(element, boardRect, flipped) {
        const rect = element.getBoundingClientRect();
        const x = (rect.left - boardRect.left) * 8 / boardRect.width;
        const y = (rect.top - boardRect.top) * 8 / boardRect.height;
        const col = Math.round(x), row = Math.round(y);
        if (!Number.isFinite(x) || !Number.isFinite(y) || col < 0 || col > 7 || row < 0 || row > 7 ||
            Math.abs(x - col) > 0.04 || Math.abs(y - row) > 0.04) return null;
        return String.fromCharCode(97 + (flipped ? 7 - col : col)) + (flipped ? row + 1 : 8 - row);
    }

    function getPieceTypes(board) {
        if (!board || board.querySelector(':scope > piece:is(.anim, .dragging, .fading)')) return {};
        const pieces = {};
        const rect = board.getBoundingClientRect();
        const flipped = isFlipped(board);
        for (const piece of board.querySelectorAll(':scope > piece:not(.ghost)')) {
            const classes = piece.classList;
            const color = classes.contains('white') || classes.contains('p1') ? 'w' :
                classes.contains('black') || classes.contains('p2') ? 'b' : null;
            const role = Object.entries(roles).find(([name, letter]) =>
                classes.contains(name) || classes.contains(letter + '-piece'));
            const square = squareOf(piece, rect, flipped);
            if (!color || !role || !square || pieces[square]) return {};
            pieces[square] = color + role[1];
        }
        return pieces;
    }

    function positionField(board) {
        const app = board?.closest('.analyse, .analysis-app, .round-app');
        return app?.querySelector('.analyse__underboard input.copyable, #fentext input#fullfen');
    }

    function getFen(board, pieces = getPieceTypes(board)) {
        const field = positionField(board);
        // A focused, editable FEN may contain an uncommitted position.
        if (!field || (!field.readOnly && field === field.ownerDocument.activeElement)) return null;
        return PositionHistory.validatedFen(field.value, pieces);
    }

    function getTurn(board, pieces = getPieceTypes(board)) {
        if (!board) return null;
        const fen = getFen(board, pieces);
        if (fen) return fen.split(' ')[1];

        // During replay the clocks may show the live game while last-move
        // squares follow the position actually displayed on the board.
        const rect = board.getBoundingClientRect();
        const flipped = isFlipped(board);
        const movedColors = new Set();
        for (const marker of board.querySelectorAll(':scope > square.last-move')) {
            const piece = pieces[squareOf(marker, rect, flipped)];
            if (piece) movedColors.add(piece[0]);
        }
        if (movedColors.size === 1) return movedColors.has('w') ? 'b' : 'w';

        const app = board.closest('.round__app, .round-app');
        const clock = app?.querySelector('.rclock.running, #clock0 .clock.running, #clock1 .clock.running');
        if (clock) {
            if (clock.classList.contains('rclock-white')) return 'w';
            if (clock.classList.contains('rclock-black')) return 'b';
            const bottom = clock.matches('.rclock-bottom, #clock1 .clock');
            return bottom !== flipped ? 'w' : 'b';
        }
        return null;
    }

    const adapter = { getBoard, isFlipped, getPieceTypes, getFen, getTurn, getOverlayHost,
        canAutoMove: () => false };
    if (typeof module !== 'undefined' && module.exports) module.exports = adapter;
    else root.ChessgroundAdapter = adapter;
})(globalThis);
