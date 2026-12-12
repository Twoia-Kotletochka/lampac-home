'use strict';
const assert = require('node:assert/strict');
const base = process.env.LAMPAC_TEST_LAN || 'http://127.0.0.1:9118';
const backend = process.env.LAMPAC_MANIFEST_BACKEND || base;
async function main() {
    const files = [], visited = new Set();
    async function walk(path) {
        if (visited.has(path)) return;
        visited.add(path);
        const response = await fetch(base + '/dlna?' + new URLSearchParams({ path }), { signal: AbortSignal.timeout(10000) });
        assert.equal(response.status, 200);
        const entries = await response.json();
        assert.ok(Array.isArray(entries));
        for (const entry of entries) {
            if (entry.type === 'folder') await walk(entry.path);
            else if (entry.type === 'file' && /\.(mkv|webm)$/i.test(entry.path)) files.push(entry.path);
        }
    }
    await walk('');
    const failures = []; let passed = 0, maxSeconds = 0;
    for (const path of files) {
        const start = performance.now();
        const response = await fetch(backend + '/dlna/browser.m3u8?' + new URLSearchParams({ path, uid: 'library-duration-regression' }),
            { signal: AbortSignal.timeout(40000) });
        const body = await response.text();
        maxSeconds = Math.max(maxSeconds, (performance.now() - start) / 1000);
        if (!response.ok) { failures.push({ path, status: response.status, error: body.slice(0, 300) }); continue; }
        assert.match(body, /^#EXTM3U/);
        const durations = [...body.matchAll(/#EXTINF:([^,]+)/g)].map(match => Number(match[1]));
        assert.ok(durations.length > 0 && durations.every(d => Number.isFinite(d) && d > 0 && d <= 30), 'Safe segment durations');
        passed++;
        if (passed % 10 === 0) console.log('Checked manifests: ' + passed);
    }
    console.log(JSON.stringify({ checked: files.length, passed, coldestManifestSeconds: +maxSeconds.toFixed(3), failures }));
    assert.equal(failures.length, 0, 'Every current library MKV/WebM manifest must load');
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
