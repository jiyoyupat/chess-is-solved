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
