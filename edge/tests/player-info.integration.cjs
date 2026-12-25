'use strict';
// Disposable real Lampa profile: UI truthfulness, not an A/V lip-sync assertion.
const assert = require('node:assert/strict');
const { chromium, webkit, devices } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const base = process.env.LAMPAC_TEST_LAN || 'http://127.0.0.1:9118';
const sample = process.env.LAMPAC_DLNA_FILE;
assert.ok(sample, 'Set a relative LAMPAC_DLNA_FILE');
async function main() {
    const browser = process.env.LAMPAC_WEBKIT_WS ? await webkit.connect(process.env.LAMPAC_WEBKIT_WS) :
        await chromium.connectOverCDP(process.env.LAMPAC_BROWSER_CDP || 'http://127.0.0.1:19222');
    const context = await browser.newContext(process.env.LAMPAC_WEBKIT_WS ? devices['iPad Pro 11'] : {
        viewport: { width: 1366, height: 900 },
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/149.0.0.0 Safari/537.36 Edg/149.0.0.0'
    });
    try {
        const page = await context.newPage(); page.setDefaultTimeout(45000);
        await page.addInitScript(() => { localStorage.setItem('language', 'ru'); localStorage.setItem('tmdb_lang', 'ru'); });
        await page.goto(base, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => window.appready && window.plugin_lampac_dlna && window.lampacPlayerInfo);
        await page.locator('.welcome').waitFor({ state: 'hidden' });
        await page.evaluate(() => Lampa.Activity.push({ url: '', title: 'DLNA', component: 'lampac_dnla', page: 1 }));
        for (const part of sample.split('/')) {
            await page.waitForFunction(part => $('.card').filter(function () { return $(this).data('name') === part; }).length, part);
            await page.evaluate(part => $('.card').filter(function () { return $(this).data('name') === part; }).first().trigger('hover:enter'), part);
        }
        await page.getByText('Смотреть в браузере', { exact: true }).click();
        await page.waitForFunction(() => Lampa.PlayerVideo.video()?.currentTime > 1 && Lampa.PlayerVideo.video()?.readyState >= 3);
        const observe = Math.max(0, Math.min(300, Number(process.env.LAMPAC_PLAYER_OBSERVE_SECONDS) || 0));
        if (observe) {
            const start = await page.evaluate(() => {
                const media = Lampa.PlayerVideo.video();
                window.__infoObserve = { frames: 0, reverse: 0, last: -1, maxClockDifference: 0, fatal: [] };
                Lampa.PlayerVideo.listener.follow('error', event => { if (event.fatal) __infoObserve.fatal.push(event.error); });
                function frame(_, detail) {
                    if (Lampa.PlayerVideo.video() !== media) return;
                    const result = __infoObserve;
                    if (detail.mediaTime < result.last) result.reverse++;
                    result.last = detail.mediaTime; result.frames++;
                    result.maxClockDifference = Math.max(result.maxClockDifference, Math.abs(detail.mediaTime - media.currentTime));
                    media.requestVideoFrameCallback(frame);
                }
                if (media.requestVideoFrameCallback) media.requestVideoFrameCallback(frame);
                return media.currentTime;
            });
            await page.waitForFunction(target => Lampa.PlayerVideo.video().currentTime >= target,
                start + observe, { timeout: (observe + 40) * 1000 });
            const result = await page.evaluate(() => __infoObserve);
            assert.equal(result.reverse, 0); assert.deepEqual(result.fatal, []);
            console.log('PLAYBACK OBSERVATION ' + JSON.stringify({ seconds: observe, ...result }));
        }
        await page.evaluate(() => {
            Lampa.PlayerPanel.toggle();
            Lampa.PlayerInfo.set('bitrate', 'Канал NaN Мбит/с • Битрейт ~2.99 Мбит/с • Буфер 17 с.');
            Lampa.PlayerInfo.toggle(true);
        });
        const stats = await page.locator('.player-info .value--stat span').innerText();
        assert.ok(!/NaN|Infinity/.test(stats)); assert.ok(stats.includes('—')); assert.ok(stats.includes('2.99'));
        await page.evaluate(() => {
            Lampa.PlayerVideo.pause();
            Lampa.PlayerVideo.listener.send('error', { error: 'details [aborted] fatal [false]', fatal: false });
        });
        assert.equal(await page.locator('.player-info__error').textContent(), 'details [aborted] fatal [false]');
        await page.waitForTimeout(300);
        assert.equal(await page.locator('.player-info__error').textContent(), 'details [aborted] fatal [false]', 'Paused is not recovery');
        await page.evaluate(() => Lampa.PlayerVideo.play());
        await page.waitForFunction(() => !$('.player-info__error').text());
        await page.evaluate(() => Lampa.PlayerVideo.listener.send('error', { error: 'details [fragLoadError] fatal [true]', fatal: true }));
        await page.waitForTimeout(500);
        assert.equal(await page.locator('.player-info__error').textContent(), 'details [fragLoadError] fatal [true]', 'Real fatal errors remain visible');
        const title = await page.locator('.player-info .head-backward__title').evaluate(el => ({
            right: el.getBoundingClientRect().right, overflow: getComputedStyle(el).overflow,
            whitespace: getComputedStyle(el).whiteSpace, viewport: innerWidth
        }));
        assert.ok(title.right <= title.viewport + 1); assert.equal(title.overflow, 'hidden'); assert.equal(title.whitespace, 'nowrap');
        await page.evaluate(() => Lampa.Player.close());
        assert.equal(await page.locator('video').count(), 0);
        console.log('PASS ' + browser.browserType().name() + ': real DLNA playback, nonfinite stats → dash, paused cancellation retained, resumed cancellation cleared, fatal retained, bounded title, close');
    } finally { await context.close(); await browser.close(); }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
