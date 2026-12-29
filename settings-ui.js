(function (root) {
    'use strict';
    let instance = 0;
    root.mountAnalyzerSettings = function (container, store, { open = false } = {}) {
        const prefix = 'ca-settings-' + (++instance);
        container.innerHTML = `
            <details class="ca-settings" ${open ? 'open' : ''}>
                <summary>Settings</summary>
                <div class="ca-settings-body">
                    <fieldset class="ca-display"><legend>Display</legend>
                        <label class="ca-toggle" for="${prefix}-bar"><span>Evaluation bar &amp; accuracy</span><input id="${prefix}-bar" name="showEvalBar" type="checkbox"></label>
                        <label class="ca-toggle" for="${prefix}-threats"><span>Threatened pieces <small>Markers on attacked pieces</small></span><input id="${prefix}-threats" name="showThreats" type="checkbox"></label>
                    </fieldset>
                    <label for="${prefix}-turn">Side to move</label><select id="${prefix}-turn" name="sideToMove"><option value="auto">Auto · bottom side (you)</option><option value="w">White</option><option value="b">Black</option></select>
                    <p class="ca-help">Auto uses the side at the bottom of the board. Select White or Black to override it. Shortcuts: Alt+W White, Alt+B Black, Alt+A Auto, Alt+Q show/hide panel.</p>
                    <div><label for="${prefix}-depth">Analysis depth</label><select id="${prefix}-depth" name="analysisDepth">${Array.from({length: 15}, (_, index) => index + 6).map(depth => `<option value="${depth}">${depth}${depth === 12 ? ' · Default' : ''}</option>`).join('')}</select><p class="ca-help">Searches are limited to 5 seconds.</p></div>
                    <p class="ca-save-status" role="status" aria-live="polite"></p>
                </div>
            </details>`;
        const status = container.querySelector('.ca-save-status');
        let pendingSaves = 0;
        function render(settings) {
            for (const name of ['analysisDepth', 'sideToMove', 'showEvalBar', 'showThreats']) {
                const control = container.querySelector(`[name="${name}"]`);
                if (control.type === 'checkbox') control.checked = settings[name];
                else control.value = String(settings[name]);
            }
        }
        async function save(change) {
            pendingSaves++;
            container.setAttribute('aria-busy', 'true');
            status.textContent = 'Saving…';
            try {
                await store.update(change);
                status.textContent = 'Saved on this device';
            } catch (error) {
                status.textContent = 'Could not save. Reload the extension and try again.';
            } finally {
                pendingSaves--;
                if (!pendingSaves) container.removeAttribute('aria-busy');
                render(store.get());
            }
        }
        container.addEventListener('change', event => {
            const control = event.target;
            if (!control.name) return;
            const value = control.type === 'checkbox' ? control.checked : control.name === 'sideToMove' ? control.value : Number(control.value);
            save({ [control.name]: value });
        });
        const unsubscribe = store.subscribe(render);
        render(store.get());
        store.ready.then(() => render(store.get())).catch(() => {
            status.textContent = 'Settings unavailable. Reload the extension and try again.';
        });
        return unsubscribe;
    };
})(globalThis);
