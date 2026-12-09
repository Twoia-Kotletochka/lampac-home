'use strict';

// Real Lampa controls and natural media ended events; no physical Safari claim.
const assert = require('node:assert/strict');
const { chromium, devices } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const base = process.env.LAMPAC_TEST_LAN || 'http://127.0.0.1:9118';
const sample = process.env.LAMPAC_DLNA_FILE || 'ExampleShow/Season01/ExampleShow.s01e01.mkv';
const profiles = [
    ['Mac layout', { viewport: { width: 1366, height: 900 }, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Safari/605.1.15' }],
    ['iPad layout', devices['iPad Pro 11']],
    ['Windows layout', { viewport: { width: 1366, height: 900 } }]
];

async function main() {
    const browser = await chromium.connectOverCDP(process.env.LAMPAC_BROWSER_CDP || 'http://127.0.0.1:19222');
    try {
        for (const [name, options] of profiles.filter(([name]) => !process.env.LAMPAC_UI_PROFILE || name.includes(process.env.LAMPAC_UI_PROFILE))) {
            const context = await browser.newContext(options);
            try {
                const page = await context.newPage();
                page.setDefaultTimeout(35000);
                page.on('pageerror', error => console.error('Browser error:', error.message));
                await page.addInitScript(() => {
                    localStorage.setItem('language', 'ru');
                    localStorage.setItem('playlist_next', 'true');
                    localStorage.setItem('player_timecode', 'again');
                });
                await page.goto(base, { waitUntil: 'domcontentloaded' });
                await page.waitForFunction(() => window.appready && window.plugin_lampac_dlna);
                await page.locator('.welcome').waitFor({ state: 'hidden' });
                await page.evaluate(() => Lampa.Activity.push({ url: '', title: 'DLNA', component: 'lampac_dnla', page: 1 }));
                for (const part of sample.split('/')) {
                    await page.waitForFunction(part => $('.card').filter(function () { return $(this).data('name') === part; }).length > 0, part);
                    await page.evaluate(part => $('.card').filter(function () { return $(this).data('name') === part; }).first().trigger('hover:enter'), part);
                }
                await page.getByText('Смотреть в браузере', { exact: true }).click();
                await page.waitForFunction(() => Lampa.PlayerVideo.video()?.currentTime > 1);
                const playlist = await page.evaluate(() => Lampa.PlayerPlaylist.get().map(item => ({ path: item.lampac_dlna_path, url: item.url })));
                const index = playlist.findIndex(item => item.path === sample);
                assert.ok(index >= 0 && index < playlist.length - 1, 'Sample must have a following episode');
                assert.equal(new Set(playlist.map(item => item.path)).size, playlist.length);
                for (const entry of playlist) {
                    assert.ok(entry.path && !entry.path.endsWith('/'));
                    if (/\.(mkv|webm)$/i.test(entry.path)) assert.equal(new URL(entry.url).pathname, '/dlna/browser.m3u8');
                }
                async function playing(file) {
                    await page.waitForFunction(file => {
                        const media = Lampa.PlayerVideo.video();
                        return Lampa.Player.playdata()?.lampac_dlna_path === file && media && !media.paused && !media.seeking && media.readyState >= 3 && media.currentTime > 1 && !media.error;
                    }, file);
                }
                async function press(control) {
                    await page.evaluate(() => Lampa.PlayerPanel.show(true));
                    const button = page.locator('.player-panel__' + control + ':visible').first();
                    if (options.hasTouch) await button.tap(); else await button.click();
                }
                const next = playlist[index + 1].path;
                await press('next');
                await playing(next);
                await press('prev');
                await playing(sample);
                await page.evaluate(() => Lampa.PlayerVideo.to(Lampa.PlayerVideo.video().duration - 2));
                await playing(next);
                // Disable the standard setting: natural ended must not skip an episode.
                await page.evaluate(() => { Lampa.Storage.set('playlist_next', 'false'); Lampa.PlayerVideo.to(Lampa.PlayerVideo.video().duration - 2); });
                assert.equal(await page.evaluate(() => Lampa.Storage.field('playlist_next')), false);
                await page.waitForFunction(() => Lampa.PlayerVideo.video().ended);
                assert.equal(await page.evaluate(() => Lampa.Player.playdata().lampac_dlna_path), next);
                await press('next');
                if (index + 2 < playlist.length) await playing(playlist[index + 2].path);
                console.log('PASS: ' + name + ': actual Next/Previous click or tap, natural ended autoadvance, disabled-auto setting and compatible full-folder playlist');
            } finally { await context.close(); }
        }
    } finally { await browser.close(); }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
