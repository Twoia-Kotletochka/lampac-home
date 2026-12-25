'use strict';
// Real Lampa/Kodik + HLS in a disposable Chromium Edge profile, not physical Edge.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const base = process.env.LAMPAC_TEST_LAN || 'http://127.0.0.1:9118';
const card = process.env.LAMPAC_ONLINE_CARD;
const title = process.env.LAMPAC_ONLINE_EPISODE;

async function main() {
    assert.match(card || '', /^\d+$/, 'Set LAMPAC_ONLINE_CARD to your own test card ID');
    assert.ok(title && title.trim(), 'Set LAMPAC_ONLINE_EPISODE to the visible episode title');
    const browser = await chromium.connectOverCDP(process.env.LAMPAC_BROWSER_CDP || 'http://127.0.0.1:19222');
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 },
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/149.0.0.0 Safari/537.36 Edg/149.0.0.0' });
    try {
        const page = await context.newPage();
        let failFragments = false;
        let externalRequests = 0;
        let successfulFragments = 0;
        const reports = [];
        page.setDefaultTimeout(35000);
        await page.route('**/*', route => {
            const url = new URL(route.request().url());
            if (process.env.LAMPAC_ONLINE_PLUGIN_FILE && url.pathname === '/browser-playback/online-recovery.js') {
                return route.fulfill({ contentType: 'application/javascript; charset=utf-8', body: fs.readFileSync(process.env.LAMPAC_ONLINE_PLUGIN_FILE) });
            }
            if (url.hostname.endsWith('.solodcdn.com')) { externalRequests++; return route.abort('namenotresolved'); }
            if (failFragments && url.pathname.startsWith('/proxy/') && url.pathname.endsWith('.ts')) return route.abort('failed');
            return route.continue();
        });
        page.on('response', response => {
            const u = new URL(response.url());
            if (u.pathname === '/playback-report') reports.push(response.status());
            if (u.pathname.startsWith('/proxy/') && u.pathname.endsWith('.ts') && [200, 206].includes(response.status())) successfulFragments++;
        });
        await page.addInitScript(cardId => {
            localStorage.setItem('language', 'ru');
            localStorage.setItem('tmdb_lang', 'ru');
            localStorage.setItem('remove_white_and_demo', '1');
            localStorage.setItem('parser_use', '1');
            localStorage.setItem('online_balanser', 'kodik');
            localStorage.setItem('online_last_balanser', JSON.stringify({ [cardId]: 'kodik' }));
        }, card);
        await page.goto(base + '/?card=' + encodeURIComponent(card) + '&media=tv&source=cub', { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => window.appready && window.lampac_plugin && window.lampacOnlineRecovery && window.lampacPlaybackReporting, null, { timeout: 55000 });
        await page.waitForTimeout(3500); // first-install extensions can reload once
        await page.waitForFunction(() => window.appready && window.lampacOnlineRecovery);
        await page.waitForFunction(() => window.lampacBrowserHls?.status().state === 'ready');
        assert.equal(await page.evaluate(() => window.lampacBrowserHls.status().activeVersion), '1.7.5');
        await page.locator('.full-start__button:visible').filter({ hasText: /^\s*Онлайн\s*$/ }).first().click();
        await page.locator('.filter--sort:visible').filter({ hasText: /Kodik/ }).waitFor();
        await page.locator('.online-prestige__title:visible').filter({ hasText: title }).first().waitFor();
        await page.evaluate(() => {
            window.__onlineReopenErrors = [];
            Lampa.PlayerVideo.listener.follow('error', e => window.__onlineReopenErrors.push({ error: e.error, fatal: e.fatal }));
        });

        let savedPosition = 0;
        for (let open = 1; open <= 3; open++) {
            await openEpisode(page);
            await page.waitForFunction(() => document.querySelector('video')?.readyState >= 3);
            const diagnostic = await page.evaluate(() => ({ guard: window.lampacOnlineRecovery.status(),
                online: Lampa.Player.playdata().isonline, url: new URL(Lampa.Player.playdata().url).pathname.slice(0, 7) }));
            assert.equal(diagnostic.url, '/proxy/');
            assert.equal(diagnostic.guard?.current, true, JSON.stringify(diagnostic));
            assert.equal(await page.evaluate(() => window.Hls.version), '1.7.5');
            await page.waitForFunction(saved => document.querySelector('video')?.currentTime >= saved - 0.5, savedPosition);
            const before = await page.evaluate(() => document.querySelector('video').currentTime);
            await page.waitForFunction(before => document.querySelector('video')?.currentTime > before + 1.5, before);
            if (open === 1) {
                await page.evaluate(() => { Lampa.PlayerVideo.video().currentTime = 47; });
                await page.waitForFunction(() => Lampa.PlayerVideo.video()?.currentTime > 48.5);
            }
            savedPosition = await page.evaluate(() => Lampa.PlayerVideo.video().currentTime);
            assert.equal(externalRequests, 0, 'Browser must not depend on direct CDN DNS/CORS');
            await closeEpisode(page);
            console.log('PASS: Edge profile online open', open, 'local fragments, real playback and close');
        }
        assert.ok(successfulFragments > 0, 'Actually receive TS payload through Lampac');

        failFragments = true;
        await page.evaluate(() => { window.__onlineReopenErrors = []; });
        await openEpisode(page);
        await page.evaluate(() => { window.__failedOnlineMedia = Lampa.PlayerVideo.video(); });
        await page.waitForFunction(() => window.__onlineReopenErrors.some(e => e.fatal && /fragLoadError/.test(e.error)), null, { timeout: 55000 });
        failFragments = false;
        await page.waitForFunction(() => window.lampacOnlineRecovery.status()?.attempts === 1 &&
            Lampa.PlayerVideo.video() !== window.__failedOnlineMedia && Lampa.PlayerVideo.video()?.readyState >= 3, null, { timeout: 30000 });
        await page.waitForFunction(saved => Lampa.PlayerVideo.video()?.currentTime >= saved - 0.5, savedPosition);
        const before = await page.evaluate(() => Lampa.PlayerVideo.video().currentTime);
        await page.waitForFunction(before => Lampa.PlayerVideo.video()?.currentTime > before + 1.5, before);
        assert.equal(await page.locator('.player-info__error').innerText(), '');
        await page.waitForTimeout(250);
        assert.ok(reports.some(status => status === 204 || status === 202), 'Fatal browser error must reach bounded server diagnostics');
        await closeEpisode(page);
        console.log('PASS: actual fatal fragLoadError automatically rebuilds HLS and resumes playback');

        await openEpisode(page);
        await page.waitForFunction(() => Lampa.PlayerVideo.video()?.readyState >= 3);
        await page.evaluate(() => Lampa.PlayerVideo.listener.send('error', { fatal: true, error: 'details [fragLoadError] fatal [true]' }));
        assert.equal(await page.evaluate(() => window.lampacOnlineRecovery.status()?.waiting), true);
        await closeEpisode(page);
        await page.waitForTimeout(1500);
        assert.equal(await page.locator('video').count(), 0);
        assert.equal(await page.evaluate(() => window.lampacOnlineRecovery.status()), null);
        await openEpisode(page);
        await page.waitForFunction(() => Lampa.PlayerVideo.video()?.readyState >= 3);
        await closeEpisode(page);
        console.log('PASS: closing pending recovery does not reopen video; next manual open still works');
        assert.equal(externalRequests, 0);
    } finally { await context.close(); await browser.close(); }
}

async function openEpisode(page) {
    // Escape switches Lampa to keyboard mode; use real pointer movement to return
    // to mouse mode before clicking (not force:true or synthetic hover:enter).
    await page.mouse.move(1200, 500);
    await page.mouse.move(400, 300);
    await page.locator('.online-prestige__title:visible').filter({ hasText: title }).first().click();
}
async function closeEpisode(page) {
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('video'));
    await page.waitForTimeout(400);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
