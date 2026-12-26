// Content-script side of the local Maia engine (see engine-host.js).
(function (root) {
    'use strict';
    class MaiaClient {
        constructor() {
            this.port = null;
            this.connecting = null;
            this.pending = new Map();
            this.counter = 0;
        }

        connect() {
            if (this.port) return Promise.resolve();
            this.connecting ??= (async () => {
                const status = await chrome.runtime.sendMessage({ action: 'prepareEngine' });
                if (!status?.ready) throw new Error(status?.error || 'Engine unavailable. Reload the extension.');
                const port = chrome.runtime.connect({ name: 'maia' });
                port.onMessage.addListener(data => {
                    const job = this.pending.get(data.id);
                    if (!job) return;
                    this.pending.delete(data.id);
                    if (data.error) job.reject(new Error(data.error));
                    else job.resolve(data);
                });
                port.onDisconnect.addListener(() => {
                    this.port = null;
                    this.fail(new Error(chrome.runtime.lastError?.message || 'Maia disconnected. Try again.'));
                });
                this.port = port;
            })().finally(() => { this.connecting = null; });
            return this.connecting;
        }

        fail(error) {
            for (const job of this.pending.values()) job.reject(error);
            this.pending.clear();
        }

        // Resolves { moves: [{ move, prob }], win } for the side to move.
        async analyze(fen, elo, limit = 3) {
            return this.request({ fen, elo, limit });
        }

        // Resolves { probs: { uciMove: probability } } for the side to move.
        async probabilities(fen, elo, moves) {
            return this.request({ fen, elo, moves });
        }

        async request(message) {
            await this.connect();
            return new Promise((resolve, reject) => {
                const id = this.counter++;
                this.pending.set(id, { resolve, reject });
                this.port.postMessage({ id, ...message });
            });
        }
    }
    root.MaiaClient = MaiaClient;
})(globalThis);
