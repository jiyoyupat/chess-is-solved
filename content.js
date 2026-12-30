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
    let autoAnalyzeInterval = null;
    let currentAnalysisFEN = '';
    let analysisGeneration = 0;
    let activeConfig = null;
    let selectedLine = null;
    // Maia hints: { move, moves, prob } for the likeliest moves, plus its win chance for the side to move.
    const maia = new MaiaClient();
    let maiaLines = [];
    let maiaWin = null;
    let maiaScores = {};
    let maiaProbs = {};
    let maiaState = 'idle';
    let maiaError = '';
    let engineFailed = false;
    let panelSuppressed = false;
    let panelController = null;
    let unmountSettings = null;
    const settingsStore = ChessAnalyzerSettings.createStore();
    let settings = ChessAnalyzerSettings.normalize();
    const positionHistory = new PositionHistory();
    let trackedBoard = null;
    const createEngineWorker = async () => {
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
    };
    const engine = new AnalyzerEngine(createEngineWorker);
    // A separate engine scores played moves so it never interrupts the live analysis.
    const accuracyEngine = new AnalyzerEngine(createEngineWorker);
    // A third one scores the moves Maia suggests, so they can be marked as mistakes.
    const markEngine = new AnalyzerEngine(createEngineWorker);
    // A fourth one checks whether the opponent threatens checkmate if the player passes.
    const threatEngine = new AnalyzerEngine(createEngineWorker);
    let mateThreat = null;
    const START_PLACEMENT = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';
    const accuracyScores = { w: [], b: [] };
    const accuracyJobs = [];
    const accuracyEvals = new Map();
    const scoredMoves = new Set();
    let accuracyGeneration = 0;
    let accuracyRunning = false;
    let lastObservation = null;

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
            clearAccuracy();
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
        markEngine.cancel();
        threatEngine.cancel();
        isAnalyzing = false;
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
        if (pvIndex < 0 || pvIndex >= 5 || !moves.every(move => /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(move))) return;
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
            highlightAnalysisMoves(hintLines());
        }
    }

    let oldDepth = 0;

    const usingMaia = () => settings.hintEngine === 'maia';

    // The lines drawn as arrows: Maia's when chosen, else Stockfish's (only its one pick in Safe mode).
    function hintLines() {
        if (usingMaia()) return maiaHints();
        return activeConfig?.limited ? (selectedLine ? [selectedLine] : []) : currentLines;
    }

    function clearMaia() {
        maiaLines = [];
        maiaWin = null;
        maiaScores = {};
        maiaProbs = {};
        maiaState = 'idle';
        maiaError = '';
    }

    // Stockfish's score for each Maia move (side to move's view), found by
    // searching only those moves. Not run in Safe mode, which hides full strength.
    async function scoreMaiaMoves(fen, generation) {
        if (settings.safeMode || !maiaLines.length) return;
        const found = {};
        let lastDraw = 0;
        const redraw = () => {
            maiaScores = { ...found };
            displayAnalysisLines();
            highlightAnalysisMoves(hintLines());
        };
        try {
            // Marks only need a rough score, so search shallower than the main analysis and show results as they arrive.
            await markEngine.analyze(fen, {
                skill: 20, depth: Math.min(settings.analysisDepth, 10), multiPV: maiaLines.length, moveTime: 2500,
                searchMoves: maiaLines.map(line => line.move)
            }, info => {
                if (generation !== analysisGeneration) return;
                const depth = Number(/ depth (\d+)/.exec(info)?.[1]);
                const score = /score (cp|mate) (-?\d+)/.exec(info);
                const move = / pv ([a-h][1-8][a-h][1-8][qrbn]?)/.exec(info)?.[1];
                if (!score || !move || /bound/.test(info) || !(depth >= (found[move]?.depth ?? 0))) return;
                found[move] = { depth, type: score[1], value: Number(score[2]) };
                if (depth >= 6 && Date.now() - lastDraw > 200) {
                    lastDraw = Date.now();
                    redraw();
                }
            });
            if (generation !== analysisGeneration) return;
            redraw();
        } catch (error) {
            // Marks are optional: a cancelled or failed check just leaves them out.
        }
    }

    // Rank key of a Stockfish score from the mover's view; higher is better.
    const scoreKey = score => score.type === 'mate' ? (score.value > 0 ? 1e5 - score.value : -1e5 - score.value) : score.value;
    const percent = prob => prob < 0.005 ? '<1%' : `${Math.round(prob * 100)}%`;

    // Win chance given up against Stockfish's best move: ?! 10%, ? 20%, ?? 30% (Lichess's steps).
    // Waits for a reasonably deep best move so a shallow one does not flag good moves.
    // Side to move's win chance (0-100) for a Stockfish score.
    function moverChance(score) {
        const turn = currentAnalysisFEN.split(' ')[1] || 'w';
        return turn === 'w' ? whiteWinPercent(score, turn) : 100 - whiteWinPercent(score, turn);
    }

    function maiaMark(score) {
        const best = currentLines[0];
        if (settings.safeMode || !score || !best?.score || !(best.depth >= 8)) return '';
        const loss = moverChance(best.score) - moverChance(score);
        return loss >= 30 ? '??' : loss >= 20 ? '?' : loss >= 10 ? '?!' : '';
    }

    // Maia's probability under which a move counts as hard (!!) or not easy (!) for a human to find.
    const HARD_TO_FIND = 0.05;
    const NOT_EASY_TO_FIND = 0.15;
    // Win chance the next best move must give up for Stockfish's best move to count as the only good one.
    const ONLY_MOVE_GAP = 15;

    // Marks only Stockfish's best move, and only when every other move is clearly worse (an only move)
    // that Maia seldom plays: ! not easy, !! hard to find.
    function maiaFind(move, score, prob) {
        const best = currentLines[0];
        const second = currentLines[1];
        if (settings.safeMode || !score || prob === undefined || !best?.score || !(best.depth >= 8) || move !== best.move) return '';
        if (!second?.score || moverChance(best.score) - moverChance(second.score) < ONLY_MOVE_GAP) return '';
        return prob < HARD_TO_FIND ? '!!' : prob < NOT_EASY_TO_FIND ? '!' : '';
    }

    // A sentence on how hard the position is for a human of Maia's rating: whether the likely moves are
    // blunders, and how rarely Maia would find Stockfish's best move. Needs finished Stockfish scores.
    function maiaNote() {
        const best = currentLines[0];
        if (settings.safeMode || isAnalyzing || !best?.score || !(best.depth >= 8) || !maiaLines.length ||
            !maiaLines.every(line => maiaScores[line.move])) return '';
        const bestChance = moverChance(best.score);
        const loss = line => bestChance - moverChance(maiaScores[line.move]);
        const blunders = maiaLines.filter(line => line.move !== best.move && loss(line) >= 20);
        const blunderProb = blunders.reduce((sum, line) => sum + line.prob, 0);
        const bestProb = maiaLines.find(line => line.move === best.move)?.prob ?? maiaProbs[best.move];
        const second = currentLines[1]?.score;
        const only = second && bestChance - moverChance(second) >= 20;
        const result = bestChance >= 75 ? 'an overwhelming winning advantage' : bestChance >= 40 ? 'the balance' : 'the best chance of survival';
        const parts = [];
        if (blunders.length && blunderProb >= 0.25) {
            parts.push(`Tread carefully, this position is treacherous! It is easy to go astray with tempting blunders like ${sanMove(blunders[0].move)}.`);
        }
        const bestName = sanMove(best.move);
        const difficulty = !only || bestProb === undefined ? '' : bestProb < HARD_TO_FIND ? `, and it is hard for human players to find (${percent(bestProb)} at this rating)`
            : bestProb < NOT_EASY_TO_FIND ? `, and it is not easy to find (${percent(bestProb)} at this rating)` : '';
        if (only) parts.push(`Only ${bestName} gives ${result}${difficulty}.`);
        else if (best.move === maiaLines[0].move) parts.push(`The most likely move ${bestName} is also the best move.`);
        else parts.push(`${bestName} is the best move${difficulty}.`);
        return parts.join(' ');
    }

    // Maia's moves as arrows, coloured by Maia's rank until Stockfish has scored all of them, then by
    // Stockfish's rank among them. A blue extra arrow is Stockfish's best move when Maia's list lacks it.
    // Safe mode shows only percentages: evaluations would reveal full strength.
    function maiaHints() {
        const showEval = !settings.safeMode;
        const scored = showEval && maiaLines.length > 0 && maiaLines.every(line => maiaScores[line.move]);
        const order = maiaLines.map((line, index) => index);
        if (scored) order.sort((a, b) => scoreKey(maiaScores[maiaLines[b].move]) - scoreKey(maiaScores[maiaLines[a].move]));
        const hints = maiaLines.map((line, index) => {
            const score = showEval ? maiaScores[line.move] : null;
            const mark = maiaMark(score) || maiaFind(line.move, score, line.prob);
            return {
                ...line, score, mark, colorIndex: order.indexOf(index),
                label: `${percent(line.prob)}${score ? ` (${formatScore(score)})` : ''}${mark ? ` ${mark}` : ''}`
            };
        });
        const best = showEval && !isAnalyzing ? currentLines[0] : null;
        const prob = best ? maiaProbs[best.move] : undefined;
        if (best?.score && prob !== undefined && !maiaLines.some(line => line.move === best.move)) {
            const mark = maiaFind(best.move, best.score, prob);
            hints.push({
                move: best.move, moves: [best.move], prob, score: best.score, mark, colorIndex: 3,
                label: `${percent(prob)} (${formatScore(best.score)})${mark ? ` ${mark}` : ''}`
            });
        }
        return hints;
    }

    // Maia's probability for Stockfish's best move, so it can be drawn when Maia did not list it.
    async function probeBestMove(fen, generation) {
        const move = currentLines[0]?.move;
        if (!usingMaia() || settings.safeMode || isAnalyzing || !move || maiaProbs[move] !== undefined ||
            maiaState !== 'ready' || maiaLines.some(line => line.move === move)) return;
        try {
            const { probs } = await maia.probabilities(fen, settings.maiaRating, [move]);
            if (generation !== analysisGeneration) return;
            maiaProbs[move] = probs[move];
            displayAnalysisLines();
            highlightAnalysisMoves(hintLines());
        } catch (error) {
            // The extra arrow is optional.
        }
    }

    async function analyzeMaia(fen, generation) {
        clearMaia();
        if (!usingMaia()) return;
        maiaState = 'thinking';
        try {
            const result = await maia.analyze(fen, settings.maiaRating, 3);
            if (generation !== analysisGeneration) return;
            maiaLines = result.moves.map(({ move, prob }) => ({ move, moves: [move], prob, score: null }));
            maiaWin = result.win;
            maiaState = maiaLines.length ? 'ready' : 'none';
        } catch (error) {
            if (generation !== analysisGeneration) return;
            maiaState = 'error';
            maiaError = error.message || 'Maia failed. Try again.';
        }
        displayAnalysisLines();
        highlightAnalysisMoves(hintLines());
        if (maiaState === 'ready') {
            scoreMaiaMoves(fen, generation);
            probeBestMove(fen, generation);
        }
    }

    async function analyzePosition() {
        // During a promotion the site can briefly show a pawn on the last rank.
        if (!autoAnalyzeEnabled || engineFailed) return;
        const { positions, fen, board, turn } = readPosition();
        if (!fen) {
            if (isAnalyzing) cancelAnalysis();
            lastFEN = '';
            currentLines = [];
            selectedLine = null;
            clearMaia();
            mateThreat = null;
            highlightAnalysisMoves([]);
            updateMateHint();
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
        oldDepth = 0;
        activeConfig = ChessAnalyzerSettings.engineConfig(settings);
        const searchSettings = settings;
        highlightAnalysisMoves([]);
        displayAnalysisLines();
        updateDepthDisplay(0);
        updateEngineStatus(engine.ready ? 'Thinking…' : 'Loading engine…');
        analyzeMaia(fen, generation);
        checkMateThreat(fen, positions, generation);
        displayAnalysisLines();
        try {
            const move = await engine.analyze(fen, activeConfig, info => {
                if (generation === analysisGeneration) parseEngineInfo(info);
            });
            if (generation !== analysisGeneration || !autoAnalyzeEnabled) return;
            if (getBoard() !== board || fen !== readPosition().fen) { lastFEN = ''; return; }
            if (!move) {
                currentLines = [];
                highlightAnalysisMoves([]);
                updateMateHint();
                document.querySelector('.cpp-analysis-lines').textContent = 'No legal moves — checkmate or stalemate.';
                updateEngineStatus('Game over');
                return;
            }
            selectedLine = currentLines.find(line => line?.move === move) || { move, moves: [move], score: null };
            isAnalyzing = false;
            probeBestMove(fen, generation);
            updateEngineStatus(activeConfig.limited ? `Safe mode · ≈${activeConfig.rating}` : 'Done');
            displayAnalysisLines();
            highlightAnalysisMoves(hintLines());
            // Progress is awarded once per recent distinct position, only after
            // an accepted result. Changes while the search ran cancel that job.
            if (searchSettings.safeMode && searchSettings.progressive) {
                settingsStore.update(value => ChessAnalyzerSettings.recordPosition(value, fen)).catch(() => {
                    updateEngineStatus('Analysis ready · progress could not be saved');
                });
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

    // Engine scores are from the side to move; this returns White's win chance.
    function whiteWinPercent(score, turn) {
        const value = turn === 'b' ? -score.value : score.value;
        if (score.type === 'mate') return value > 0 ? 100 : value < 0 ? 0 : 50;
        return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * value)) - 1);
    }

    // ============= MOVE ACCURACY =============
    // Accuracy follows the Lichess formula: each move is scored by how much
    // win chance the mover gave up compared with the engine's best line.
    function clearAccuracy() {
        accuracyGeneration++;
        accuracyEngine.cancel();
        accuracyJobs.length = 0;
        accuracyScores.w = [];
        accuracyScores.b = [];
        scoredMoves.clear();
        lastObservation = null;
        updateAccuracyDisplay();
    }

    function pauseAccuracy() {
        accuracyGeneration++;
        accuracyEngine.cancel();
        accuracyJobs.length = 0;
        lastObservation = null;
    }

    // Returns the colour that moved if the board changed by exactly one move.
    function inferMover(before, after) {
        const changed = Object.keys({ ...before, ...after }).filter(sq => before[sq]?.type !== after[sq]?.type);
        if (changed.length < 2 || changed.length > 4) return null;
        const appeared = new Set(changed.filter(sq => after[sq]).map(sq => after[sq].color));
        if (appeared.size !== 1) return null;
        const [mover] = appeared;
        const other = mover === 'w' ? 'b' : 'w';
        const count = (positions, color) => Object.values(positions).filter(piece => piece.color === color).length;
        const captured = count(before, other) - count(after, other);
        return count(before, mover) === count(after, mover) && (captured === 0 || captured === 1) ? mover : null;
    }

    function trackAccuracy() {
        if (!autoAnalyzeEnabled || engineFailed) return;
        // Safe mode must not run a full-strength search in the background.
        if (settings.safeMode) {
            if (accuracyRunning || accuracyJobs.length || lastObservation) pauseAccuracy();
            return;
        }
        const { positions, fen } = readPosition();
        if (!fen) return;
        const [placement, , castling] = fen.split(' ');
        const previous = lastObservation;
        if (previous?.placement === placement) return;
        const current = { placement, castling, positions, toMove: null };
        lastObservation = current;
        if (placement === START_PLACEMENT) {
            // A new game started on this board.
            accuracyScores.w = [];
            accuracyScores.b = [];
            scoredMoves.clear();
            accuracyJobs.length = 0;
            accuracyGeneration++;
            accuracyEngine.cancel();
            updateAccuracyDisplay();
            return;
        }
        if (!previous) return;
        const mover = inferMover(previous.positions, positions);
        if (!mover) return;
        // Stepping backwards through a game looks like a move by the wrong side.
        if (previous.toMove && previous.toMove !== mover) {
            current.toMove = mover;
            return;
        }
        const next = mover === 'w' ? 'b' : 'w';
        current.toMove = next;
        const key = previous.placement + '|' + placement;
        if (scoredMoves.has(key) || !positionIsValid(previous.positions, mover) || !positionIsValid(positions, next)) return;
        scoredMoves.add(key);
        accuracyJobs.push({
            mover,
            before: `${previous.placement} ${mover} ${previous.castling} - 0 1`,
            after: `${placement} ${next} ${castling} - 0 1`
        });
        runAccuracyJobs();
    }

    async function evaluateWhiteWin(fen) {
        if (accuracyEvals.has(fen)) return accuracyEvals.get(fen);
        let score = null;
        let depth = -1;
        const config = { limited: false, skill: 20, depth: settings.analysisDepth, multiPV: 1, moveTime: 5000 };
        const move = await accuracyEngine.analyze(fen, config, info => {
            const reached = Number(/ depth (\d+)/.exec(info)?.[1]);
            const found = /score (cp|mate) (-?\d+)/.exec(info);
            if (!found || /bound/.test(info) || !(reached >= depth)) return;
            depth = reached;
            score = { type: found[1], value: Number(found[2]) };
        });
        // No move means the game is over, which has no meaningful engine score.
        if (!move || !score) return null;
        const win = whiteWinPercent(score, fen.split(' ')[1]);
        if (accuracyEvals.size >= 400) accuracyEvals.clear();
        accuracyEvals.set(fen, win);
        return win;
    }

    async function runAccuracyJobs() {
        if (accuracyRunning) return;
        accuracyRunning = true;
        const generation = accuracyGeneration;
        try {
            while (accuracyJobs.length && generation === accuracyGeneration) {
                const job = accuracyJobs.shift();
                try {
                    const before = await evaluateWhiteWin(job.before);
                    const after = before === null ? null : await evaluateWhiteWin(job.after);
                    if (generation !== accuracyGeneration) break;
                    if (before === null || after === null) continue;
                    const mine = win => job.mover === 'w' ? win : 100 - win;
                    const loss = Math.max(0, mine(before) - mine(after));
                    accuracyScores[job.mover].push(Math.min(100, Math.max(0, 103.1668 * Math.exp(-0.04354 * loss) - 3.1669)));
                    updateAccuracyDisplay();
                } catch (error) {
                    if (error.name === 'AbortError') break;
                }
            }
        } finally {
            accuracyRunning = false;
            if (accuracyJobs.length && generation !== accuracyGeneration) runAccuracyJobs();
        }
    }

    // Mean of the arithmetic and harmonic averages, so one blunder weighs heavily.
    function combinedAccuracy(scores) {
        const mean = scores.reduce((sum, value) => sum + value, 0) / scores.length;
        const harmonic = scores.length / scores.reduce((sum, value) => sum + 1 / Math.max(value, 1), 0);
        return (mean + harmonic) / 2;
    }

    function updateAccuracyDisplay() {
        const box = document.querySelector('.cpp-accuracy');
        if (!box) return;
        box.title = settings.safeMode ? 'Hidden in Safe mode' : 'Accuracy of the moves played in this game';
        for (const color of ['w', 'b']) {
            const scores = accuracyScores[color];
            const item = box.querySelector(`.cpp-acc-${color}`);
            const shown = !settings.safeMode && scores.length > 0;
            item.querySelector('.cpp-acc-val').textContent = shown ? combinedAccuracy(scores).toFixed(1) + '%' : '–';
            item.title = shown ? `${scores.length} move${scores.length === 1 ? '' : 's'} scored` : '';
        }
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
        const turn = currentAnalysisFEN.split(' ')[1];
        const value = turn === 'b' ? -line.score.value : line.score.value;
        const percent = whiteWinPercent(line.score, turn);
        const label = line.score.type === 'mate'
            ? (value === 0 ? 'M0' : `${value > 0 ? '+' : '-'}M${Math.abs(value)}`)
            : (value >= 0 ? '+' : '') + (value / 100).toFixed(1);
        fill.style.width = percent.toFixed(1) + '%';
        num.textContent = label;
        // Keep the label on the side of the bar where it stays readable.
        num.className = 'cpp-eval-num ' + (percent >= 50 ? 'cpp-eval-num-dark' : 'cpp-eval-num-light');
        bar.setAttribute('aria-label', `Evaluation ${label} for White`);
        bar.title = `${label} (White's view) · White ${Math.round(percent)}%`;
    }

    const LINE_COLORS = ['#22c55e', '#f97316', '#ef4444', '#3b82f6']; // Green, Orange, Red, Blue

    // ============= BRILLIANT CANDIDATES =============
    // A candidate is a top engine line that gives up material (at least a minor
    // piece) yet keeps nearly the best win chance, without a position that is
    // already won. This is a heuristic, not Chess.com's exact classification.
    let brilliantKey = '';

    function findBrilliant() {
        const best = currentLines[0];
        if (!best?.score) return null;
        const turn = currentAnalysisFEN.split(' ')[1] || 'w';
        const chance = line => {
            const white = whiteWinPercent(line.score, turn);
            return turn === 'w' ? white : 100 - white;
        };
        const top = chance(best);
        if (top >= 90 && best.score.type !== 'mate') return null;
        let found = null;
        for (const line of currentLines) {
            if (!line?.score) continue;
            const share = chance(line);
            if (share < top - 3 || share < 40) continue;
            const given = ChessSan.sacrifice(currentAnalysisFEN, line.moves);
            const gave = given ? Math.max(Math.min(given.first, given.final), given.exposed) : 0;
            if (gave < 2) continue;
            if (!found || share > found.chance) found = { line, chance: share, given: gave };
        }
        return found;
    }

    function drawBrilliantArrow(move, board) {
        const flipped = isBoardFlipped(board);
        const from = squareCenter(move.slice(0, 2), flipped);
        const to = squareCenter(move.slice(2, 4), flipped);
        const container = document.createElement('div');
        container.className = 'cpp-brilliant-arrow';
        container.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:92;';
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 480 480');
        svg.setAttribute('preserveAspectRatio', 'none');
        svg.setAttribute('width', '100%');
        svg.setAttribute('height', '100%');
        svg.style.cssText = 'position:absolute;top:0;left:0;';
        svg.innerHTML = `<defs><marker id="cpp-arrow-brilliant" markerWidth="10" markerHeight="7" refX="9" refY="3.5" orient="auto"><polygon points="0 0, 10 3.5, 0 7" fill="#1baca6"/></marker></defs>` +
            `<line x1="${from.x * 480}" y1="${from.y * 480}" x2="${to.x * 480}" y2="${to.y * 480}" stroke="#1baca6" stroke-width="7" stroke-opacity="0.9" marker-end="url(#cpp-arrow-brilliant)" stroke-linecap="round"/>`;
        container.appendChild(svg);
        const label = document.createElement('div');
        label.textContent = '!!';
        label.style.cssText = `position:absolute;left:${to.x * 100}%;top:${to.y * 100}%;transform:translate(-50%,-150%);background:#1baca6;color:white;padding:2px 6px;border-radius:4px;font-size:11px;font-weight:bold;pointer-events:none;box-shadow:0 2px 4px rgba(0,0,0,0.3);`;
        container.appendChild(label);
        appendOverlay(board, container);
    }

    function updateBrilliant() {
        const box = document.querySelector('.cpp-brilliant');
        if (!box) return;
        const board = getBoard();
        const active = settings.showBrilliant && !activeConfig?.limited;
        const waiting = isAnalyzing || !currentLines.length;
        const found = active && !waiting ? findBrilliant() : null;
        const key = [active, waiting, currentAnalysisFEN, board ? isBoardFlipped(board) : '', found?.line.move].join('|');
        if (key === brilliantKey) return;
        brilliantKey = key;
        document.querySelectorAll('.cpp-brilliant-arrow').forEach(el => el.remove());
        box.hidden = !active;
        if (!active) return;
        if (waiting) {
            box.textContent = 'Looking for brilliant moves…';
        } else if (!found) {
            box.textContent = 'No brilliant candidate in this position.';
        } else {
            const moves = ChessSan.line(currentAnalysisFEN, found.line.moves, 6);
            box.innerHTML = `<span class="cpp-brilliant-title">!! Brilliant candidate</span> <span class="cpp-brilliant-move">${moves[0] || formatMove(found.line.move)}</span>` +
                `<div class="cpp-brilliant-detail">Gives up about ${found.given} pawn${found.given === 1 ? '' : 's'} of material · eval ${formatScore(found.line.score)}</div>` +
                `<div class="cpp-brilliant-detail">${moves.join(' ')}</div>`;
            if (board) drawBrilliantArrow(found.line.move, board);
        }
    }

    // Warns when the opponent would have a forced checkmate if the player passed (a null move), found with
    // Stockfish on the same position with the turn flipped. Skipped while the player is in check, where that
    // position is illegal, and in Safe mode.
    async function checkMateThreat(fen, positions, generation) {
        mateThreat = null;
        const opponent = fen.split(' ')[1] === 'w' ? 'b' : 'w';
        if (!settings.showMateThreat || settings.safeMode || !positionIsValid(positions, opponent)) return;
        const fields = fen.split(' ');
        fields[1] = opponent;
        fields[3] = '-';
        const flipped = fields.join(' ');
        let depthSeen = 0;
        try {
            await threatEngine.analyze(flipped, { skill: 20, depth: Math.min(settings.analysisDepth, 12), multiPV: 1, moveTime: 2500 }, info => {
                if (generation !== analysisGeneration || /bound/.test(info)) return;
                const depth = Number(/ depth (\d+)/.exec(info)?.[1]);
                const score = /score (cp|mate) (-?\d+)/.exec(info);
                const moves = / pv (.+)/.exec(info)?.[1].trim().split(/\s+/);
                if (!score || !moves || !(depth >= depthSeen) || !moves.every(move => /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(move))) return;
                depthSeen = depth;
                mateThreat = score[1] === 'mate' && Number(score[2]) > 0
                    ? { base: fen, flipped, count: Number(score[2]), moves } : null;
                updateThreatHint();
            });
        } catch (error) {
            // The warning is optional: a cancelled or failed check just leaves it out.
        }
    }

    function updateThreatHint() {
        const box = document.querySelector('.cpp-threat');
        if (!box) return;
        const found = settings.showMateThreat && !activeConfig?.limited && mateThreat && mateThreat.base === currentAnalysisFEN ? mateThreat : null;
        if (!found) {
            box.hidden = true;
            box.textContent = '';
            return;
        }
        const moves = ChessSan.line(found.flipped, found.moves, Math.min(2 * found.count - 1, 12));
        const html = `<span class="cpp-threat-title">Checkmate threat</span> <span class="cpp-threat-move">Opponent threatens mate in ${found.count}</span>` +
            `<div class="cpp-threat-detail">${moves.join(' ')}</div>`;
        if (box.innerHTML !== html) box.innerHTML = html;
        box.hidden = false;
    }

    // Shows when the side to move (the player's side) has a forced checkmate. Hidden in Safe mode,
    // since a full-strength mate line would reveal more than the chosen level.
    // With Move hints off, up to 3 mating moves are still drawn as yellow arrows.
    let mateArrowKey = '';
    const MAX_MATE_ARROWS = 3;
    // Yellow fading to amber: shortest mate first.
    const MATE_COLORS = ['#facc15', '#f59e0b', '#d97706'];

    function drawMateArrows(mates, board) {
        const flipped = isBoardFlipped(board);
        const container = document.createElement('div');
        container.className = 'cpp-mate-arrow';
        container.style.cssText = 'position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:91;';
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 480 480');
        svg.setAttribute('preserveAspectRatio', 'none');
        svg.setAttribute('width', '100%');
        svg.setAttribute('height', '100%');
        svg.style.cssText = 'position:absolute;top:0;left:0;';
        let content = `<defs>${MATE_COLORS.map((color, i) => `<marker id="cpp-arrow-mate-${i}" markerWidth="10" markerHeight="7" refX="9" refY="3.5" orient="auto"><polygon points="0 0, 10 3.5, 0 7" fill="${color}"/></marker>`).join('')}</defs>`;
        // Drawn in reverse so the shortest mate ends up on top.
        for (let i = mates.length - 1; i >= 0; i--) {
            const { move, score } = mates[i];
            const from = squareCenter(move.slice(0, 2), flipped);
            const to = squareCenter(move.slice(2, 4), flipped);
            const color = MATE_COLORS[i] || MATE_COLORS[MATE_COLORS.length - 1];
            content += `<line x1="${from.x * 480}" y1="${from.y * 480}" x2="${to.x * 480}" y2="${to.y * 480}" stroke="${color}" stroke-width="${7 - i}" stroke-opacity="0.9" marker-end="url(#cpp-arrow-mate-${i})" stroke-linecap="round"/>`;
            const label = document.createElement('div');
            label.textContent = `#${score.value}`;
            label.style.cssText = `position:absolute;left:${to.x * 100}%;top:${to.y * 100}%;transform:translate(-50%,-150%);background:${color};color:#1a1a1a;padding:2px 6px;border-radius:4px;font-size:11px;font-weight:bold;pointer-events:none;box-shadow:0 2px 4px rgba(0,0,0,0.3);`;
            container.appendChild(label);
        }
        svg.innerHTML = content;
        container.prepend(svg);
        appendOverlay(board, container);
    }

    function updateMateHint() {
        updateThreatHint();
        const box = document.querySelector('.cpp-mate');
        if (!box) return;
        const best = currentLines[0];
        const found = settings.showMateHint && !activeConfig?.limited && currentAnalysisFEN &&
            best?.score?.type === 'mate' && best.score.value > 0 ? best : null;
        const mates = found
            ? currentLines.filter(line => line?.score?.type === 'mate' && line.score.value > 0)
                .sort((a, b) => a.score.value - b.score.value).slice(0, MAX_MATE_ARROWS)
            : [];
        const board = getBoard();
        const arrowKey = found && board && !settings.showMoveHints
            ? [currentAnalysisFEN, isBoardFlipped(board), ...mates.map(line => `${line.move}:${line.score.value}`)].join('|') : '';
        if (arrowKey !== mateArrowKey) {
            mateArrowKey = arrowKey;
            document.querySelectorAll('.cpp-mate-arrow').forEach(el => el.remove());
            if (arrowKey) drawMateArrows(mates, board);
        }
        if (!found) {
            box.hidden = true;
            box.textContent = '';
            return;
        }
        const count = found.score.value;
        const moves = ChessSan.line(currentAnalysisFEN, found.moves, Math.min(2 * count - 1, 12));
        const html = `<span class="cpp-mate-title">Checkmate available</span> <span class="cpp-mate-move">Mate in ${count}</span>` +
            `<div class="cpp-mate-detail">${moves.join(' ')}</div>`;
        if (box.innerHTML !== html) box.innerHTML = html;
        box.hidden = false;
    }

    function sanMove(move) {
        return ChessSan.line(currentAnalysisFEN, [move], 1)[0] || formatMove(move);
    }

    function renderMaiaHints() {
        if (maiaState === 'error') return `<div class="cpp-no-analysis">Maia unavailable: ${maiaError.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`)}</div>`;
        if (maiaState === 'none') return '<div class="cpp-no-analysis">No legal moves — checkmate or stalemate.</div>';
        if (maiaState !== 'ready' || !maiaLines.length) return '<div class="cpp-no-analysis">Maia is thinking…</div>';
        const hints = maiaHints();
        const rows = hints.map(line =>
            `<div class="cpp-pv-line"><span class="cpp-pv-score" style="color:${LINE_COLORS[line.colorIndex]}">${percent(line.prob)}</span><span class="cpp-pv-moves">${sanMove(line.move)}${line.score ? ` <small>(${formatScore(line.score)})</small>` : ''}${line.mark ? ` <b style="color:${line.mark.includes('?') ? '#ef4444' : '#1baca6'}">${line.mark}</b>` : ''}</span></div>`).join('');
        const note = maiaNote();
        return `
            <div class="cpp-eval-message cpp-eval-neutral">
                <span class="cpp-eval-text">Maia ≈${settings.maiaRating} · side to move wins ${Math.round(maiaWin * 100)}%</span>
            </div>
            <div class="cpp-best-move-display"><span class="cpp-best-label">Most likely move:</span> <span class="cpp-best-move">${sanMove(maiaLines[0].move)}</span> <span class="cpp-best-eval">(${percent(maiaLines[0].prob)})</span></div>
            <div class="cpp-pv-lines">${rows}</div>${note ? `
            <div class="cpp-maia-note">${note}</div>` : ''}`;
    }

    function displayAnalysisLines() {
        const container = document.querySelector('.cpp-analysis-lines');
        if (!container) return;
        updateEvalBar();
        updateBrilliant();
        updateMateHint();
        if (!settings.showMoveHints) {
            container.innerHTML = '<div class="cpp-no-analysis">Move hints are hidden. Turn them on in Settings.</div>';
            return;
        }

        if (usingMaia()) {
            container.innerHTML = renderMaiaHints();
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
            html += `<span class="cpp-best-label">${activeConfig?.limited ? 'Suggested move:' : 'Best move:'}</span> <span class="cpp-best-move">${sanMove(bestLine.move)}</span> <span class="cpp-best-eval">${bestLine.score ? `(${scoreStr})` : ''}</span>`;
        }
        html += '</div>';

        // Safe mode shows only its chosen move, never the engine's own lines.
        if (!activeConfig?.limited) {
            const rows = currentLines.slice(0, 4).map((line, index) => {
                const moves = line ? ChessSan.line(currentAnalysisFEN, line.moves, 8) : [];
                if (!moves.length) return '';
                return `<div class="cpp-pv-line"><span class="cpp-pv-score" style="color:${LINE_COLORS[index]}">${formatScore(line.score)}</span><span class="cpp-pv-moves">${moves.join(' ')}</span></div>`;
            }).join('');
            if (rows) html += `<div class="cpp-pv-lines">${rows}</div>`;
        }

        container.innerHTML = html;
    }

    function highlightAnalysisMoves(lines) {
        document.querySelectorAll('.cpp-best-move-arrow').forEach(el => el.remove());
        // Locked: hints are only the list in the panel, never arrows.
        if (!settings.unlocked || !lines || lines.length === 0 || !settings.showMoveHints) return;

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

        const colors = LINE_COLORS;
        let svgContent = `<defs>`;

        // Create markers for each color
        colors.forEach((color, i) => {
            svgContent += `
                <marker id="cpp-arrow-${i}" markerWidth="10" markerHeight="7" refX="9" refY="3.5" orient="auto">
                    <polygon points="0 0, 10 3.5, 0 7" fill="${color}" />
                </marker>`;
        });
        svgContent += `</defs>`;

        // Draw arrows (reverse order so best is on top)
        for (let i = Math.min(lines.length, 4) - 1; i >= 0; i--) {
            const line = lines[i];
            if (!line || !line.move) continue;

            const from = line.move.substring(0, 2);
            const to = line.move.substring(2, 4);
            const fromCoords = getSquareCoords(from);
            const toCoords = getSquareCoords(to);
            const colorIndex = line.colorIndex ?? i;
            const color = colors[colorIndex] || colors[0];
            const scoreStr = line.label ?? formatScore(line.score);

            svgContent += `
                <line x1="${fromCoords.x}" y1="${fromCoords.y}" x2="${toCoords.x}" y2="${toCoords.y}" 
                    stroke="${color}" stroke-width="${6 - i}" stroke-opacity="0.9" 
                    marker-end="url(#cpp-arrow-${colorIndex})" stroke-linecap="round"/>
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
            <form class="cpp-unlock" hidden>
                <input class="cpp-unlock-input" type="password" placeholder="Password" autocomplete="off" aria-label="Password">
                <button class="cpp-unlock-btn" type="submit">Unlock</button>
                <span class="cpp-unlock-msg" role="status"></span>
            </form>
            <div class="cpp-threat" hidden></div>
            <div class="cpp-mate" hidden></div>
            <div class="cpp-accuracy" role="group" aria-label="Accuracy">
                <span class="cpp-acc cpp-acc-w"><i class="cpp-acc-dot cpp-acc-dot-w"></i>White <b class="cpp-acc-val">–</b></span>
                <span class="cpp-acc cpp-acc-b"><i class="cpp-acc-dot cpp-acc-dot-b"></i>Black <b class="cpp-acc-val">–</b></span>
            </div>
            <div class="cpp-eval-bar" role="img" aria-label="Evaluation unavailable"><div class="cpp-eval-fill"></div><span class="cpp-eval-num">–</span></div>
            <div class="cpp-content">
                <!-- Engine Analysis Section -->
                <div class="cpp-analysis-section">
                    <div class="cpp-analysis-header"><span class="cpp-engine-status" role="status">Starting engine…</span><span class="cpp-analysis-depth"></span></div>
                    <div class="cpp-analysis-lines">
                        <div class="cpp-no-analysis">Starting engine...</div>
                    </div>
                    <div class="cpp-brilliant" hidden></div>
                    <button class="cpp-retry" type="button" hidden>Retry engine</button>
                </div>

                <div class="cpp-settings-mount"></div>

                <!-- Legend/Help Section -->
                <div class="cpp-legend-section">
                    <div class="cpp-legend-title">Guide</div>
                    <div class="cpp-legend-items">
                        <div class="cpp-legend-item cpp-full-only">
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
        setupUnlock(panel);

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
            autoAnalyzeInterval = setInterval(() => { analyzePosition(); trackAccuracy(); updatePanel(); }, 1000);
        }).catch(() => {
            if (panel.isConnected) updateEngineStatus('Settings unavailable · reload extension');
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

    // ============= UNLOCK =============
    // Without the password only the evaluation bar, accuracy and threatened
    // pieces are available. Clicking the crown opens the password form.
    function setupUnlock(panel) {
        const form = panel.querySelector('.cpp-unlock');
        const input = form.querySelector('.cpp-unlock-input');
        const button = form.querySelector('.cpp-unlock-btn');
        const message = form.querySelector('.cpp-unlock-msg');
        const logo = panel.querySelector('.cpp-logo');
        logo.classList.add('cpp-logo-btn');
        // The crown is a button, not a drag handle.
        logo.addEventListener('mousedown', event => event.stopPropagation());
        logo.addEventListener('click', () => {
            form.hidden = !form.hidden;
            render();
            if (!form.hidden) input.focus();
        });
        // Site shortcuts must not react to typing in the password box.
        for (const type of ['keydown', 'keyup', 'keypress']) input.addEventListener(type, event => event.stopPropagation());

        function render() {
            const unlocked = settingsStore.get().unlocked;
            input.hidden = unlocked;
            button.textContent = unlocked ? 'Lock' : 'Unlock';
            message.textContent = unlocked ? 'Full features unlocked' : '';
        }
        render();
        settingsStore.ready.then(render).catch(() => {});
        const unsubscribe = settingsStore.subscribe(render);
        panelController.signal.addEventListener('abort', unsubscribe);

        form.addEventListener('submit', async event => {
            event.preventDefault();
            try {
                if (settingsStore.get().unlocked) {
                    await settingsStore.update({ unlocked: false });
                    form.hidden = true;
                    return;
                }
                if (!await ChessAnalyzerSettings.checkPassword(input.value)) {
                    message.textContent = 'Wrong password';
                    input.select();
                    return;
                }
                input.value = '';
                await settingsStore.update({ unlocked: true });
                // Bring back the choices saved with "Save this as default".
                await settingsStore.applyDefault();
                form.hidden = true;
            } catch (error) {
                message.textContent = 'Could not change the lock. Reload the extension.';
            }
        });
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

    function applyDisplaySettings() {
        const panel = document.getElementById('chess-position-panel');
        if (!panel) return;
        panel.querySelector('.cpp-eval-bar').hidden = !settings.showEvalBar;
        panel.querySelector('.cpp-accuracy').hidden = !settings.showEvalBar;
        // Locked: no settings and no arrow legend; the analysis section shows Maia's list.
        panel.querySelector('.cpp-settings-mount').hidden = !settings.unlocked;
        panel.querySelector('.cpp-full-only').hidden = !settings.unlocked;
        panel.querySelector('.cpp-analysis-section').hidden = false;
        updateAccuracyDisplay();
        updateMateHint();
        if (hintsShown !== settings.showMoveHints) {
            hintsShown = settings.showMoveHints;
            highlightAnalysisMoves(hintLines());
            displayAnalysisLines();
        }
    }

    function updatePanel() {
        const panel = document.getElementById('chess-position-panel');
        if (!panel) return;
        applyDisplaySettings();

        const board = getBoard();
        const attackAnalysis = analyzeAttacksDefenses(getBoardPosition(board));
        highlightHangingPieces(settings.showThreats ? attackAnalysis : {});
        updateBrilliant();
        if (board && hintLines().length && lastFEN && settings.showMoveHints) {
            // Board flips can leave the FEN unchanged.
            const arrow = platform.getOverlayHost(board).querySelector('.cpp-best-move-arrow');
            if (!arrow || arrow.dataset.flipped !== String(isBoardFlipped(board))) {
                highlightAnalysisMoves(hintLines());
                displayAnalysisLines();
            }
        }
    }

    // ============= MESSAGE HANDLING =============
    function closePanel() {
        panelSuppressed = true;
        autoAnalyzeEnabled = false;
        if (autoAnalyzeInterval) clearInterval(autoAnalyzeInterval);
        autoAnalyzeInterval = null;
        panelController?.abort();
        unmountSettings?.();
        unmountSettings = null;
        cancelAnalysis();
        pauseAccuracy();
        document.getElementById('chess-position-panel')?.remove();
        document.querySelectorAll('.cpp-best-move-arrow, .cpp-hanging-overlay, .cpp-brilliant-arrow, .cpp-mate-arrow').forEach(element => element.remove());
        brilliantKey = '';
        mateArrowKey = '';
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
    // Alt+Q: show/hide panel, Alt+H: move hints, Alt+W: White, Alt+B: Black, Alt+A: auto side.
    const SIDE_SHORTCUTS = { KeyW: 'w', KeyB: 'b', KeyA: 'auto' };
    document.addEventListener('keydown', (e) => {
        if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.repeat) return;
        if (e.code === 'KeyQ') {
            e.preventDefault();
            if (document.getElementById('chess-position-panel')) togglePanel();
            else if (getBoard()) createPanel();
        } else if (e.code === 'KeyH') {
            e.preventDefault();
            if (settingsStore.get().unlocked) settingsStore.update(value => ({ ...value, showMoveHints: !value.showMoveHints })).catch(() => {});
        } else if (SIDE_SHORTCUTS[e.code]) {
            e.preventDefault();
            const side = SIDE_SHORTCUTS[e.code];
            if (settingsStore.get().unlocked) settingsStore.update({ sideToMove: side }).catch(() => {});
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
        clearMaia();
        mateThreat = null;
        lastFEN = '';
        currentAnalysisFEN = '';
        oldDepth = 0;
        isAnalyzing = false;

        // Clear arrows
        document.querySelectorAll('.cpp-best-move-arrow').forEach(el => el.remove());
        document.querySelectorAll('.cpp-hanging-overlay').forEach(el => el.remove());
        document.querySelectorAll('.cpp-brilliant-arrow').forEach(el => el.remove());
        brilliantKey = '';
        document.querySelectorAll('.cpp-mate-arrow').forEach(el => el.remove());
        mateArrowKey = '';
        updateMateHint();
        const container = document.querySelector('.cpp-analysis-lines');
        if (container) {
            container.innerHTML = '<div class="cpp-no-analysis">Preparing analysis…</div>';
        }
    }

    settingsStore.subscribe((next, previous) => {
        settings = next;
        applyDisplaySettings();
        const controls = ['safeMode', 'rating', 'progressive', 'targetRating', 'progressEvery', 'analysisDepth', 'sideToMove', 'showBrilliant', 'showMateThreat', 'hintEngine', 'maiaRating'];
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
            positionHistory.reset();
            clearAccuracy();
            resetAnalysisState();
            analyzePosition();
        }
        checkAndShowPanel();
    }, 1500);
    // Without a saved default, move hints must be turned on manually after every page load.
    settingsStore.ready
        .then(() => settingsStore.applyDefault())
        .then(applied => !applied && settingsStore.get().unlocked && settingsStore.get().showMoveHints ? settingsStore.update({ showMoveHints: false }) : null)
        .then(checkAndShowPanel)
        .catch(() => {});
    window.addEventListener('pagehide', () => { clearInterval(navigationInterval); closePanel(); }, { once: true });

})();
