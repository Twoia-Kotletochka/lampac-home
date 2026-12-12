'use strict';

// Uses a disposable Chromium started with --remote-debugging-port=19222.
// Mobile profiles verify Lampa UI/routing, NOT physical iOS/Safari playback.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium, webkit, devices } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const base = process.env.LAMPAC_TEST_LAN || 'http://127.0.0.1:9118';
const sampleFile = process.env.LAMPAC_DLNA_FILE || 'ExampleShow/Season01/ExampleShow.s01e01.mkv';
const retired = 'https://ipavlin98.github.io/lmp-plugins/anime-skip.js';
const profiles = [
    ['Windows browser', { viewport: { width: 1366, height: 900 }, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36' }],
    ['Windows Edge profile', { viewport: { width: 1366, height: 900 }, userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36 Edg/149.0.0.0' }],
    ['Mac Safari layout', { viewport: { width: 1366, height: 900 }, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Safari/605.1.15' }],
    ['Mac Chromium layout', { viewport: { width: 1366, height: 900 }, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36' }],
    ['Android phone', devices['Pixel 7']],
    ['Android tablet', { viewport: { width: 820, height: 1180 }, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 14; SM-X610) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36' }],
    ['iPhone layout', devices['iPhone 13']],
    ['iPad layout', devices['iPad Pro 11']]
];

async function main() {
    const browser = process.env.LAMPAC_TEST_BROWSER === 'webkit' ? await webkit.launch({ headless: true }) :
        await chromium.connectOverCDP(process.env.LAMPAC_BROWSER_CDP || 'http://127.0.0.1:19222');
    try {
        const selected = profiles.filter(([name]) => !process.env.LAMPAC_UI_PROFILE || name.toLowerCase().includes(process.env.LAMPAC_UI_PROFILE.toLowerCase()));
        assert.ok(selected.length, 'Select at least one UI profile');
        for (const [name, options] of selected) {
            const context = await browser.newContext(options);
            try {
                const page = await context.newPage();
                if (process.env.LAMPAC_DLNA_PLUGIN_FILE) {
                    const plugin = fs.readFileSync(process.env.LAMPAC_DLNA_PLUGIN_FILE, 'utf8')
                        .replaceAll('{localhost}', base).replaceAll('{token}', '');
                    await page.route('**/dlna.js**', route => route.fulfill({ contentType: 'application/javascript', body: plugin }));
                }
                const segmentRequests = [];
                page.on('request', request => {
                    const part = request.url().match(/\/browser-segment\/[a-f0-9]+\/(\d+)\.ts/);
                    if (part) segmentRequests.push(Number(part[1]));
                });
                page.setDefaultTimeout(35000);
                await page.addInitScript(({ retired, keep }) => {
                    // Seed an old device profile once; keep other extensions.
                    if (!localStorage.getItem('__dlna_check_seeded')) {
                        localStorage.setItem('__dlna_check_seeded', '1');
                        localStorage.setItem('language', 'ru');
                        localStorage.setItem('tmdb_lang', 'ru');
                        localStorage.setItem('plugins', JSON.stringify([
                            { url: retired, status: 1, name: 'Anime Skip' },
                            { url: keep, status: 1, name: 'Keep torrent actions' }
                        ]));
                    }
                }, { retired, keep: base + '/torrent-actions.js?v=20261009' });
                await page.goto(base, { waitUntil: 'domcontentloaded' });
                await page.waitForFunction(() => window.appready && window.plugin_lampac_dlna);
                await page.locator('.welcome').waitFor({ state: 'hidden' });
                await page.waitForFunction(retired => !JSON.stringify(Lampa.Storage.get('plugins', [])).includes(retired) &&
                    !JSON.stringify(Lampa.Plugins.get()).includes(retired), retired);
                const plugins = await page.evaluate(() => Lampa.Plugins.get());
                assert.ok(plugins.some(plugin => plugin.url.includes('/torrent-actions.js')), 'Keep unrelated extensions');
                const failures = await page.evaluate(() => Lampa.Plugins.errors());
                assert.ok(!JSON.stringify(failures).includes(retired), 'Retired Anime Skip must not leave a startup error');
                await page.evaluate(() => Lampa.Activity.push({ url: '', title: 'DLNA', component: 'lampac_dnla', page: 1 }));
                for (const term of sampleFile.split('/')) {
                    await page.waitForFunction(term => Array.from(document.querySelectorAll('.card')).some(card => String($(card).data('name') || card.innerText).includes(term)), term);
                    await page.evaluate(term => $('.card').filter(function () { return String($(this).data('name') || $(this).text()).includes(term); }).first().trigger('hover:enter'), term);
                }
                assert.ok(await page.getByText('Смотреть в браузере', { exact: true }).isVisible());
                assert.ok(await page.getByText('Скачать плейлист для VLC (.m3u)', { exact: true }).isVisible());
                await page.getByText('Смотреть в браузере', { exact: true }).click();
                await page.waitForFunction(() => document.querySelector('video')?.currentTime > 2);
                const start = await page.evaluate(() => ({
                    url: Lampa.Player.playdata().url, ready: document.querySelector('video').readyState,
                    error: document.querySelector('video').error?.message
                }));
                assert.equal(new URL(start.url).origin, new URL(base).origin, 'Same local origin, not an Internet stream');
                assert.equal(new URL(start.url).pathname, '/dlna/browser.m3u8');
                assert.equal(start.error, undefined);
                assert.equal(await page.evaluate(() => Hls.isSupported() ? Lampa.Player.playdata().hls_type : 'hlsjs'), 'hlsjs',
                    'Mac and Windows must use MSE when supported, even if native HLS is advertised');
                if ((name === 'Windows browser' || name === 'Windows Edge profile') && process.env.LAMPAC_UI_PHASE !== 'seek') {
                    const seconds = Number(process.env.LAMPAC_SMOOTH_SECONDS || 20);
                    await page.evaluate(() => {
                        const video = document.querySelector('video');
                        const quality = video.getVideoPlaybackQuality();
                        window.__dlnaSmooth = { waiting: [], times: [], baseline: { total: quality.totalVideoFrames, dropped: quality.droppedVideoFrames } };
                        video.addEventListener('waiting', () => __dlnaSmooth.waiting.push(video.currentTime));
                        function frame(_, info) { __dlnaSmooth.times.push(info.mediaTime); video.requestVideoFrameCallback(frame); }
                        video.requestVideoFrameCallback(frame);
                    });
                    await page.waitForFunction(seconds => document.querySelector('video').currentTime > seconds, seconds, { timeout: (seconds + 30) * 1000 });
                    const smooth = await page.evaluate(() => {
                        const video = document.querySelector('video'), times = __dlnaSmooth.times, quality = video.getVideoPlaybackQuality();
                        return { time: video.currentTime, error: video.error?.message, waiting: __dlnaSmooth.waiting,
                            reversed: times.filter((time, i) => i && time <= times[i - 1]).length,
                            maxStep: Math.max(...times.slice(1).map((time, i) => time - times[i])),
                            // Count only this steady-playback observation window,
                            // not frames dropped while the initial UI was loading.
                            total: quality.totalVideoFrames - __dlnaSmooth.baseline.total,
                            dropped: quality.droppedVideoFrames - __dlnaSmooth.baseline.dropped };
                    });
                    console.log('SMOOTH: ' + JSON.stringify(smooth));
                    assert.equal(smooth.error, undefined);
                    assert.deepEqual(smooth.waiting, [], 'No buffering after initial start');
                    assert.equal(smooth.reversed, 0, 'No backward/duplicate presentation timestamps');
                    assert.ok(smooth.maxStep < 0.17, 'No presentation freezes/skips over multiple frames');
                    assert.ok(smooth.dropped / smooth.total < 0.01, 'Fewer than 1% dropped frames');
                }
                async function scrub(fraction) {
                    // show() initializes the panel; toggle() actually reveals
                    // it again after its playback auto-hide timer has fired.
                    await page.evaluate(() => Lampa.PlayerPanel.toggle());
                    const duration = await page.evaluate(() => document.querySelector('video').duration);
                    const bar = page.locator('.player-panel__timeline:visible').first();
                    const box = await bar.boundingBox();
                    assert.ok(box && box.width > 0, 'Visible seek bar');
                    // Locator actions wait until the auto-hidden panel finishes
                    // sliding in; absolute mouse coordinates can miss the bar.
                    const position = { x: box.width * fraction, y: box.height / 2 };
                    if (options.hasTouch) await bar.tap({ position });
                    else await bar.click({ position });
                    try { await page.waitForFunction(target => {
                        const video = document.querySelector('video');
                        return !video.seeking && video.readyState >= 3 && video.currentTime > target + 1 && video.currentTime < target + 12;
                    }, duration * fraction, { timeout: 20000 }); }
                    catch (error) {
                        console.log('SEEK DIAGNOSTIC: ' + JSON.stringify(await page.evaluate(() => {
                            const video = document.querySelector('video');
                            return { time: video?.currentTime, duration: video?.duration, seeking: video?.seeking,
                                ready: video?.readyState, paused: video?.paused, error: video?.error?.message,
                                buffer: video ? Array.from({ length: video.buffered.length }, (_, i) => [video.buffered.start(i), video.buffered.end(i)]) : [],
                                info: $('.player-info__error').text() };
                        })) + ' requests=' + JSON.stringify(segmentRequests.slice(-12)));
                        throw error;
                    }
                }
                segmentRequests.length = 0;
                await scrub(0.48);
                assert.ok(segmentRequests.some(index => index > 100), 'Seek requests the target segment instead of downloading from the beginning');
                await scrub(0.10);
                console.log('PASS: ' + name + ': actual seek-bar click/tap forward and backward, direct target-segment request, shared DLNA menu and saved plugin cleanup');
            } finally { await context.close(); }
        }
    } finally { await browser.close(); }
}

main().catch(error => { console.error(error.stack); process.exitCode = 1; });
