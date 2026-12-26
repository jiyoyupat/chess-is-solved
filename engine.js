(function (root) {
    'use strict';
    const aborted = () => Object.assign(new Error('Analysis cancelled'), { name: 'AbortError' });

    // A cancelled search destroys its worker. Late messages can never belong to
    // the next position, including on this single-threaded 2019 engine build.
    class AnalyzerEngine {
        constructor(createWorker, { startupTimeout = 15000, searchTimeout = 10000 } = {}) {
            this.createWorker = createWorker;
            this.startupTimeout = startupTimeout;
            this.searchTimeout = searchTimeout;
            this.worker = null;
            this.initializing = null;
            this.active = null;
            this.generation = 0;
            this.ready = false;
        }

        init() {
            if (this.ready) return Promise.resolve();
            if (this.initializing) return this.initializing.promise;
            const generation = this.generation;
            let resolve, reject;
            const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
            this.initializing = { promise, resolve, reject };
            this.startupTimer = setTimeout(() => this.fail(new Error('Engine loading timed out. Try again.')), this.startupTimeout);
            Promise.resolve().then(() => this.createWorker()).then(worker => {
                if (generation !== this.generation) { worker.terminate(); return; }
                this.worker = worker;
                worker.onmessage = event => {
                    if (this.worker !== worker || typeof event.data !== 'string') return;
                    const message = event.data;
                    if (message === 'uciok') worker.postMessage('isready');
                    else if (message === 'readyok' && !this.ready) {
                        clearTimeout(this.startupTimer);
                        this.ready = true;
                        this.initializing = null;
                        resolve();
                    } else if (this.active && /^info depth 0 score (mate|cp) 0(?:\s|$)/.test(message)) {
                        // The bundled 2019 build can omit bestmove when there
                        // are no legal root moves. Do not wait for a timeout.
                        const job = this.active;
                        this.active = null;
                        clearTimeout(this.searchTimer);
                        this.worker = null;
                        this.ready = false;
                        worker.terminate();
                        job.resolve(null);
                    } else if (this.active && message.startsWith('info ')) {
                        this.active.onInfo(message);
                    } else if (this.active && message.startsWith('bestmove ')) {
                        const job = this.active;
                        this.active = null;
                        clearTimeout(this.searchTimer);
                        const move = message.split(/\s+/)[1];
                        if (move === '(none)' || move === '0000') job.resolve(null);
                        else if (/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(move)) job.resolve(move);
                        else job.reject(new Error('Engine returned an invalid move. Try again.'));
                    }
                };
                worker.onerror = event => {
                    if (this.worker === worker) this.fail(new Error(event.message || 'Engine stopped unexpectedly. Try again.'));
                };
                worker.onmessageerror = () => {
                    if (this.worker === worker) this.fail(new Error('Unable to read engine output. Try again.'));
                };
                worker.postMessage('uci');
            }).catch(error => { if (generation === this.generation) this.fail(error); });
            return promise;
        }

        analyze(fen, config, onInfo = () => {}) {
            if (this.active) this.cancel();
            return new Promise((resolve, reject) => {
                const job = { resolve, reject, onInfo };
                this.active = job;
                this.init().then(() => {
                    if (this.active !== job) return;
                    // This bundled engine supports one thread and 16 MB hash.
                    // It has Skill Level, but no UCI_Elo / UCI_LimitStrength.
                    this.worker.postMessage('setoption name Skill Level value ' + config.skill);
                    this.worker.postMessage('setoption name MultiPV value ' + config.multiPV);
                    this.worker.postMessage('position fen ' + fen);
                    this.searchTimer = setTimeout(() => this.fail(new Error('Analysis timed out. Try again.')), this.searchTimeout);
                    this.worker.postMessage(`go depth ${config.depth} movetime ${config.moveTime}` +
                        (config.searchMoves?.length ? ' searchmoves ' + config.searchMoves.join(' ') : ''));
                }).catch(error => { if (this.active === job) this.fail(error); });
            });
        }

        fail(error) {
            this.generation++;
            clearTimeout(this.startupTimer);
            clearTimeout(this.searchTimer);
            const worker = this.worker;
            this.worker = null;
            if (worker) worker.terminate();
            this.ready = false;
            const initializing = this.initializing;
            const active = this.active;
            this.initializing = null;
            this.active = null;
            initializing?.reject(error);
            active?.reject(error);
        }

        cancel() { this.fail(aborted()); }
    }

    if (typeof module !== 'undefined' && module.exports) module.exports = AnalyzerEngine;
    else root.AnalyzerEngine = AnalyzerEngine;
})(globalThis);
