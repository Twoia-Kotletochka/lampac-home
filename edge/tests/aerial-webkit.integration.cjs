'use strict';
// Actual Linux WebKit, not physical Safari/iPadOS. No user browser profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { webkit, devices } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const base = process.env.LAMPAC_TEST_LAN || 'http://127.0.0.1:9118';
assert.ok(process.env.LAMPAC_WEBKIT_WS, 'Set LAMPAC_WEBKIT_WS to a disposable Playwright WebKit server');
async function main() {
    const browser = await webkit.connect(process.env.LAMPAC_WEBKIT_WS);
    const credentials = process.env.LAMPAC_TEST_CREDS_FILE && fs.readFileSync(process.env.LAMPAC_TEST_CREDS_FILE, 'utf8').trim().split(/\r?\n/);
    const context = await browser.newContext({ ...devices['iPad Pro 11'],
        ...(credentials ? { httpCredentials: { username: credentials[0], password: credentials[1] } } : {}) });
    let external = 0, mediaResponses = 0;
    try {
        const page = await context.newPage();
        await page.route('**/*', route => {
            const url = new URL(route.request().url());
            if (/^https?:$/.test(url.protocol) && url.origin !== new URL(base).origin) { external++; return route.abort(); }
            return route.continue();
        });
        page.on('response', response => { if (new URL(response.url()).pathname.startsWith('/screensaver/aerial/') && [200, 206].includes(response.status())) mediaResponses++; });
        await page.addInitScript(() => { localStorage.setItem('language', 'ru'); localStorage.setItem('screensaver_type', 'lampac_footage'); });
        await page.goto(base, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => window.appready && window.lampacScreensaver?.version === 3, null, { timeout: 55000 });
        await page.waitForTimeout(3000);
        await page.waitForFunction(() => window.appready && window.lampacScreensaver?.version === 3);
        assert.equal(await page.evaluate(() => Lampa.Storage.get('screensaver_type')), 'aerial', 'Migrate only the old managed theme');
        await page.evaluate(() => { Lampa.Screensaver.enable(); Lampa.Screensaver.show('aerial'); });
        await page.waitForFunction(() => document.querySelector('.lampac-aerial > video')?.currentTime > 2, null, { timeout: 55000 });
        const first = await page.evaluate(() => {
            const video = document.querySelector('.lampac-aerial > video');
            return { id: document.querySelector('.lampac-aerial').getAttribute('data-aerial'), duration: video.duration,
                muted: video.muted, inline: video.playsInline, origin: new URL(video.currentSrc).origin,
                quality: document.querySelector('.lampac-aerial').getAttribute('data-quality') };
        });
        assert.ok(first.duration > 60, 'Play the complete long original, not a short local scene');
        assert.equal(first.muted, true); assert.equal(first.inline, true); assert.equal(first.origin, new URL(base).origin);
        assert.ok(mediaResponses > 0, 'Actually receive video from the server');
        await page.evaluate(() => { const video = document.querySelector('.lampac-aerial > video'); video.currentTime = video.duration - 0.3; });
        await page.waitForFunction(id => document.querySelector('.lampac-aerial')?.getAttribute('data-aerial') !== id &&
            document.querySelector('.lampac-aerial > video')?.currentTime > 1, first.id, { timeout: 40000 });
        await page.keyboard.press('ArrowRight');
        await page.waitForFunction(() => !document.querySelector('.lampac-aerial'));
        console.log('PASS WebKit/iPad profile: full app, migration, muted inline playback (' + Math.round(first.duration) +
            's/' + first.quality + '), real end transition, keyboard exit; all video remains same-origin');
        // Homepage extensions may attempt external calls; every such request was
        // blocked. The successful Aerial itself never requires client Apple TLS.
    } finally { await context.close(); await browser.close(); }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
