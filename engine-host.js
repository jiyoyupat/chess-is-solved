'use strict';

// Each panel owns a port and its own search. Closing a tab also closes its port.
chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'stockfish' || !port.sender?.tab) return;
    const worker = new Worker(chrome.runtime.getURL('stockfish.js'));
    port.onDisconnect.addListener(() => worker.terminate());
    port.onMessage.addListener(command => {
        if (typeof command === 'string') worker.postMessage(command);
    });
    worker.onmessage = event => port.postMessage(event.data);
    worker.onerror = event => port.postMessage({ error: event.message || 'Engine stopped unexpectedly.' });
    worker.onmessageerror = () => port.postMessage({ error: 'Unable to read engine output.' });
});

// Maia is one worker shared by all panels, because its network is large. It
// stops a minute after the last panel disconnects.
const maiaPorts = new Set();
const maiaJobs = new Map();
let maiaWorker = null;
let maiaIdle = null;
let maiaCounter = 0;

function stopMaia(reason) {
    maiaWorker?.terminate();
    maiaWorker = null;
    for (const job of maiaJobs.values()) job.port.postMessage({ id: job.id, error: reason });
    maiaJobs.clear();
}

function startMaia() {
    if (maiaWorker) return maiaWorker;
    const worker = new Worker(chrome.runtime.getURL('maia-worker.js'));
    worker.onmessage = ({ data }) => {
        const job = maiaJobs.get(data.id);
        if (!job) return;
        maiaJobs.delete(data.id);
        job.port.postMessage({ ...data, id: job.id });
    };
    worker.onerror = event => stopMaia(event.message || 'Maia stopped unexpectedly.');
    maiaWorker = worker;
    return worker;
}

chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'maia' || !port.sender?.tab) return;
    clearTimeout(maiaIdle);
    maiaPorts.add(port);
    port.onDisconnect.addListener(() => {
        maiaPorts.delete(port);
        for (const [key, job] of maiaJobs) if (job.port === port) maiaJobs.delete(key);
        if (!maiaPorts.size) maiaIdle = setTimeout(() => { if (!maiaPorts.size) stopMaia('Maia stopped.'); }, 60000);
    });
    port.onMessage.addListener(({ id, fen, elo, limit, moves }) => {
        const badMoves = moves !== undefined && (!Array.isArray(moves) || moves.length > 5 ||
            !moves.every(move => typeof move === 'string' && /^[a-h][1-8][a-h][1-8][qrbn]?$/.test(move)));
        if (typeof fen !== 'string' || fen.length > 120 || !Number.isFinite(elo) || badMoves) {
            port.postMessage({ id, error: 'Invalid Maia request.' });
            return;
        }
        const key = maiaCounter++;
        maiaJobs.set(key, { port, id });
        startMaia().postMessage({
            id: key,
            fen,
            elo: Math.min(1900, Math.max(1100, elo)),
            limit: Math.min(5, Math.max(1, Math.round(limit) || 3)),
            moves
        });
    });
});
