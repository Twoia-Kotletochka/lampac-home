'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const base = process.env.LAMPAC_TEST_LAN || 'http://127.0.0.1:9118';
const sample = process.env.LAMPAC_DLNA_FILE || 'ExampleShow/Season01/ExampleShow.s01e01.mkv';

async function main() {
    const browser = await chromium.connectOverCDP(process.env.LAMPAC_BROWSER_CDP || 'http://127.0.0.1:19222');
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
    try {
        const page = await context.newPage();
        page.setDefaultTimeout(35000);
        if (process.env.LAMPAC_DLNA_PLUGIN_FILE) {
            const plugin = fs.readFileSync(process.env.LAMPAC_DLNA_PLUGIN_FILE, 'utf8').replaceAll('{localhost}', base).replaceAll('{token}', '');
            await page.route('**/dlna.js**', route => route.fulfill({ contentType: 'application/javascript', body: plugin }));
        }
        await page.addInitScript(() => {
            localStorage.setItem('language', 'ru');
            localStorage.setItem('player_timecode', 'continue');
        });
        async function open() {
            await page.waitForFunction(() => window.appready && window.plugin_lampac_dlna);
            if (process.env.LAMPAC_HLS_VERSION) {
                await page.waitForFunction(() => window.lampacBrowserHls?.status().state === 'ready');
            }
            await page.locator('.welcome').waitFor({ state: 'hidden' });
            await page.evaluate(() => Lampa.Activity.push({ url: '', title: 'DLNA', component: 'lampac_dnla', page: 1 }));
            for (const part of sample.split('/')) {
                await page.waitForFunction(part => $('.card').filter(function () { return $(this).data('name') === part; }).length > 0, part);
                await page.evaluate(part => $('.card').filter(function () { return $(this).data('name') === part; }).first().trigger('hover:enter'), part);
            }
            await page.getByText('Смотреть в браузере', { exact: true }).click();
            await page.waitForFunction(() => Lampa.PlayerVideo.video()?.currentTime > 1 && Lampa.PlayerVideo.video()?.readyState >= 3);
            if (process.env.LAMPAC_HLS_VERSION) {
                assert.equal(await page.evaluate(() => window.Hls.version), process.env.LAMPAC_HLS_VERSION,
                    'A late stock loader is replaced immediately before playback, not before page startup');
            }
        }
        async function seek(seconds) {
            await page.evaluate(seconds => Lampa.PlayerVideo.to(seconds), seconds);
            await page.waitForFunction(seconds => {
                const video = Lampa.PlayerVideo.video();
                return !video.seeking && video.readyState >= 3 && video.currentTime > seconds + 1;
            }, seconds);
        }
        await page.goto(base, { waitUntil: 'domcontentloaded' });
        await open();
        const hash = await page.evaluate(() => Lampa.Player.playdata().timeline.hash);
        await seek(120);
        await page.evaluate(() => Lampa.Player.close());
        const normal = await page.evaluate(hash => Lampa.Timeline.view(hash).time, hash);
        assert.ok(normal >= 120 && normal < 140, 'Closing the player saves the current time');
        await open();
        await page.waitForFunction(() => Lampa.PlayerVideo.video().currentTime >= 120);
        await seek(600);
        // Reload without closing Lampa's player: common Safari/tab lifecycle path.
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => window.appready && window.plugin_lampac_dlna);
        const reload = await page.evaluate(hash => Lampa.Timeline.view(hash).time, hash);
        console.log(JSON.stringify({ normalClose: normal, afterReload: reload }));
        if (process.env.LAMPAC_RESUME_DIAGNOSTIC) return;
        assert.ok(reload >= 600 && reload < 620, 'Reload must preserve the last time, not a two-minute-old checkpoint');
        await open();
        await page.waitForFunction(() => Lampa.PlayerVideo.video().currentTime >= 600 && Lampa.PlayerVideo.video().currentTime < 625);
        console.log('PASS: normal close, reload/pagehide checkpoint and reopen at the saved DLNA time');
    } finally { await context.close(); await browser.close(); }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
