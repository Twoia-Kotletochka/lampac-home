'use strict';

// Chromium component integration with the deployed Lampa APIs. TV/iPad profiles
// and file:// reproduce routing/controls, not physical TV or Safari decoders.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, devices } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const base = process.env.LAMPAC_TEST_LAN || 'http://127.0.0.1:9118';
const plugin = base + '/screensaver/plugin.js?v=aerial-3';
const local = base + '/screensaver/idle-v1.mp4';
const footage = ['clouds-v1.mp4', 'river-v1.mp4', 'sunflower-v1.mp4'];
const profiles = [
    ['Edge browser', { viewport: { width: 1366, height: 900 }, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/149.0.0.0 Safari/537.36 Edg/149.0.0.0' }, false],
    ['iPad layout', devices['iPad Pro 11'], false],
    ['Android TV file app', { viewport: { width: 1920, height: 1080 }, userAgent: 'Mozilla/5.0 (Linux; Android 11; Android TV) AppleWebKit/537.36 Chrome/90.0.4430.210 Safari/537.36' }, true],
    ['webOS file app', { viewport: { width: 1920, height: 1080 }, userAgent: 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 Chrome/87.0.4280.88 Safari/537.36 WebAppManager' }, true],
    ['Tizen file app', { viewport: { width: 1920, height: 1080 }, userAgent: 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 6.0) AppleWebKit/537.36 Version/6.0 TV Safari/537.36' }, true]
];

async function main() {
    const response = await fetch(base + '/lampa-main/app.min.js');
    assert.ok(response.ok);
    const source = await response.text();
    const bootstrap = 'if (!window.fitst_load) {';
    assert.equal(source.split(bootstrap).length, 2, 'Known Lampa bootstrap');
    // Export the real classes/templates but skip unrelated home-page/network
    // startup. Otherwise its delayed showApp() closes a component under test.
    const componentSource = source.replace(bootstrap, bootstrap + ' initClass(); return;');
    const browser = await chromium.connectOverCDP(process.env.LAMPAC_BROWSER_CDP || 'http://127.0.0.1:19222');
    try {
        const selected = profiles.filter(([name]) => !process.env.LAMPAC_SCREENSAVER_PROFILE || name.toLowerCase().includes(process.env.LAMPAC_SCREENSAVER_PROFILE.toLowerCase()));
        assert.ok(selected.length, 'Select at least one screensaver profile');
        for (const [name, options, native] of selected) {
            const context = await browser.newContext(options);
            try {
                const page = await context.newPage();
                const requests = [];
                let failAerial = false;
                await page.route('**/*', route => {
                    const url = route.request().url();
                    if (process.env.LAMPAC_SCREENSAVER_OLD_SOURCE && url === base + '/screensaver/old-v1.js') {
                        return route.fulfill({ contentType: 'application/javascript', body: fs.readFileSync(process.env.LAMPAC_SCREENSAVER_OLD_SOURCE) });
                    }
                    if (url === base + '/__screensaver-check') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><head></head><body></body></html>' });
                    if (/^https?:/.test(url) && !url.startsWith(base + '/')) return route.abort();
                    if (url.includes('/screensaver/')) requests.push(url);
                    if (failAerial && new URL(url).pathname.startsWith('/screensaver/aerial/')) return route.abort();
                    if (process.env.LAMPAC_SCREENSAVER_SOURCE && url.includes('/screensaver/')) {
                        const file = new URL(url).pathname.split('/').pop();
                        if (['plugin.js', 'footage-poster-v1.jpg', ...footage].includes(file)) {
                            return route.fulfill({ contentType: file.endsWith('.js') ? 'application/javascript' : file.endsWith('.jpg') ? 'image/jpeg' : 'video/mp4',
                                body: fs.readFileSync(path.resolve(__dirname, '../../lampac-docker/screensaver', file)) });
                        }
                    }
                    return route.continue();
                });
                await page.addInitScript(() => {
                    localStorage.setItem('language', 'ru');
                    localStorage.setItem('tmdb_lang', 'ru');
                    // Old automatic HTTPS switch must not overwrite explicit choices.
                    localStorage.setItem('screensaver_fixed', '1');
                });
                await page.goto(native ? 'file:///dev/null' : base + '/__screensaver-check');
                await page.evaluate(() => { window.lampa_settings = { lang_use: false, mirrors: false, geo: false }; });
                for (const file of ['vender/jquery/jquery.js', 'vender/notify/notify.js', 'vender/scrollbar/jquery.scrollbar.js',
                    'vender/navigator/navigator.js', 'vender/keypad/keypad.js']) {
                    await page.addScriptTag({ url: base + '/lampa-main/' + file });
                }
                await page.addScriptTag({ content: componentSource });
                await page.addStyleTag({ content: '.screensaver-layer{position:fixed;left:0;top:0;width:100%;height:100%;z-index:10000;display:none}' });
                await page.waitForFunction(() => window.Lampa && Lampa.Screensaver);
                await page.evaluate(() => {
                    Lampa.Params.init();
                    Lampa.Keypad.init();
                    Lampa.Keypad.enable();
                    Lampa.Storage.set('screensaver_type', 'aerial');
                });
                if (process.env.LAMPAC_SCREENSAVER_OLD_SOURCE) {
                    await page.addScriptTag({ url: base + '/screensaver/old-v1.js' });
                    assert.ok(await page.evaluate(() => window.lampacScreensaver.version < 3));
                }
                await page.addScriptTag({ url: plugin });
                assert.equal(await page.evaluate(() => window.lampacScreensaver.version), 3, 'Upgrade after cached v1/v2 loaded first');
                assert.equal(await page.evaluate(() => Lampa.Storage.field('screensaver_type')), 'aerial', 'Keep saved choice');
                assert.deepEqual(await page.evaluate(() => window.lampacScreensaver.localUrls), footage.map(file => base + '/screensaver/' + file), 'Use server URLs, not file://');
                await page.evaluate(() => {
                    if (!Lampa.Screensaver.html) Lampa.Screensaver.init();
                    Lampa.Screensaver.enable();
                    Lampa.Screensaver.show('aerial');
                });
                await page.waitForFunction(() => document.querySelector('.lampac-aerial[data-mode="aerial"] > video')?.currentTime > 1.2, null, { timeout: 55000 });
                const panorama = await page.evaluate(() => {
                    const video = document.querySelector('.lampac-aerial > video');
                    return { url: video.currentSrc, duration: video.duration, muted: video.muted, inline: video.hasAttribute('playsinline'),
                        id: Lampa.Screensaver.screensaver.item.id, name: document.querySelector('.lampac-aerial-name').textContent };
                });
                assert.ok(panorama.duration > 30, 'Use a real long Aerial, not a short local sample');
                assert.equal(new URL(panorama.url).origin, base, 'Native/file clients stream through the script server too');
                assert.match(new URL(panorama.url).pathname, /^\/screensaver\/aerial\/[0-9A-Fa-f-]+\/(?:1080|4k)\.mov$/);
                assert.ok(panorama.muted && panorama.inline && panorama.name);
                assert.equal(await page.locator('.lampac-idle').count(), 0, 'Local short clips are not the primary saver');
                await page.evaluate(() => { const video = document.querySelector('.lampac-aerial > video'); video.currentTime = video.duration - 0.2; });
                await page.waitForFunction(id => Lampa.Screensaver.screensaver.item.id !== id && document.querySelector('.lampac-aerial > video')?.currentTime > 0.2, panorama.id, { timeout: 40000 });
                await page.keyboard.press('ArrowRight');
                await page.waitForFunction(() => !document.querySelector('.lampac-aerial'));
                console.log('PASS:', name, 'long Aerial playback through local origin, complete-end next landmark and remote-key exit; duration', panorama.duration);
                await page.evaluate(() => {
                    if (!Lampa.Screensaver.html) Lampa.Screensaver.init();
                    Lampa.Screensaver.enable();
                    Lampa.Screensaver.show('lampac_offline');
                });
                await page.waitForFunction(() => document.querySelector('.lampac-idle video')?.currentTime > 1.2);
                assert.equal(await page.locator('.screensaver__preload').count(), 0);
                const first = await page.evaluate(() => {
                    window.__idleInstance = Lampa.Screensaver.screensaver;
                    const video = document.querySelector('.lampac-idle video');
                    return { muted: video.muted, inline: video.hasAttribute('playsinline'), error: video.error?.code };
                });
                assert.deepEqual(first, { muted: true, inline: true, error: undefined });
                const seen = new Set([await page.locator('.lampac-idle').getAttribute('data-footage')]);
                for (let i = 0; i < 2; i++) {
                    const old = await page.locator('.lampac-idle').getAttribute('data-footage');
                    await page.evaluate(() => { const video = document.querySelector('.lampac-idle video'); video.currentTime = video.duration - 0.15; });
                    await page.waitForFunction(old => document.querySelector('.lampac-idle')?.getAttribute('data-footage') !== old && document.querySelector('.lampac-idle video')?.currentTime > 0.2, old);
                    seen.add(await page.locator('.lampac-idle').getAttribute('data-footage'));
                }
                assert.equal(seen.size, 3, 'Rotate through all three different real footage clips');
                await page.keyboard.press('ArrowRight');
                await page.waitForFunction(() => !document.querySelector('.lampac-idle'));
                assert.equal(await page.evaluate(() => window.__idleInstance.closed), true, 'Release local timer/video on remote key');

                // CUB default uses the local file; a failed custom URL must fall back.
                await page.evaluate(() => { Lampa.Storage.set('cub_screensaver', ''); Lampa.Screensaver.show('cub'); });
                await page.waitForFunction(() => document.querySelector('.lampac-idle video')?.currentTime > 0.5);
                await stop(page);
                await page.evaluate(() => {
                    window.__releasedIdleClocks = 0;
                    const createTime = Lampa.Utils.time;
                    Lampa.Utils.time = function () {
                        const clock = createTime.apply(this, arguments);
                        const destroy = clock.destroy;
                        clock.destroy = function () { window.__releasedIdleClocks++; return destroy.apply(this, arguments); };
                        return clock;
                    };
                });
                await page.evaluate(base => { Lampa.Screensaver.show('cub', { url: base + '/__missing_idle_video.mp4' }); }, base);
                await page.waitForFunction(() => document.querySelector('.lampac-idle video')?.currentTime > 0.5, null, { timeout: 13000 });
                await stop(page);
                assert.equal(await page.evaluate(() => window.__releasedIdleClocks), 1, 'Release remote clock subscription on fallback');

                // Three blocked Aerial streams must not leave an indefinite spinner.
                failAerial = true;
                await page.evaluate(() => Lampa.Screensaver.show('aerial'));
                await page.waitForFunction(() => document.querySelector('.lampac-idle video')?.currentTime > 0.5, null, { timeout: 13000 });
                assert.equal(await page.locator('.screensaver__preload').count(), 0);
                await stop(page);
                await page.evaluate(() => Lampa.Screensaver.show('aerial'));
                await page.waitForFunction(() => !!document.querySelector('.lampac-idle'), null, { timeout: 13000 });
                await stop(page);
                failAerial = false;

                // Complete LAN video loss/blocked autoplay still has an idle display.
                await page.evaluate(() => {
                    window.__savedIdlePlay = HTMLMediaElement.prototype.play;
                    HTMLMediaElement.prototype.play = function () { return Promise.reject(new DOMException('Blocked', 'NotAllowedError')); };
                    Lampa.Screensaver.show('lampac_local');
                });
                await page.waitForFunction(() => document.querySelector('.lampac-idle')?.getAttribute('data-mode') === 'background');
                await stop(page);
                await page.evaluate(() => { HTMLMediaElement.prototype.play = window.__savedIdlePlay; });
                await page.route('**/screensaver/*-v1.mp4', route => route.abort());
                await page.evaluate(() => Lampa.Screensaver.show('lampac_local'));
                await page.waitForFunction(() => document.querySelector('.lampac-idle')?.getAttribute('data-mode') === 'background');
                assert.equal(await page.locator('.screensaver__preload, .lampac-idle video').count(), 0);
                assert.match(await page.locator('.lampac-idle-time').innerText(), /^\d\d:\d\d$/);
                assert.match(await page.locator('.lampac-idle').evaluate(el => el.style.backgroundImage), /footage-poster-v1\.jpg/);
                assert.ok(!(await page.locator('.lampac-idle').evaluate(el => getComputedStyle(el).backgroundImage)).includes('gradient'), 'Offline fallback is a nature frame, not a gradient');
                await page.evaluate(() => { const idle = Lampa.Screensaver.screensaver; idle.started -= 31000; idle.update(); });
                assert.equal(await page.locator('.lampac-idle-clock').evaluate(el => el.style.left), '60%');
                await stop(page);

                // Exercise the actual idle timer rather than only show().
                await page.evaluate(() => {
                    Lampa.Storage.set('screensaver_type', 'aerial');
                    Lampa.Storage.set('screensaver', true);
                    Lampa.Storage.set('screensaver_time', 0.01);
                    Lampa.Screensaver.enable();
                });
                await page.waitForFunction(() => Lampa.Screensaver.worked && !!document.querySelector('.lampac-aerial'));
                await page.evaluate(() => Lampa.Screensaver.disable());
                await stop(page);
                assert.ok(footage.every(file => requests.some(url => url.includes('/' + file))), 'Actually request all local footage');
                if (!process.env.LAMPAC_SCREENSAVER_OLD_SOURCE) assert.ok(!requests.includes(local), 'Never use the retired gradient video');
                console.log('PASS:', name, 'three-footage rotation, idle timer, remote exit, CUB/Aerial failures, offline nature frame, cleanup');
            } finally { await context.close(); }
        }
        if (process.env.LAMPAC_SCREENSAVER_FULL) await fullStartup(browser);
    } finally { await browser.close(); }
}

async function fullStartup(browser) {
    const context = await browser.newContext();
    try {
        const page = await context.newPage();
        await page.addInitScript(() => {
            localStorage.setItem('language', 'ru');
            localStorage.setItem('tmdb_lang', 'ru');
            localStorage.setItem('remove_white_and_demo', '1');
            localStorage.setItem('parser_use', '1');
            localStorage.setItem('plugins', JSON.stringify([{ url: location.origin + '/torrent-actions.js?v=20261009', status: 1, name: 'Torrent actions' }]));
        });
        await page.goto(base, { waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => window.appready && window.lampacScreensaver, null, { timeout: 55000 });
        // Existing startup extensions may perform a one-time reload on first boot.
        await page.waitForTimeout(5000);
        await page.waitForFunction(() => window.appready && window.lampacScreensaver, null, { timeout: 30000 });
        assert.equal(await page.evaluate(() => Lampa.Storage.field('screensaver_type')), 'aerial');
        assert.equal(await page.evaluate(() => window.lampacScreensaver.version), 3);
        await page.evaluate(() => { Lampa.Screensaver.enable(); Lampa.Screensaver.show(); });
        await page.waitForFunction(() => document.querySelector('.lampac-aerial[data-mode="aerial"] > video')?.currentTime > 2, null, { timeout: 55000 });
        const first = await page.locator('.lampac-aerial').getAttribute('data-aerial');
        await page.evaluate(() => { const video = document.querySelector('.lampac-aerial > video'); video.currentTime = video.duration - 0.3; });
        await page.waitForFunction(first => document.querySelector('.lampac-aerial')?.getAttribute('data-aerial') !== first && document.querySelector('.lampac-aerial > video')?.currentTime > 0.2, first, { timeout: 40000 });
        await page.keyboard.press('ArrowRight');
        await page.waitForFunction(() => !document.querySelector('.lampac-aerial'));
        console.log('PASS: full application startup, Aerial default, next long panorama and keyboard exit');
    } finally { await context.close(); }
}

async function stop(page) {
    await page.evaluate(() => Lampa.Screensaver.stopSlideshow());
    await page.waitForFunction(() => !document.querySelector('.lampac-idle, .lampac-idle-guard, .lampac-aerial'));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
