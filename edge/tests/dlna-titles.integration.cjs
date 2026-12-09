'use strict';
const assert = require('node:assert/strict'), cp = require('node:child_process'), crypto = require('node:crypto');
const container = process.env.LAMPAC_TEST_CONTAINER || 'lampac-metadata-check';
const base = process.env.LAMPAC_TEST_LAN || 'http://127.0.0.1:19118';
function run(args) { return cp.execFileSync('docker', ['exec', container, ...args], { encoding: 'utf8' }); }
async function post(paths) {
    return fetch(base + '/dlna/titles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(paths) });
}
async function main() {
    assert.ok(container.endsWith('-check'));
    const config = JSON.parse(cp.execFileSync('docker', ['inspect', container], { encoding: 'utf8' }))[0];
    assert.ok(!config.Mounts.some(m => '/lampac/data/dlna'.startsWith(m.Destination.replace(/\/$/, '') + '/') || m.Destination === '/lampac/data/dlna'),
        'Never generate fixtures on the real library');
    const folder = 'titles-' + crypto.randomUUID(); run(['mkdir', '-p', 'data/dlna/' + folder]);
    const examples = [
        ['priority', ['-metadata:s:v:0', 'title=English episode', '-metadata:s:v:0', 'language=eng', '-metadata:s:v:0', 'TITLE-ukr=Українська назва', '-metadata:s:v:0', 'TITLE-rus=Русское название'], 'Русское название', 'ru'],
        ['ukrainian', ['-metadata:s:v:0', 'TITLE-eng=English episode', '-metadata:s:v:0', 'TITLE-uk-UA=Українська назва'], 'Українська назва', 'uk'],
        ['english', ['-metadata:s:v:0', 'title=English episode', '-metadata:s:v:0', 'language=eng'], 'English episode', 'en'],
        ['global', ['-metadata', 'TITLE-ru-RU=Русское название фильма'], 'Русское название фильма', 'ru'],
        ['dubbing', ['-metadata:s:a:0', 'TITLE-rus=Название студии озвучки'], undefined, undefined],
        ['technical', ['-metadata:s:v:0', 'title=H.264'], undefined, undefined],
        ['unknown', ['-metadata:s:v:0', 'title=Unmarked title'], 'Unmarked title', 'und'],
        ['markup', ['-metadata:s:v:0', 'TITLE-rus=<img src=x onerror=alert(1)>'], '<img src=x onerror=alert(1)>', 'ru']
    ];
    for (const [name, metadata, title, language] of examples) {
        const file = folder + '/' + name + '.mkv';
        run(['data/ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=size=160x90:rate=24', '-f', 'lavfi', '-i', 'sine=sample_rate=48000',
            '-t', '0.2', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1', '-c:a', 'aac', ...metadata, 'data/dlna/' + file]);
        const r = await post([file]); assert.equal(r.status, 200);
        const [result] = await r.json();
        assert.equal(result.title, title, name); assert.equal(result.language, language, name);
        assert.equal(result.path, file);
        assert.ok(!JSON.stringify(result).includes('/lampac/'), 'Do not expose host/container absolute paths');
    }
    assert.equal((await post(Array(65).fill('too-many.mkv'))).status, 400);
    assert.equal((await post([null])).status, 400);
    const unsafe = await (await post(['/etc/passwd', '../passwd', 'https://example.org/x.mkv', 'missing.mkv'])).json();
    assert.ok(unsafe.every(result => !result.title && result.titles.length === 0));
    const repeated = await (await post([folder + '/priority.mkv', folder + '/priority.mkv'])).json();
    assert.equal(repeated.length, 1);
    console.log('PASS: actual local metadata, RU > UK > EN > unmarked, language aliases, global/video titles, no dubbing labels, technical filters, Unicode/markup safety contract, bounds and retries');
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
