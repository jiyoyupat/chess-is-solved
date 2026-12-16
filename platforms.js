(function (root) {
    'use strict';

    const chessCom = {
        getBoard() {
            return document.querySelector('wc-chess-board, chess-board') ||
                [...document.querySelectorAll('.board')].find(board => board.querySelector('.piece'));
        },
        isFlipped(board) { return board.classList.contains('flipped'); },
        getPieceTypes(board) {
            const pieces = {};
            for (const piece of board.querySelectorAll('.piece')) {
                const classes = [...piece.classList];
                const type = classes.find(name => /^[wb][prnbqk]$/.test(name));
                const square = classes.find(name => /^square-[1-8][1-8]$/.test(name));
                if (type && square) {
                    const notation = 'abcdefgh'[Number(square[7]) - 1] + square[8];
                    pieces[notation] = type;
                }
            }
            return pieces;
        },
        getTurn(board) {
            // Analysis and replay boards identify the move currently on screen.
            if (board.id) {
                const list = document.querySelector(`wc-move-list[board-id="${CSS.escape(board.id)}"]`);
                const move = list?.querySelector('.node-highlight-content.selected')?.closest('.node');
                if (move?.classList.contains('white-move')) return 'b';
                if (move?.classList.contains('black-move')) return 'w';
            }
            const clock = document.querySelector('.clock-component.clock-player-turn');
            if (!clock) return 'w';
            return Boolean(clock.closest('.clock-bottom')) !== this.isFlipped(board) ? 'w' : 'b';
        },
        getOverlayHost(board) { return board; },
        canAutoMove() { return true; },
        getPromotionTarget(board, type, isWhite) {
            const menu = document.querySelector('.promotion-window, .promotion-area, .board-modal-container [class*="promotion"], [class*="promotion-window"]');
            const code = (isWhite ? 'w' : 'b') + type;
            const role = { q: 'queen', r: 'rook', b: 'bishop', n: 'knight' }[type];
            return menu?.querySelector(`.${code}, [data-piece="${code}"], .promotion-piece.${role}, [class*="${role}"]`);
        }
    };

    root.ChessAnalyzerPlatforms = {
        forHost(hostname) {
            const on = domain => hostname === domain || hostname.endsWith('.' + domain);
            if (on('chess.com')) return chessCom;
            if (['lichess.org', 'playstrategy.org', 'www.pychess.org'].includes(hostname)) return root.ChessgroundAdapter;
            if (on('chesstempo.com')) return root.ChessTempoAdapter;
            return null;
        }
    };
})(globalThis);
