
document.addEventListener('DOMContentLoaded', () => {
    const statusBar = document.getElementById('status');
    const statusText = statusBar.querySelector('.status-text');
    const connectionStatus = document.getElementById('connection-status');
    const togglePanelBtn = document.getElementById('toggle-panel');
    const manifest = chrome.runtime.getManifest();
    const boardSites = manifest.content_scripts[0].matches;
    document.querySelector('.version').textContent = `v${manifest.version}`;
    const settingsStore = ChessAnalyzerSettings.createStore();
    const settingsBox = document.getElementById('analyzer-settings');
    mountAnalyzerSettings(settingsBox, settingsStore, { open: true });
    // The full settings stay hidden until the crown on the board panel is unlocked.
    settingsBox.hidden = true;
    settingsStore.subscribe(next => { settingsBox.hidden = !next.unlocked; });
    settingsStore.ready.then(() => { settingsBox.hidden = !settingsStore.get().unlocked; });

    async function checkConnection() {
        try {
            const [tab] = await chrome.tabs.query({ active: true, currentWindow: true, url: boardSites });
            if (!tab?.url) {
                updateStatus('disconnected', 'Open a supported chess site');
                return;
            }

            const response = await chrome.tabs.sendMessage(tab.id, { action: 'ping' }).catch(() => null);

            if (!response?.success) {
                updateStatus('error', 'Reload page');
            } else if (response.boardAvailable === false) {
                updateStatus('disconnected', 'Open a supported board');
            } else {
                updateStatus('connected', 'Ready');
            }
        } catch (error) {
            updateStatus('error', 'Connection error');
        }
    }

    function updateStatus(state, message) {
        statusBar.className = `status-bar ${state}`;
        statusText.textContent = 'Status';
        connectionStatus.textContent = message;
        togglePanelBtn.disabled = state !== 'connected';
    }

    async function sendAction(action) {
        try {
            const [tab] = await chrome.tabs.query({ active: true, currentWindow: true, url: boardSites });
            if (tab?.url) {
                await chrome.tabs.sendMessage(tab.id, { action });
            }
        } catch (error) {
            updateStatus('error', 'Reload page');
        }
    }

    togglePanelBtn.addEventListener('click', () => sendAction('togglePanel'));

    checkConnection();
});
