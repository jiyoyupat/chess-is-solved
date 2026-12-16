// Chess Analyzer Pro - Content Script
// Full-featured chess analysis with Stockfish engine, multi-PV, and attack detection

(function () {
    'use strict';

    // ============= PIECE DEFINITIONS =============
    const PIECE_MAP = {
        'wp': '♙', 'wn': '♘', 'wb': '♗', 'wr': '♖', 'wq': '♕', 'wk': '♔',
        'bp': '♟', 'bn': '♞', 'bb': '♝', 'br': '♜', 'bq': '♛', 'bk': '♚',
    };

    const PIECE_NAMES = {
        'wp': 'Pawn', 'wn': 'Knight', 'wb': 'Bishop', 'wr': 'Rook', 'wq': 'Queen', 'wk': 'King',
        'bp': 'Pawn', 'bn': 'Knight', 'bb': 'Bishop', 'br': 'Rook', 'bq': 'Queen', 'bk': 'King',
    };

    const platform = ChessAnalyzerPlatforms.forHost(location.hostname);
    if (!platform) return;

    const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    const RANKS = ['1', '2', '3', '4', '5', '6', '7', '8'];

    // Analysis state
    let isAnalyzing = false;
    let lastFEN = '';
    let currentLines = [];
    let autoAnalyzeEnabled = false;
    let autoMoveEnabled = false;
    let autoAnalyzeInterval = null;
    let currentAnalysisFEN = '';
    let analysisGeneration = 0;
    let activeConfig = null;
    let selectedLine = null;
    let engineFailed = false;
    let panelSuppressed = false;
    let panelController = null;
    let unmountSettings = null;
    let pendingMoveTimers = new Set();
    let moveQuality = [];
    let moveQualityFen = '';
    let lastEvaluated = null;
    const settingsStore = ChessAnalyzerSettings.createStore();
    let settings = ChessAnalyzerSettings.normalize();
    const positionHistory = new PositionHistory();
    let trackedBoard = null;
    const engine = new AnalyzerEngine(async () => {
        const status = await chrome.runtime.sendMessage({ action: 'prepareEngine' });
        if (!status?.ready) throw new Error(status?.error || 'Engine unavailable. Reload the extension.');
        const port = chrome.runtime.connect({ name: 'stockfish' });
        const worker = {
            postMessage: command => port.postMessage(command),
            terminate: () => port.disconnect()
        };
        port.onMessage.addListener(data => {
            if (typeof data === 'string') worker.onmessage?.({ data });
            else if (data?.error) worker.onerror?.({ message: data.error });
        });
        port.onDisconnect.addListener(() => {
            const message = chrome.runtime.lastError?.message || 'Engine disconnected. Try again.';
            worker.onerror?.({ message });
        });
        return worker;
    });

    function getBoard() { return platform.getBoard() || null; }

    // ============= SQUARE UTILITIES =============
    function notationToIndex(sq) {
        const file = sq.charCodeAt(0) - 97; // a=0
        const rank = parseInt(sq[1]) - 1;   // 1=0
        return { file, rank };
    }

    function indexToNotation(file, rank) {
        if (file < 0 || file > 7 || rank < 0 || rank > 7) return null;
        return FILES[file] + RANKS[rank];
    }

    function isBoardFlipped(board = getBoard()) {
        return board ? platform.isFlipped(board) : false;
    }

    function squareCenter(square, flipped) {
        const { file, rank } = notationToIndex(square);
        return {
            x: ((flipped ? 7 - file : file) + 0.5) / 8,
            y: ((flipped ? rank : 7 - rank) + 0.5) / 8
        };
    }

    function getBoardPosition(board = getBoard()) {
        return describePieces(board ? platform.getPieceTypes(board) : {});
    }

    function describePieces(types) {
        const positions = {};
        for (const [square, type] of Object.entries(types)) {
            positions[square] = { type, symbol: PIECE_MAP[type], name: PIECE_NAMES[type], color: type[0] };
        }
        return positions;
    }

    // ============= ATTACK DETECTION =============
    // Get all squares a piece can attack
    function getAttackedSquares(positions, square, piece) {
        const { file, rank } = notationToIndex(square);
        const color = piece.color;
        const pieceType = piece.type[1]; // p, n, b, r, q, k
        const attacks = [];

        const addIfValid = (f, r) => {
            const sq = indexToNotation(f, r);
            if (sq) attacks.push(sq);
        };

        const addSlidingAttacks = (directions) => {
            for (const [df, dr] of directions) {
                for (let i = 1; i < 8; i++) {
                    const nf = file + df * i;
                    const nr = rank + dr * i;
                    const sq = indexToNotation(nf, nr);
                    if (!sq) break;
                    attacks.push(sq);
                    if (positions[sq]) break; // Blocked by piece
                }
            }
        };

        switch (pieceType) {
            case 'p': // Pawn attacks diagonally
                const dir = color === 'w' ? 1 : -1;
                addIfValid(file - 1, rank + dir);
                addIfValid(file + 1, rank + dir);
                break;

            case 'n': // Knight
                const knightMoves = [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]];
                for (const [df, dr] of knightMoves) {
                    addIfValid(file + df, rank + dr);
                }
                break;

            case 'b': // Bishop
                addSlidingAttacks([[-1, -1], [-1, 1], [1, -1], [1, 1]]);
                break;

            case 'r': // Rook
                addSlidingAttacks([[-1, 0], [1, 0], [0, -1], [0, 1]]);
                break;

            case 'q': // Queen
                addSlidingAttacks([[-1, -1], [-1, 1], [1, -1], [1, 1], [-1, 0], [1, 0], [0, -1], [0, 1]]);
                break;

            case 'k': // King
                const kingMoves = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];
                for (const [df, dr] of kingMoves) {
                    addIfValid(file + df, rank + dr);
                }
                break;
        }

        return attacks;
    }

    // Analyze attacks and defenses for all pieces
    function analyzeAttacksDefenses(positions) {
        const analysis = {};

        // For each square, calculate who attacks it
        const attackedBy = {}; // square -> { w: [], b: [] }

        for (const [square, piece] of Object.entries(positions)) {
            const attacks = getAttackedSquares(positions, square, piece);
            for (const targetSq of attacks) {
                if (!attackedBy[targetSq]) {
                    attackedBy[targetSq] = { w: [], b: [] };
                }
                attackedBy[targetSq][piece.color].push({ square, piece });
            }
        }

        // Now analyze each piece
        for (const [square, piece] of Object.entries(positions)) {
            const attackers = attackedBy[square] || { w: [], b: [] };
            const enemyColor = piece.color === 'w' ? 'b' : 'w';
            const friendlyColor = piece.color;

            const isUnderAttack = attackers[enemyColor].length > 0;
            const isDefended = attackers[friendlyColor].length > 0;

            analysis[square] = {
                ...piece,
                isUnderAttack,
                isDefended,
                attackers: attackers[enemyColor],
                defenders: attackers[friendlyColor],
                status: isUnderAttack ? (isDefended ? 'defended' : 'hanging') : 'safe'
            };
        }

        return analysis;
    }

    // ============= FEN CONVERSION =============
    function readPosition() {
        const board = getBoard();
        if (trackedBoard !== board) {
            trackedBoard = board;
            positionHistory.reset();
        }
        if (!board) return { positions: {}, fen: '', board, turn: null };

        const types = platform.getPieceTypes(board);
        const positions = describePieces(types);
        const siteFen = platform.getFen?.(board, types);
        const siteTurn = siteFen?.split(' ')[1] || platform.getTurn(board, types);
        // Auto = the side at the bottom of the board, i.e. the side we play.
        // Fall back to the site's turn only if that position is not valid.
        const bottom = isBoardFlipped(board) ? 'b' : 'w';
        const candidates = settings.sideToMove === 'auto' ? [bottom, siteTurn] : [settings.sideToMove];
        const turn = candidates.find(side => side && positionIsValid(positions, side)) || candidates[0];
        let fen = '';
        if (turn && positionIsValid(positions, turn)) {
            fen = positionHistory.fen(positions, turn);
            if (siteFen) {
                const fields = siteFen.split(' ');
                // An en passant capture is available only to the actual side to move.
                if (fields[1] !== turn) { fields[1] = turn; fields[3] = '-'; }
                fen = fields.join(' ');
            }
        }
        return { positions, fen, board, turn };
    }

    // ============= STOCKFISH ENGINE =============
    // The stockfish.js file is a self-contained worker that speaks UCI protocol
    function cancelAnalysis() {
        analysisGeneration++;
        engine.cancel();
        isAnalyzing = false;
        pendingMoveTimers.forEach(clearTimeout);
        pendingMoveTimers.clear();
    }

    function positionIsValid(positions, turn) {
        const entries = Object.entries(positions);
        const whiteKing = entries.filter(([, piece]) => piece.type === 'wk');
        const blackKing = entries.filter(([, piece]) => piece.type === 'bk');
        if (whiteKing.length !== 1 || blackKing.length !== 1 || entries.length > 32) return false;
        if (entries.some(([square, piece]) => piece.type[1] === 'p' && /[18]$/.test(square))) return false;
        // The player who just moved cannot have left their own king in check.
        const otherKing = turn === 'w' ? blackKing[0][0] : whiteKing[0][0];
        return !entries.some(([square, piece]) => piece.color === turn && getAttackedSquares(positions, square, piece).includes(otherKing));
    }


    function parseEngineInfo(info) {
        // Parse: info depth 15 multipv 1 score cp 45 nodes 234567 pv e2e4 e7e5 ...
        const depthMatch = info.match(/depth (\d+)/);
        const multiPvMatch = info.match(/multipv (\d+)/);
        const scoreMatch = info.match(/score (cp|mate) (-?\d+)/);
        const pvMatch = info.match(/ pv (.+)/);

        // At minimum we need depth and pv
        if (!depthMatch || !pvMatch) return;

        const depth = parseInt(depthMatch[1]);
        const pvIndex = multiPvMatch ? parseInt(multiPvMatch[1]) - 1 : 0;
        const moves = pvMatch[1].trim().split(/\s+/);
        if (pvIndex < 0 || pvIndex >= 4 || !moves.every(move => /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(move))) return;
        const score = scoreMatch ? {
            type: scoreMatch[1],
            value: parseInt(scoreMatch[2])
        } : { type: 'cp', value: 0 };

        // Store this line
        if (!currentLines[pvIndex] || currentLines[pvIndex].depth <= depth) {
            currentLines[pvIndex] = {
                depth,
                score,
                moves,
                move: moves[0]
            };
        }

        // Update display LIVE on ANY variation update
        // We want to see moves immediately, even if they aren't the primary line yet
        if (depth > oldDepth) {
            oldDepth = depth;
            updateDepthDisplay(depth);
        }

        // Skill Level chooses a move at search completion. Showing PV 1 here
        // would leak a full-strength suggestion instead of the chosen level.
        if (!activeConfig?.limited) {
            displayAnalysisLines();
            highlightAnalysisMoves(currentLines);
        }
    }

    let oldDepth = 0;

    async function analyzePosition() {
        // During a promotion the site can briefly show a pawn on the last rank.
        if (!autoAnalyzeEnabled || engineFailed || pendingMoveTimers.size) return;
        const { positions, fen, board, turn } = readPosition();
        if (!fen) {
            if (isAnalyzing) cancelAnalysis();
            lastFEN = '';
            currentLines = [];
            selectedLine = null;
            moveQuality = [];
            highlightAnalysisMoves([]);
            const needsTurn = !turn && Object.keys(positions).length > 0;
            updateEngineStatus(needsTurn ? 'Choose the side to move' : 'Waiting for a valid board');
            const container = document.querySelector('.cpp-analysis-lines');
            if (container) container.textContent = needsTurn
                ? 'Select White or Black in the Side to move setting.'
                : 'Waiting for a complete chess position.';
            return;
        }
        if (fen === lastFEN) return;
        if (isAnalyzing) cancelAnalysis();
        const generation = ++analysisGeneration;
        lastFEN = fen;
        currentAnalysisFEN = fen;
        isAnalyzing = true;
        currentLines = [];
        selectedLine = null;
        moveQuality = [];
        oldDepth = 0;
        activeConfig = ChessAnalyzerSettings.engineConfig(settings);
        const searchSettings = settings;
        highlightAnalysisMoves([]);
        displayAnalysisLines();
        updateDepthDisplay(0);
        updateEngineStatus(engine.ready ? 'Thinking…' : 'Loading engine…');
        try {
            const move = await engine.analyze(fen, activeConfig, info => {
                if (generation === analysisGeneration) parseEngineInfo(info);
            });
            if (generation !== analysisGeneration || !autoAnalyzeEnabled) return;
            if (getBoard() !== board || fen !== readPosition().fen) { lastFEN = ''; return; }
            if (!move) {
                currentLines = [];
                highlightAnalysisMoves([]);
                document.querySelector('.cpp-analysis-lines').textContent = 'No legal moves — checkmate or stalemate.';
                updateEngineStatus('Game over');
                return;
            }
            selectedLine = currentLines.find(line => line?.move === move) || { move, moves: [move], score: null };
            isAnalyzing = false;
            const opponentErred = activeConfig.limited ? false : noteEvaluation(positions, turn, currentLines[0]?.score);
            updateEngineStatus(activeConfig.limited ? `Safe mode · ≈${activeConfig.rating}` : 'Done');
            displayAnalysisLines();
            highlightAnalysisMoves(activeConfig.limited ? [selectedLine] : currentLines);
            if (autoMoveEnabled) executeMove(move);
            // Progress is awarded once per recent distinct position, only after
            // an accepted result. Changes while the search ran cancel that job.
            if (searchSettings.safeMode && searchSettings.progressive) {
                settingsStore.update(value => ChessAnalyzerSettings.recordPosition(value, fen)).catch(() => {
                    updateEngineStatus('Analysis ready · progress could not be saved');
                });
            }
            if (qualityEnabled() && !autoMoveEnabled && turn === (isBoardFlipped(board) ? 'b' : 'w')) {
                // Second search: rank every legal move so the weaker ones can be labelled.
                isAnalyzing = true;
                updateEngineStatus('Rating moves…');
                const sets = new Map();
                try {
                    await engine.analyze(fen, { ...activeConfig, multiPV: QUALITY_MULTIPV }, info => {
                        if (generation === analysisGeneration) collectQualityInfo(info, sets);
                    });
                } catch (error) {
                    if (error.name === 'AbortError' || generation !== analysisGeneration) return;
                    updateEngineStatus('Done · move ratings unavailable');
                    return;
                }
                if (generation !== analysisGeneration || !autoAnalyzeEnabled) return;
                if (getBoard() !== board || fen !== readPosition().fen) { lastFEN = ''; return; }
                moveQuality = classifyMoves(pickQualityScores(sets), positions, opponentErred);
                moveQualityFen = fen;
                updateEngineStatus('Done');
                highlightAnalysisMoves(currentLines);
            }
        } catch (error) {
            if (error.name === 'AbortError' || generation !== analysisGeneration) return;
            engineFailed = true;
            updateEngineStatus('Engine unavailable');
            const container = document.querySelector('.cpp-analysis-lines');
            if (container) container.textContent = error.message || 'Analysis failed. Try again.';
            const retry = document.querySelector('.cpp-retry');
            if (retry) retry.hidden = false;
        } finally {
            if (generation === analysisGeneration) isAnalyzing = false;
        }
    }

    // ============= MOVE QUALITY =============
    const QUALITY_MULTIPV = 64;
    const QUALITY = {
        brilliant: { color: '#22d3ee', icon: '!!', label: 'Brilliant' },
        inaccuracy: { color: '#facc15', icon: '?!', label: 'Inaccuracy' },
        mistake: { color: '#fb923c', icon: '?', label: 'Mistake' },
        miss: { color: '#e879f9', icon: '×', label: 'Miss' },
        blunder: { color: '#b91c1c', icon: '??', label: 'Blunder' }
    };
    const QUALITY_DRAW_ORDER = ['inaccuracy', 'mistake', 'miss', 'blunder', 'brilliant'];
    const PIECE_VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 100 };

    function qualityWanted() {
        return !settings.safeMode && (settings.showQualityArrows || settings.showQualityIcons);
    }

    function qualityEnabled() {
        return qualityWanted() && !activeConfig?.limited;
    }

    function qualityVisible() {
        return qualityWanted() && !activeConfig?.limited && moveQuality.length > 0 && moveQualityFen === currentAnalysisFEN;
    }

    function scoreToCp(score) {
        if (score.type !== 'mate') return score.value;
        return score.value > 0 ? 100000 - score.value * 100 : -100000 - score.value * 100;
    }

    // Expected score (0-100) for the side the engine score belongs to.
    function winPercent(cp) {
        return 100 / (1 + Math.exp(-0.00368208 * cp));
    }

    function boardDifference(a, b) {
        let count = 0;
        for (const square of new Set([...Object.keys(a), ...Object.keys(b)])) {
            if (a[square]?.type !== b[square]?.type) count++;
        }
        return count;
    }

    // Remembers the last evaluation and reports whether the opponent's last
    // move gave away a clear part of their winning chances.
    function noteEvaluation(positions, turn, score) {
        if (!score) return false;
        const wp = winPercent(scoreToCp(score));
        const previous = lastEvaluated;
        let opponentErred = false;
        if (previous && previous.turn !== turn) {
            const changed = boardDifference(previous.positions, positions);
            if (changed >= 1 && changed <= 4) opponentErred = previous.wp - (100 - wp) >= 10;
        }
        lastEvaluated = { turn, positions, wp };
        return opponentErred;
    }

    function collectQualityInfo(info, sets) {
        if (/ (lowerbound|upperbound)/.test(info)) return;
        const depth = info.match(/ depth (\d+)/);
        const score = info.match(/ score (cp|mate) (-?\d+)/);
        const move = info.match(/ pv ([a-h][1-8][a-h][1-8][qrbn]?)/);
        if (!depth || !score || !move) return;
        const value = parseInt(score[2]);
        if (!sets.has(+depth[1])) sets.set(+depth[1], new Map());
        sets.get(+depth[1]).set(move[1], scoreToCp({ type: score[1], value }));
    }

    // Use the deepest iteration in which every root move was reported.
    function pickQualityScores(sets) {
        let most = 0;
        sets.forEach(set => { most = Math.max(most, set.size); });
        let picked = null;
        let pickedDepth = -1;
        sets.forEach((set, depth) => {
            if (set.size === most && depth > pickedDepth) { picked = set; pickedDepth = depth; }
        });
        return picked;
    }

    // Heuristic: the moved piece can be captured and the exchange loses at
    // least two points of material. Pins and discovered attacks are ignored.
    function isSacrifice(move, positions) {
        const from = move.slice(0, 2);
        const to = move.slice(2, 4);
        const piece = positions[from];
        if (!piece || !['n', 'b', 'r', 'q'].includes(piece.type[1])) return false;
        const moved = PIECE_VALUE[piece.type[1]];
        const captured = positions[to] ? PIECE_VALUE[positions[to].type[1]] % 100 : 0;
        const after = { ...positions };
        delete after[from];
        after[to] = piece;
        let defended = false;
        const attackers = [];
        for (const [square, other] of Object.entries(after)) {
            if (square === to || !getAttackedSquares(after, square, other).includes(to)) continue;
            if (other.color === piece.color) defended = true;
            else attackers.push(PIECE_VALUE[other.type[1]]);
        }
        const capturers = defended ? attackers.filter(value => value < 100) : attackers;
        if (!capturers.length) return false;
        const recovered = defended ? Math.min(...capturers) : 0;
        return captured + recovered - moved <= -2;
    }

    function classifyMoves(scores, positions, opponentErred) {
        if (!scores || scores.size < 2) return [];
        let bestCp = -Infinity;
        scores.forEach(cp => { bestCp = Math.max(bestCp, cp); });
        const bestWp = winPercent(bestCp);
        const result = [];
        scores.forEach((cp, move) => {
            if (move.length === 5 && move[4] !== 'q') return;
            const wp = winPercent(cp);
            const loss = bestWp - wp;
            let cls = null;
            if (loss < 2) {
                if (wp >= 45 && bestWp <= 92 && isSacrifice(move, positions)) cls = 'brilliant';
            } else if (loss >= 10) {
                if ((opponentErred || bestWp >= 85) && loss < 30) cls = 'miss';
                else cls = loss >= 20 ? 'blunder' : 'mistake';
            } else if (loss >= 5) {
                cls = 'inaccuracy';
            }
            if (cls) result.push({ move, cls, loss });
        });
        return result;
    }

    function qualityLegendHtml() {
        return QUALITY_DRAW_ORDER.slice().reverse().map(key =>
            `<div class="cpp-legend-item"><span class="cpp-legend-icon" style="background:${QUALITY[key].color}"></span><span>${QUALITY[key].icon} ${QUALITY[key].label}</span></div>`
        ).join('');
    }

    // ============= DISPLAY FUNCTIONS =============
    function formatMove(move) {
        if (!move || move.length < 4) return move || '-';
        const from = move.substring(0, 2);
        const to = move.substring(2, 4);
        const promotion = move.length > 4 ? '=' + move[4].toUpperCase() : '';
        return `${from}→${to}${promotion}`;
    }

    function formatScore(score, forWhite = true) {
        if (!score) return '?';

        let value = score.value;
        // Adjust for perspective
        const turn = currentAnalysisFEN.split(' ')[1] || 'w';
        if (turn === 'b') value = -value;

        if (score.type === 'mate') {
            return value > 0 ? `#${value}` : `#${value}`;
        } else {
            const pawns = (value / 100).toFixed(1);
            return value >= 0 ? `+${pawns}` : pawns;
        }
    }

    function getEvaluationMessage(score) {
        if (!score) return { text: 'Suggestion ready', icon: '', class: 'neutral' };

        const turn = currentAnalysisFEN.split(' ')[1] || 'w';
        const amPlayingWhite = !isBoardFlipped();

        let value = score.value;
        // Adjust for the side to move
        if (turn === 'b') value = -value;

        // Now adjust for user's perspective (positive = good for user)
        if (!amPlayingWhite) value = -value;

        if (score.type === 'mate') {
            if (value > 0) {
                return { text: `Mate in ${Math.abs(score.value)}`, icon: '💀', class: 'winning' };
            } else {
                return { text: `Getting mated in ${Math.abs(score.value)}`, icon: '💀', class: 'losing' };
            }
        }

        const pawns = value / 100;

        if (pawns >= 5) return { text: 'Winning! Huge advantage', icon: '', class: 'winning' };
        if (pawns >= 3) return { text: 'Great position! Clear advantage', icon: '', class: 'winning' };
        if (pawns >= 1.5) return { text: 'Good position, you\'re ahead', icon: '', class: 'good' };
        if (pawns >= 0.5) return { text: 'Slight advantage for you', icon: '', class: 'good' };
        if (pawns > -0.5) return { text: 'Equal position', icon: '', class: 'neutral' };
        if (pawns > -1.5) return { text: 'Opponent has slight edge', icon: '', class: 'bad' };
        if (pawns > -3) return { text: 'Opponent has advantage', icon: '', class: 'bad' };
        if (pawns > -5) return { text: 'Difficult position', icon: '', class: 'losing' };
        return { text: 'Critical! Major disadvantage', icon: '', class: 'losing' };
    }

    function updateEngineStatus(status) {
        const el = document.querySelector('.cpp-engine-status');
        if (el) el.textContent = status;
    }

    function updateDepthDisplay(depth) {
        const el = document.querySelector('.cpp-analysis-depth');
        if (el) el.textContent = `Depth ${depth}/${activeConfig?.depth || settings.analysisDepth}`;
    }

    function updateEvalBar() {
        const bar = document.querySelector('.cpp-eval-bar');
        if (!bar) return;
        const fill = bar.querySelector('.cpp-eval-fill');
        const num = bar.querySelector('.cpp-eval-num');
        // Safe mode hides the full-strength line, so the bar must not reveal it.
        const line = activeConfig?.limited ? null : currentLines[0];
        if (!line?.score) {
            fill.style.width = '50%';
            num.textContent = '–';
            num.className = 'cpp-eval-num cpp-eval-num-dark';
            bar.setAttribute('aria-label', 'Evaluation unavailable');
            bar.title = activeConfig?.limited ? 'Hidden in Safe mode' : 'Waiting for analysis';
            return;
        }
        // Engine scores are from the side to move; the bar is always White's view.
        let value = line.score.value;
        if (currentAnalysisFEN.split(' ')[1] === 'b') value = -value;
        let percent;
        let label;
        if (line.score.type === 'mate') {
            percent = value > 0 ? 100 : value < 0 ? 0 : 50;
            label = value === 0 ? 'M0' : `${value > 0 ? '+' : '-'}M${Math.abs(value)}`;
        } else {
            percent = 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * value)) - 1);
            label = (value >= 0 ? '+' : '') + (value / 100).toFixed(1);
        }
        fill.style.width = percent.toFixed(1) + '%';
        num.textContent = label;
        // Keep the label on the side of the bar where it stays readable.
        num.className = 'cpp-eval-num ' + (percent >= 50 ? 'cpp-eval-num-dark' : 'cpp-eval-num-light');
        bar.setAttribute('aria-label', `Evaluation ${label} for White`);
        bar.title = `${label} (White's view) · White ${Math.round(percent)}%`;
    }

    function displayAnalysisLines() {
        const container = document.querySelector('.cpp-analysis-lines');
        if (!container) return;
        updateEvalBar();
        if (!settings.showMoveHints) {
            container.innerHTML = '<div class="cpp-no-analysis">Move hints are hidden. Turn them on in Settings.</div>';
            return;
        }

        if (currentLines.length === 0 || (activeConfig?.limited && !selectedLine)) {
            container.innerHTML = '<div class="cpp-no-analysis">Analyzing position...</div>';
            return;
        }

        const bestLine = activeConfig?.limited ? selectedLine : currentLines[0];
        const evalMsg = getEvaluationMessage(bestLine?.score);

        let html = `
            <div class="cpp-eval-message cpp-eval-${evalMsg.class}">
                <span class="cpp-eval-icon">${evalMsg.icon}</span>
                <span class="cpp-eval-text">${evalMsg.text}</span>
            </div>
        `;

        html += '<div class="cpp-best-move-display">';
        if (bestLine) {
            const scoreStr = formatScore(bestLine.score);
            html += `<span class="cpp-best-label">${activeConfig?.limited ? 'Suggested move:' : 'Best move:'}</span> <span class="cpp-best-move">${formatMove(bestLine.move)}</span> <span class="cpp-best-eval">${bestLine.score ? `(${scoreStr})` : ''}</span>`;
        }
        html += '</div>';

        container.innerHTML = html;
    }

    function highlightAnalysisMoves(lines) {
        document.querySelectorAll('.cpp-best-move-arrow').forEach(el => el.remove());
        const showTop = !!lines && lines.length > 0 && settings.showMoveHints;
        const quality = qualityVisible() ? moveQuality : [];
        if (!showTop && !quality.length) return;

        const board = getBoard();
        if (!board) return;

        const flipped = isBoardFlipped(board);
        // A fixed viewBox keeps arrows and labels aligned when the site resizes.
        function getSquareCoords(square) {
            const { x, y } = squareCenter(square, flipped);
            return { x: x * 480, y: y * 480 };
        }

        const arrowContainer = document.createElement('div');
        arrowContainer.className = 'cpp-best-move-arrow';
        arrowContainer.dataset.flipped = String(flipped);
        arrowContainer.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:90;';

        const colors = ['#22c55e', '#f97316', '#ef4444']; // Green, Orange, Red
        let svgContent = `<defs>`;

        // Create markers for each color
        colors.forEach((color, i) => {
            svgContent += `
                <marker id="cpp-arrow-${i}" markerWidth="10" markerHeight="7" refX="9" refY="3.5" orient="auto">
                    <polygon points="0 0, 10 3.5, 0 7" fill="${color}" />
                </marker>`;
        });
        for (const [key, style] of Object.entries(QUALITY)) {
            svgContent += `
                <marker id="cpp-q-${key}" markerWidth="10" markerHeight="7" refX="9" refY="3.5" orient="auto">
                    <polygon points="0 0, 10 3.5, 0 7" fill="${style.color}" />
                </marker>`;
        }
        svgContent += `</defs>`;

        // Quality marks go first so the engine's top arrows stay on top.
        const topMoves = new Set(showTop ? lines.slice(0, 3).map(line => line?.move) : []);
        const marks = QUALITY_DRAW_ORDER.flatMap(key => quality.filter(item => item.cls === key));
        for (const item of marks) {
            const style = QUALITY[item.cls];
            const from = squareCenter(item.move.slice(0, 2), flipped);
            const to = squareCenter(item.move.slice(2, 4), flipped);
            const [x1, y1, x2, y2] = [from.x * 480, from.y * 480, to.x * 480, to.y * 480];
            if (settings.showQualityArrows && !topMoves.has(item.move)) {
                svgContent += `
                    <line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${style.color}" stroke-width="3.5"
                        stroke-opacity="0.85" stroke-dasharray="9 6" stroke-linecap="round" marker-end="url(#cpp-q-${item.cls})"/>`;
            }
            if (settings.showQualityIcons) {
                const cx = Math.min(468, Math.max(12, x2 + 21));
                const cy = Math.min(468, Math.max(12, y2 - 21));
                svgContent += `
                    <circle cx="${cx}" cy="${cy}" r="11" fill="${style.color}" stroke="#ffffff" stroke-width="1.5"/>
                    <text x="${cx}" y="${cy}" font-size="13" font-weight="700" fill="#ffffff" text-anchor="middle"
                        dominant-baseline="central" font-family="Arial, sans-serif">${style.icon}</text>`;
            }
        }

        // Draw arrows (reverse order so best is on top)
        for (let i = (showTop ? Math.min(lines.length, 3) : 0) - 1; i >= 0; i--) {
            const line = lines[i];
            if (!line || !line.move) continue;

            const from = line.move.substring(0, 2);
            const to = line.move.substring(2, 4);
            const fromCoords = getSquareCoords(from);
            const toCoords = getSquareCoords(to);
            const color = colors[i] || colors[0];
            const scoreStr = formatScore(line.score);

            svgContent += `
                <line x1="${fromCoords.x}" y1="${fromCoords.y}" x2="${toCoords.x}" y2="${toCoords.y}" 
                    stroke="${color}" stroke-width="${6 - i}" stroke-opacity="0.9" 
                    marker-end="url(#cpp-arrow-${i})" stroke-linecap="round"/>
                <circle cx="${fromCoords.x}" cy="${fromCoords.y}" r="${6 - i}" fill="${color}" fill-opacity="0.6"/>
            `;

            // Add score label HTML element (outside SVG for easier styling/layering)
            const label = document.createElement('div');
            label.className = 'cpp-score-label';
            label.textContent = scoreStr;
            label.style.cssText = `
                position: absolute;
                left: ${toCoords.x / 4.8}%;
                top: ${toCoords.y / 4.8}%;
                transform: translate(-50%, -150%);
                background: ${color};
                color: white;
                padding: 2px 6px;
                border-radius: 4px;
                font-size: 10px;
                font-weight: bold;
                pointer-events: none;
                z-index: 100;
                box-shadow: 0 2px 4px rgba(0,0,0,0.3);
            `;
            arrowContainer.appendChild(label);
        }

        const svgEl = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svgEl.setAttribute('viewBox', '0 0 480 480');
        svgEl.setAttribute('preserveAspectRatio', 'none');
        svgEl.setAttribute('width', '100%');
        svgEl.setAttribute('height', '100%');
        svgEl.style.position = 'absolute';
        svgEl.style.top = '0';
        svgEl.style.left = '0';
        svgEl.innerHTML = svgContent;

        arrowContainer.insertBefore(svgEl, arrowContainer.firstChild);
        appendOverlay(board, arrowContainer);
    }

    // ============= AUTO MOVE =============
    function scheduleMove(callback, delay) {
        const generation = analysisGeneration;
        const timer = setTimeout(() => {
            pendingMoveTimers.delete(timer);
            if (autoMoveEnabled && autoAnalyzeEnabled && generation === analysisGeneration) callback();
        }, delay);
        pendingMoveTimers.add(timer);
    }

    function executeMove(move) {
        if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(move || '')) return;

        const { board, turn, fen } = readPosition();
        if (!board || !canAutoMove(board) || fen !== currentAnalysisFEN) return;
        const flipped = isBoardFlipped(board);
        if (turn !== (flipped ? 'b' : 'w')) return;

        function clickSquare(square) {
            const rect = board.getBoundingClientRect();
            const center = squareCenter(square, flipped);
            const x = rect.left + center.x * rect.width;
            const y = rect.top + center.y * rect.height;
            const target = document.elementFromPoint(x, y);
            if (!target || !board.contains(target)) return false;
            clickAt(target, x, y);
            return true;
        }

        if (!clickSquare(move.slice(0, 2))) return;
        scheduleMove(() => {
            if (getBoard() !== board || isBoardFlipped(board) !== flipped || readPosition().fen !== fen) return;
            if (clickSquare(move.slice(2, 4)) && move.length === 5) {
                const tryPromotion = attempt => {
                    if (getBoard() !== board) return;
                    const choice = platform.getPromotionTarget(board, move[4], turn === 'w');
                    if (choice) {
                        const rect = choice.getBoundingClientRect();
                        clickAt(choice, rect.left + rect.width / 2, rect.top + rect.height / 2);
                    }
                    else if (attempt < 5) scheduleMove(() => tryPromotion(attempt + 1), 150);
                };
                scheduleMove(() => tryPromotion(1), 150);
            }
        }, 150);
    }

    function canAutoMove(board) {
        return !!board && platform.canAutoMove(board);
    }

    function clickAt(element, x, y) {
        const pointerOpts = {
            bubbles: true,
            cancelable: true,
            view: window,
            clientX: x,
            clientY: y,
            pointerId: 1,
            width: 1,
            height: 1,
            pressure: 0.5,
            isPrimary: true
        };

        const mouseOpts = {
            bubbles: true,
            cancelable: true,
            view: window,
            clientX: x,
            clientY: y,
            buttons: 1
        };

        element.dispatchEvent(new PointerEvent('pointerover', pointerOpts));
        element.dispatchEvent(new PointerEvent('pointerenter', pointerOpts));
        element.dispatchEvent(new MouseEvent('mouseover', mouseOpts));

        element.dispatchEvent(new PointerEvent('pointerdown', pointerOpts));
        element.dispatchEvent(new MouseEvent('mousedown', mouseOpts));

        // Short delay between down and up/click often helps
        scheduleMove(() => {
            element.dispatchEvent(new PointerEvent('pointerup', pointerOpts));
            element.dispatchEvent(new MouseEvent('mouseup', mouseOpts));
            element.dispatchEvent(new MouseEvent('click', mouseOpts));
        }, 50);
    }

    // ============= CREATE PANEL =============
    function createPanel({ minimized = false } = {}) {
        const existingPanel = document.getElementById('chess-position-panel');
        if (existingPanel) return existingPanel;
        panelSuppressed = false;
        engineFailed = false;
        panelController = new AbortController();

        const panel = document.createElement('div');
        panel.id = 'chess-position-panel';
        panel.innerHTML = `
            <div class="cpp-header">
                <div class="cpp-title-wrapper">
                    <img src="${chrome.runtime.getURL('icons/crown.png')}" class="cpp-logo" alt="Logo">
                    <span class="cpp-title">Chess Analyzer Pro</span>
                </div>
                <div class="cpp-controls">
                    <button class="cpp-btn cpp-minimize" title="Minimize">−</button>
                    <button class="cpp-btn cpp-close" title="Close">×</button>
                </div>
            </div>
            <div class="cpp-eval-bar" role="img" aria-label="Evaluation unavailable"><div class="cpp-eval-fill"></div><span class="cpp-eval-num">–</span></div>
            <div class="cpp-content">
                <!-- Engine Analysis Section -->
                <div class="cpp-analysis-section">
                    <div class="cpp-analysis-header"><span class="cpp-engine-status" role="status">Starting engine…</span><span class="cpp-analysis-depth"></span></div>
                    <div class="cpp-analysis-lines">
                        <div class="cpp-no-analysis">Starting engine...</div>
                    </div>
                    <div class="cpp-auto-analyze">
                        <label><input type="checkbox" id="auto-move-cb"> Auto-move</label>
                    </div>
                    <button class="cpp-retry" type="button" hidden>Retry engine</button>
                </div>

                <div class="cpp-settings-mount"></div>

                <!-- Legend/Help Section -->
                <div class="cpp-legend-section">
                    <div class="cpp-legend-title">Guide</div>
                    <div class="cpp-legend-items">
                        <div class="cpp-legend-item">
                            <span class="cpp-legend-icon cpp-legend-arrow"></span>
                            <span>Green arrow = Suggested move</span>
                        </div>
                        <div class="cpp-legend-item">
                            <span class="cpp-legend-icon cpp-legend-hanging"></span>
                            <span>Red = Piece under attack (undefended)</span>
                        </div>
                        <div class="cpp-legend-item">
                            <span class="cpp-legend-icon cpp-legend-defended"></span>
                            <span>Orange = Piece under attack (defended)</span>
                        </div>
                    </div>
                    <div class="cpp-quality-legend" hidden>
                        <div class="cpp-legend-title">Move quality (dashed)</div>
                        <div class="cpp-legend-items">${qualityLegendHtml()}</div>
                    </div>
                </div>

                

            </div>
        `;
        document.body.appendChild(panel);
        if (minimized) {
            panel.classList.add('cpp-minimized');
            panel.querySelector('.cpp-minimize').textContent = '+';
        }

        makeDraggable(panel);
        unmountSettings = mountAnalyzerSettings(panel.querySelector('.cpp-settings-mount'), settingsStore);

        // Event listeners
        panel.querySelector('.cpp-close').addEventListener('click', closePanel);

        panel.querySelector('.cpp-minimize').addEventListener('click', () => {
            panel.classList.toggle('cpp-minimized');
            panel.querySelector('.cpp-minimize').textContent =
                panel.classList.contains('cpp-minimized') ? '+' : '−';
        });


        autoAnalyzeEnabled = true;
        lastFEN = '';
        settingsStore.ready.then(() => {
            if (!panel.isConnected) return;
            settings = settingsStore.get();
            analyzePosition();
            autoAnalyzeInterval = setInterval(() => { analyzePosition(); updatePanel(); }, 1000);
        }).catch(() => {
            if (panel.isConnected) updateEngineStatus('Settings unavailable · reload extension');
        });

        panel.querySelector('#auto-move-cb').addEventListener('change', (e) => {
            autoMoveEnabled = e.target.checked;
            if (!autoMoveEnabled) {
                pendingMoveTimers.forEach(clearTimeout);
                pendingMoveTimers.clear();
            }
            if (autoMoveEnabled && !isAnalyzing) {
                lastFEN = '';
                analyzePosition();
            }
        });

        panel.querySelector('.cpp-retry').addEventListener('click', () => {
            engineFailed = false;
            lastFEN = '';
            panel.querySelector('.cpp-retry').hidden = true;
            analyzePosition();
        });
        updatePanel();

        return panel;
    }

    function makeDraggable(element) {
        const header = element.querySelector('.cpp-header');
        let isDragging = false;
        let startX, startY, initialX, initialY;

        header.addEventListener('mousedown', (e) => {
            if (e.target.classList.contains('cpp-btn')) return;
            isDragging = true;
            startX = e.clientX;
            startY = e.clientY;
            const rect = element.getBoundingClientRect();
            initialX = rect.left;
            initialY = rect.top;
        });

        document.addEventListener('mousemove', (e) => {
            if (!isDragging) return;
            element.style.left = Math.max(0, Math.min(window.innerWidth - element.offsetWidth, initialX + e.clientX - startX)) + 'px';
            element.style.top = Math.max(0, Math.min(window.innerHeight - 48, initialY + e.clientY - startY)) + 'px';
            element.style.right = 'auto';
        }, { signal: panelController.signal });

        document.addEventListener('mouseup', () => isDragging = false, { signal: panelController.signal });
    }

    function appendOverlay(board, overlay) {
        const host = platform.getOverlayHost(board);
        if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
        host.appendChild(overlay);
    }

    function highlightHangingPieces(attackAnalysis) {
        document.querySelectorAll('.cpp-hanging-overlay').forEach(el => el.remove());

        const board = getBoard();
        if (!board) return;

        const flipped = isBoardFlipped(board);

        const overlay = document.createElement('div');
        overlay.className = 'cpp-hanging-overlay';
        overlay.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:95;';

        for (const [square, piece] of Object.entries(attackAnalysis)) {
            if (piece.status === 'hanging' || piece.status === 'defended') {
                const center = squareCenter(square, flipped);
                const color = piece.status === 'hanging' ? '#ef4444' : '#f97316';

                const marker = document.createElement('div');
                marker.className = 'cpp-status-marker';
                marker.style.cssText = `
                     position: absolute;
                     left: ${center.x * 100 + 2.5}%;
                     top: ${center.y * 100 - 6.25}%;
                     width: 3.75%;
                     height: 3.75%;
                     background: ${color};
                     clip-path: polygon(100% 0, 0 0, 100% 100%);
                     pointer-events: none;
                 `;

                overlay.appendChild(marker);
            }
        }
        appendOverlay(board, overlay);
    }

    // ============= UPDATE PANEL =============
    let hintsShown = true;
    let qualityShown = '';

    function redrawArrows() {
        highlightAnalysisMoves(activeConfig?.limited ? (selectedLine ? [selectedLine] : []) : currentLines);
    }

    function applyDisplaySettings() {
        const panel = document.getElementById('chess-position-panel');
        if (!panel) return;
        panel.querySelector('.cpp-eval-bar').hidden = !settings.showEvalBar;
        panel.querySelector('.cpp-quality-legend').hidden = !qualityWanted();
        const quality = `${settings.showQualityArrows}${settings.showQualityIcons}${settings.safeMode}`;
        if (qualityShown !== quality) {
            qualityShown = quality;
            if (qualityEnabled() && moveQualityFen !== currentAnalysisFEN) lastFEN = '';
            redrawArrows();
        }
        if (hintsShown !== settings.showMoveHints) {
            hintsShown = settings.showMoveHints;
            redrawArrows();
            displayAnalysisLines();
        }
    }

    function updatePanel() {
        const panel = document.getElementById('chess-position-panel');
        if (!panel) return;
        applyDisplaySettings();

        const board = getBoard();
        const checkbox = panel.querySelector('#auto-move-cb');
        const available = canAutoMove(board);
        checkbox.closest('.cpp-auto-analyze').hidden = !available;
        if (!available) { checkbox.checked = false; autoMoveEnabled = false; }
        const attackAnalysis = analyzeAttacksDefenses(getBoardPosition(board));
        highlightHangingPieces(settings.showThreats ? attackAnalysis : {});
        if (board && currentLines.length && lastFEN && (settings.showMoveHints || qualityVisible())) {
            // Board flips can leave the FEN unchanged.
            const arrow = platform.getOverlayHost(board).querySelector('.cpp-best-move-arrow');
            if (!arrow || arrow.dataset.flipped !== String(isBoardFlipped(board))) {
                highlightAnalysisMoves(activeConfig?.limited ? (selectedLine ? [selectedLine] : []) : currentLines);
                displayAnalysisLines();
            }
        }
    }

    // ============= MESSAGE HANDLING =============
    function closePanel() {
        panelSuppressed = true;
        autoAnalyzeEnabled = false;
        autoMoveEnabled = false;
        if (autoAnalyzeInterval) clearInterval(autoAnalyzeInterval);
        autoAnalyzeInterval = null;
        panelController?.abort();
        unmountSettings?.();
        unmountSettings = null;
        cancelAnalysis();
        document.getElementById('chess-position-panel')?.remove();
        document.querySelectorAll('.cpp-best-move-arrow, .cpp-hanging-overlay').forEach(element => element.remove());
    }

    function togglePanel() {
        const panel = document.getElementById('chess-position-panel');
        if (panel) {
            closePanel();
        } else {
            createPanel();
        }
    }

    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
        if (request.action === 'ping') {
            sendResponse({ success: true, boardAvailable: !!getBoard() });
        } else if (request.action === 'getPosition') {
            const { positions, fen } = readPosition();
            sendResponse({ success: true, positions, fen });
        } else if (request.action === 'togglePanel') {
            const available = !!getBoard();
            if (available) togglePanel();
            sendResponse({ success: available });
        } else if (request.action === 'showPanel') {
            const available = !!getBoard();
            if (available && !document.getElementById('chess-position-panel')) createPanel();
            sendResponse({ success: available });
        } else if (request.action === 'analyze') {
            lastFEN = '';
            analyzePosition();
            sendResponse({ success: true });
        }
        return false;
    });

    // ============= KEYBOARD SHORTCUTS =============
    // Alt+Q: show/hide panel, Alt+W: White, Alt+B: Black, Alt+A: auto side.
    const SIDE_SHORTCUTS = { KeyW: 'w', KeyB: 'b', KeyA: 'auto' };
    document.addEventListener('keydown', (e) => {
        if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.repeat) return;
        if (e.code === 'KeyQ') {
            e.preventDefault();
            if (document.getElementById('chess-position-panel')) togglePanel();
            else if (getBoard()) createPanel();
        } else if (SIDE_SHORTCUTS[e.code]) {
            e.preventDefault();
            const side = SIDE_SHORTCUTS[e.code];
            settingsStore.update({ sideToMove: side }).catch(() => {});
        }
    }, true);

    // ============= AUTO-SHOW =============
    function checkAndShowPanel() {
        const panel = document.getElementById('chess-position-panel');
        const board = getBoard();
        if (panel && !board) {
            closePanel();
            panelSuppressed = false;
        } else if (!panel && !panelSuppressed && board && Object.keys(platform.getPieceTypes(board)).length) {
            createPanel({ minimized: true });
        }
    }

    function resetAnalysisState() {
        cancelAnalysis();
        currentLines = [];
        selectedLine = null;
        moveQuality = [];
        lastEvaluated = null;
        lastFEN = '';
        currentAnalysisFEN = '';
        oldDepth = 0;
        isAnalyzing = false;

        // Clear arrows
        document.querySelectorAll('.cpp-best-move-arrow').forEach(el => el.remove());
        document.querySelectorAll('.cpp-hanging-overlay').forEach(el => el.remove());

        // Update display
        const container = document.querySelector('.cpp-analysis-lines');
        if (container) {
            container.innerHTML = '<div class="cpp-no-analysis">Preparing analysis…</div>';
        }
    }

    settingsStore.subscribe((next, previous) => {
        settings = next;
        applyDisplaySettings();
        const controls = ['safeMode', 'rating', 'progressive', 'targetRating', 'progressEvery', 'analysisDepth', 'sideToMove'];
        if (controls.some(name => next[name] !== previous[name]) || next.completed < previous.completed) {
            resetAnalysisState();
            engineFailed = false;
            const retry = document.querySelector('.cpp-retry');
            if (retry) retry.hidden = true;
            analyzePosition();
        }
    });

    // One bounded watcher handles SPA navigation. DOM mutations from our own
    // arrows or counters must not reset a search or start another observer loop.
    let lastUrl = location.href;
    const navigationInterval = setInterval(() => {
        if (location.href !== lastUrl) {
            lastUrl = location.href;
            panelSuppressed = false;
            autoMoveEnabled = false;
            const checkbox = document.getElementById('auto-move-cb');
            if (checkbox) checkbox.checked = false;
            positionHistory.reset();
            resetAnalysisState();
            analyzePosition();
        }
        checkAndShowPanel();
    }, 1500);
    settingsStore.ready.then(checkAndShowPanel).catch(() => {});
    window.addEventListener('pagehide', () => { clearInterval(navigationInterval); closePanel(); }, { once: true });

})();
