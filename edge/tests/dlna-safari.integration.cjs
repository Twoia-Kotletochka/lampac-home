'use strict';
// Real WebKit when LAMPAC_WEBKIT_WS is supplied; this is not physical iPadOS.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium, webkit, devices } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const base = process.env.LAMPAC_TEST_LAN || 'http://127.0.0.1:9118';
const sample = process.env.LAMPAC_DLNA_FILE;
assert.ok(sample, 'Set LAMPAC_DLNA_FILE to a relative test episode, not a personal default in Git');
const helper = fs.readFileSync(require('node:path').join(__dirname, '../../lampac-docker/browser-playback/dlna-safari.js'), 'utf8');
async function main() {
    const browser = process.env.LAMPAC_WEBKIT_WS ? await webkit.connect(process.env.LAMPAC_WEBKIT_WS) :
        await chromium.connectOverCDP(process.env.LAMPAC_BROWSER_CDP || 'http://127.0.0.1:19222');
    const context = await browser.newContext({ ...devices['iPad Pro 11'], viewport: { width: 1194, height: 780 } });
    const page = await context.newPage();
    let delay = false;
    let requests = 0;
    try {
        page.setDefaultTimeout(45000);
        await page.addInitScript(() => {
            localStorage.setItem('language', 'ru'); localStorage.setItem('tmdb_lang', 'ru');
            localStorage.setItem('player_timecode', 'continue');
        });
        await page.route('**/dlna/browser-segment/*/*.ts*', async route => {
            requests++;
            if (delay) await new Promise(resolve => setTimeout(resolve, 1400));
            await route.continue();
        });
        await page.goto(base, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => window.appready && window.plugin_lampac_dlna);
        await page.addScriptTag({ content: helper });
        await page.locator('.welcome').waitFor({ state: 'hidden' });
        await page.evaluate(() => Lampa.Activity.push({ url: '', title: 'DLNA', component: 'lampac_dnla', page: 1 }));
        for (const part of sample.split('/')) {
            await page.waitForFunction(part => $('.card').filter(function () { return $(this).data('name') === part; }).length, part);
            await page.evaluate(part => $('.card').filter(function () { return $(this).data('name') === part; }).first().trigger('hover:enter'), part);
        }
        await page.getByText('Смотреть в браузере', { exact: true }).click();
        await page.waitForFunction(() => Lampa.PlayerVideo.video()?.currentTime > 1 && Lampa.PlayerVideo.video()?.readyState >= 3);
        assert.ok(await page.evaluate(() => !!window.lampacDlnaSafari?.status()));
        const media = await page.evaluate(() => ({ inline: Lampa.PlayerVideo.video().playsInline,
            webkitInline: Lampa.PlayerVideo.video().hasAttribute('webkit-playsinline'), controls: Lampa.PlayerVideo.video().controls,
            hls: Lampa.Player.playdata().hls_type, version: window.Hls?.version }));
        assert.equal(media.inline, true); assert.equal(media.webkitInline, true); assert.equal(media.controls, false);
        console.log('ENGINE ' + browser.browserType().name() + ' ' + JSON.stringify(media));

        async function scrub(fraction, paused) {
            if (paused) await page.evaluate(() => Lampa.PlayerVideo.pause());
            await page.evaluate(() => Lampa.PlayerPanel.toggle());
            const bar = page.locator('.player-panel__timeline:visible').first();
            await bar.waitFor();
            const box = await bar.boundingBox();
            assert.ok(box?.width);
            const before = await page.evaluate(() => Lampa.PlayerVideo.video().currentTime);
            await page.mouse.move(box.x + box.width * 0.1, box.y + box.height / 2);
            await page.mouse.down();
            await page.mouse.move(box.x + box.width * fraction, box.y + box.height / 2, { steps: 4 });
            const dragging = await page.evaluate(() => ({ state: lampacDlnaSafari.status(), muted: Lampa.PlayerVideo.video().muted }));
            assert.equal(dragging.state.dragging, true); assert.equal(dragging.state.paused, true); assert.equal(dragging.muted, true);
            await page.waitForTimeout(400);
            assert.ok(Math.abs(await page.evaluate(() => Lampa.PlayerVideo.video().currentTime) - before) < 0.15, 'Old audio/video stop throughout the drag');
            const target = dragging.state.target;
            const started = Date.now(); delay = true;
            await page.mouse.up();
            await page.waitForTimeout(150);
            const pending = await page.evaluate(() => ({ state: lampacDlnaSafari.status(), muted: Lampa.PlayerVideo.video().muted,
                overlay: !document.querySelector('.lampac-ios-seek').hidden }));
            assert.equal(pending.state.waiting, true, 'Do not release old media while a delayed target segment is loading');
            assert.equal(pending.muted, true); assert.equal(pending.overlay, true);
            await page.waitForFunction(() => lampacDlnaSafari.status() && !lampacDlnaSafari.status().waiting);
            delay = false;
            const result = await page.evaluate(() => ({ time: Lampa.PlayerVideo.video().currentTime, paused: Lampa.PlayerVideo.video().paused,
                muted: Lampa.PlayerVideo.video().muted, overlay: !document.querySelector('.lampac-ios-seek').hidden }));
            assert.ok(Math.abs(result.time - target) < 2, 'Decoded media belongs to the requested target');
            assert.equal(result.paused, paused); assert.equal(result.muted, false); assert.equal(result.overlay, false);
            if (!paused) await page.waitForFunction(target => Lampa.PlayerVideo.video().currentTime > target + 1, target);
            console.log('PASS: drag silence, absolute seek, delayed target gate, ' + (paused ? 'paused' : 'playing') + ' intent; ready in ' + (Date.now() - started) + 'ms');
        }
        await scrub(0.48, false);
        await scrub(0.10, true);
        assert.ok(requests > 0, 'Actually read media segments');
        await page.evaluate(() => Lampa.PlayerPanel.toggle());
        const touchLocator = page.locator('.player-panel__timeline:visible').first();
        const touchBar = await touchLocator.boundingBox();
        const touchTarget = await page.evaluate(() => Lampa.PlayerVideo.video().duration * 0.22);
        await touchLocator.tap({ position: { x: touchBar.width * 0.22, y: touchBar.height / 2 } });
        const actualTouchTarget = await page.evaluate(() => lampacDlnaSafari.status().target);
        const pixelTolerance = await page.evaluate(width => Lampa.PlayerVideo.video().duration / width * 1.5, touchBar.width);
        assert.ok(Math.abs(actualTouchTarget - touchTarget) <= pixelTolerance, 'Touch coordinates are rounded to a physical pixel');
        try {
            await page.waitForFunction(target => !lampacDlnaSafari.status().waiting &&
                Math.abs(Lampa.PlayerVideo.video().currentTime - target) < 1, actualTouchTarget);
        } catch (error) {
            console.log('TOUCH DIAGNOSTIC ' + JSON.stringify(await page.evaluate(() => ({ state: lampacDlnaSafari.status(),
                time: Lampa.PlayerVideo.video().currentTime, seeking: Lampa.PlayerVideo.video().seeking,
                ready: Lampa.PlayerVideo.video().readyState, muted: Lampa.PlayerVideo.video().muted }))));
            throw error;
        }
        assert.equal(await page.evaluate(() => Lampa.PlayerVideo.video().paused), true,
            'Real pointer+legacy TouchEvents must not invoke the stock second seek/autoplay');
        console.log('PASS: real touchscreen tap coexists with legacy TouchEvents without duplicate seek/autoplay');

        // Stock body orientation flips at innerHeight=768. The player layout
        // must not wrap/reflow when Safari toolbar alone crosses that threshold.
        async function geometry(height) {
            await page.setViewportSize({ width: 1194, height });
            await page.waitForTimeout(250);
            return page.evaluate(() => {
                const root = document.querySelector('.lampac-dlna-ios');
                return { root: !!root, center: getComputedStyle(root.querySelector('.player-panel__center')).fontSize,
                    wrap: getComputedStyle(root.querySelector('.player-panel__line:last-child')).flexWrap,
                    width: getComputedStyle(root.querySelector('.player-panel__right')).width };
            });
        }
        const high = await geometry(780), low = await geometry(740);
        assert.equal(high.root, true); assert.equal(high.center, low.center); assert.equal(high.wrap, low.wrap); assert.equal(high.width, low.width);
        console.log('PASS: toolbar-height changes do not change the tablet control layout');
        await page.evaluate(() => Lampa.Player.close());
        assert.equal(await page.locator('.lampac-dlna-ios,.lampac-ios-seek,.lampac-ios-preview').count(), 0);
        assert.equal(await page.evaluate(() => lampacDlnaSafari.status()), null);
        console.log('PASS: closing removes gates, geometry classes and event handlers');
    } finally { await context.close(); await browser.close(); }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
