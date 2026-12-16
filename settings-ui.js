(function (root) {
    'use strict';
    let instance = 0;
    root.mountAnalyzerSettings = function (container, store, { open = false } = {}) {
        const prefix = 'ca-settings-' + (++instance);
        const { LEVELS, currentRating } = root.ChessAnalyzerSettings;
        const options = LEVELS.map(level => `<option value="${level.rating}">${level.rating} · ${level.name}</option>`).join('');
        container.innerHTML = `
            <details class="ca-settings" ${open ? 'open' : ''}>
                <summary>Settings <span class="ca-mode-summary"></span></summary>
                <div class="ca-settings-body">
                    <fieldset class="ca-display"><legend>Display</legend>
                        <label class="ca-toggle" for="${prefix}-bar"><span>Evaluation bar</span><input id="${prefix}-bar" name="showEvalBar" type="checkbox"></label>
                        <label class="ca-toggle" for="${prefix}-hints"><span>Move hints <small>Arrows and suggested move</small></span><input id="${prefix}-hints" name="showMoveHints" type="checkbox"></label>
                        <label class="ca-toggle" for="${prefix}-threats"><span>Threatened pieces <small>Markers on attacked pieces</small></span><input id="${prefix}-threats" name="showThreats" type="checkbox"></label>
                        <label class="ca-toggle" for="${prefix}-qarrows"><span>Move quality arrows <small>Dashed arrows for other moves: brilliant, inaccuracy, mistake, miss, blunder</small></span><input id="${prefix}-qarrows" name="showQualityArrows" type="checkbox"></label>
                        <label class="ca-toggle" for="${prefix}-qicons"><span>Move quality icons <small>Small badge on the target square</small></span><input id="${prefix}-qicons" name="showQualityIcons" type="checkbox"></label>
                        <p class="ca-help">Quality marks need full strength (not Safe mode) and add a second search on your turn.</p>
                    </fieldset>
                    <label for="${prefix}-turn">Side to move</label><select id="${prefix}-turn" name="sideToMove"><option value="auto">Auto · bottom side (you)</option><option value="w">White</option><option value="b">Black</option></select>
                    <p class="ca-help">Auto uses the side at the bottom of the board. Select White or Black to override it. Shortcuts: Alt+W White, Alt+B Black, Alt+A Auto, Alt+Q show/hide panel.</p>
                    <label class="ca-toggle" for="${prefix}-safe"><span>Safe mode <small>Reduced engine strength</small></span><input id="${prefix}-safe" name="safeMode" type="checkbox" aria-describedby="${prefix}-note"></label>
                    <p class="ca-help" id="${prefix}-note">Training strength only. This does not prevent detection or make online engine assistance permitted.</p>
                    <fieldset class="ca-strength-fields"><legend>Playing strength</legend>
                        <label for="${prefix}-rating" class="ca-rating-label">Rating level</label>
                        <select id="${prefix}-rating" name="rating">${options}</select>
                        <p class="ca-help">Approximate presets, not measured Elo. Lower levels can choose weaker moves.</p>
                        <label class="ca-toggle ca-progress-toggle" for="${prefix}-progressive"><span>Gradually increase strength</span><input id="${prefix}-progressive" name="progressive" type="checkbox"></label>
                        <div class="ca-progression">
                            <label for="${prefix}-target">Target rating</label><select id="${prefix}-target" name="targetRating">${options}</select>
                            <label for="${prefix}-every">Increase by 200 after</label><select id="${prefix}-every" name="progressEvery"><option value="5">5 new positions</option><option value="10">10 new positions</option><option value="20">20 new positions</option></select>
                            <p class="ca-progress-status" aria-live="polite"></p>
                            <button type="button" class="ca-reset">Reset progress</button>
                        </div>
                    </fieldset>
                    <div class="ca-full-strength"><label for="${prefix}-depth">Analysis depth</label><select id="${prefix}-depth" name="analysisDepth">${Array.from({length: 15}, (_, index) => index + 6).map(depth => `<option value="${depth}">${depth}${depth === 12 ? ' · Default' : ''}</option>`).join('')}</select><p class="ca-help">Searches are limited to 5 seconds.</p></div>
                    <p class="ca-save-status" role="status" aria-live="polite"></p>
                </div>
            </details>`;
        const fields = container.querySelector('.ca-strength-fields');
        const status = container.querySelector('.ca-save-status');
        let pendingSaves = 0;
        function render(settings) {
            for (const name of ['safeMode', 'rating', 'progressive', 'targetRating', 'progressEvery', 'analysisDepth', 'sideToMove', 'showEvalBar', 'showMoveHints', 'showThreats', 'showQualityArrows', 'showQualityIcons']) {
                const control = container.querySelector(`[name="${name}"]`);
                if (control.type === 'checkbox') control.checked = settings[name];
                else control.value = String(settings[name]);
            }
            fields.disabled = !settings.safeMode;
            fields.hidden = !settings.safeMode;
            container.querySelector('.ca-full-strength').hidden = settings.safeMode;
            container.querySelector('.ca-progression').hidden = !settings.progressive;
            container.querySelector('.ca-rating-label').textContent = settings.progressive ? 'Starting rating' : 'Rating level';
            const rating = currentRating(settings);
            container.querySelector('.ca-mode-summary').textContent = settings.safeMode ? `≈${rating}` : 'Full strength';
            container.querySelectorAll('[name="targetRating"] option').forEach(option => { option.disabled = Number(option.value) < settings.rating; });
            container.querySelector('.ca-progress-status').textContent = rating >= settings.targetRating
                ? `Current: ≈${rating}. Target reached.`
                : `Current: ≈${rating} · ${settings.completed % settings.progressEvery}/${settings.progressEvery} positions to ${Math.min(rating + 200, settings.targetRating)}.`;
            container.querySelector('.ca-reset').disabled = settings.completed === 0;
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
            save(settings => ChessAnalyzerSettings.editSetting(settings, control.name, value));
        });
        container.querySelector('.ca-reset').addEventListener('click', () => save({ completed: 0 }));
        const unsubscribe = store.subscribe(render);
        render(store.get());
        store.ready.then(() => render(store.get())).catch(() => {
            status.textContent = 'Settings unavailable. Reload the extension and try again.';
        });
        return unsubscribe;
    };
})(globalThis);
