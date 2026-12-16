'use strict';

let preparing;

async function ensureEngineDocument() {
    const url = chrome.runtime.getURL('engine-host.html');
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [url] });
    if (!contexts.length) {
        await chrome.offscreen.createDocument({
            url: 'engine-host.html',
            reasons: ['WORKERS'],
            justification: 'Run the bundled Stockfish engine locally for open analyzer panels.'
        });
    }
}

chrome.runtime.onMessage.addListener((request, sender, respond) => {
    if (request.action !== 'prepareEngine' || !sender.tab) return;
    preparing ??= ensureEngineDocument().finally(() => { preparing = null; });
    preparing.then(() => respond({ ready: true }), error => respond({ error: error.message }));
    return true;
});
