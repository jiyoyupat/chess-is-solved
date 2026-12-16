// ChessTempo renders pieces as siblings of the eight square rows in its 2D board.
(() => {
    const pieces = { pawn: 'p', knight: 'n', bishop: 'b', rook: 'r', queen: 'q', king: 'k' };
    const squareSelector = ':scope > .ct-board-row > .ct-square[data-square-id]';

    function getBoard() {
        let largest = null;
        let largestArea = 0;
        for (const board of document.querySelectorAll('chess-board .ct-board-squares')) {
            if (board.closest('.ct-move-list-comment-board, .ct-board-squares-sample, .ct-setup-board-dialog')) continue;
            const { width, height } = board.getBoundingClientRect();
            if (width * height > largestArea && getComputedStyle(board).visibility === 'visible') {
                largest = board;
                largestArea = width * height;
            }
        }
        return largest;
    }

    function isFlipped(board) {
        return board?.querySelector(squareSelector)?.dataset.squareId === 'h1';
    }

    function gridIndex(offset) {
        if (!offset.endsWith('%')) return -1;
        const index = Number(offset.slice(0, -1)) / 12.5;
        return Number.isInteger(index) && index >= 0 && index < 8 ? index : -1;
    }

    function getPieceTypes(board) {
        if (!board || board.querySelector('.ct-promotion-selector')) return {};
        const squares = board.querySelectorAll(squareSelector);
        if (squares.length !== 64) return {};

        const types = {};
        for (const piece of board.querySelectorAll(':scope > .ct-pieceClass')) {
            const name = /\bct-piece-(white|black)(pawn|knight|bishop|rook|queen|king)\b/.exec(piece.className);
            const file = gridIndex(piece.style.left);
            const row = gridIndex(piece.style.top);
            if (!name || file < 0 || row < 0) return {};
            const square = squares[row * 8 + file].dataset.squareId;
            if (!/^[a-h][1-8]$/.test(square) || types[square]) return {};
            types[square] = name[1][0] + pieces[name[2]];
        }
        return types;
    }

    function getTurn(board) {
        const marker = board?.parentElement?.querySelector(':scope > .ct-board-to-move-marker');
        if (marker?.classList.contains('ct-board-to-move-marker-white')) return 'w';
        if (marker?.classList.contains('ct-board-to-move-marker-black')) return 'b';
        return null;
    }

    function getFen(board, pieces = getPieceTypes(board)) {
        // The accessible description updates after the visible pieces. A stale
        // field must never contribute castling or en passant to a new position.
        const heading = board?.closest('chess-board')?.querySelector('.ct-board-accessibility-description h2');
        const text = heading?.textContent.trim() || '';
        if (!text.startsWith('FEN:')) return null;
        const fen = PositionHistory.validatedFen(text.slice(4), pieces);
        const turn = getTurn(board);
        return fen && (!turn || fen.split(' ')[1] === turn) ? fen : null;
    }

    function getPromotionTarget(board, type) {
        if (!/^[qrbn]$/.test(type)) return null;
        return board?.querySelector(`.ct-promotion-selector [data-promote-char="${type}"]`) || null;
    }

    function canAutoMove(board) {
        const viewerBoard = board?.closest('chess-board.ct-pgn-viewer-board');
        return !!viewerBoard && !viewerBoard.matches(
            '[never-active]:not([never-active="false"]), [disablepiecemovement]:not([disablepiecemovement="false"]), [clickandclick="false"]'
        );
    }

    globalThis.ChessTempoAdapter = {
        getBoard, getPieceTypes, isFlipped, getTurn, getFen, getPromotionTarget, canAutoMove,
        getOverlayHost: board => board
    };
})();
