'use strict';
// Bounded requests to real, silent Apple Aerial assets; no full video download.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const base = process.env.LAMPAC_TEST_LAN || 'http://127.0.0.1:19118';
const root = path.resolve(__dirname, '../..');
const catalog = JSON.parse(fs.readFileSync(path.join(root, 'lampac-docker/screensaver/aerial-catalog.json')));
const ca = new crypto.X509Certificate(fs.readFileSync(path.join(root, 'lampac-docker/modules/TorrentActions/apple-root-ca.pem')));
assert.equal(ca.fingerprint256.replaceAll(':', ''), 'B0B1730ECBC7FF4505142C49F1295E6EDA6BCAED7E2C68C5BE91B5A11001F024');
assert.ok(catalog.length >= 50 && catalog.every(x => ['cityscape', 'landscape'].includes(x.type)));
assert.equal(new Set(catalog.map(x => x.id)).size, catalog.length);
const clip = catalog.find(x => /Great Wall/.test(x.name)) || catalog[0];
const url = base + '/screensaver/aerial/' + clip.id + '/1080.mov';
async function request(url, options = {}) { return fetch(url, { ...options, signal: AbortSignal.timeout(20000) }); }
async function main() {
    for (const method of ['POST', 'PUT', 'DELETE']) {
        const r = await request(url, { method }); assert.equal(r.status, 405); await r.body.cancel();
    }
    const options = await request(url, { method: 'OPTIONS', headers: { Origin: 'null', 'Access-Control-Request-Headers': 'Range' } });
    assert.equal(options.status, 204); assert.equal(options.headers.get('access-control-allow-origin'), '*');
    for (const [tail, expected] of [
        ['not-an-id/1080.mov', 400], ['00000000-0000-0000-0000-000000000000/1080.mov', 404],
        [clip.id + '/8k.mov', 400], [clip.id + '/1080.mov?url=http://127.0.0.1/', 400],
        [clip.id + '/1080.mov?host=example.test', 400], [clip.id + '/1080.mov?token=not-accepted', 400]
    ]) {
        const r = await request(base + '/screensaver/aerial/' + tail); assert.equal(r.status, expected, tail); await r.body.cancel();
    }
    for (const range of ['nonsense', 'bytes=0-1,4-5', 'items=0-1', 'bytes=9-2']) {
        const r = await request(url, { headers: { Range: range } }); assert.equal(r.status, 400, range); await r.body.cancel();
    }
    const invalidIfRange = await request(url, { headers: { Range: 'bytes=0-127', 'If-Range': 'not-an-etag-or-date' } });
    assert.equal(invalidIfRange.status, 400); await invalidIfRange.body.cancel();
    const first = await request(url, { headers: { Range: 'bytes=0-255' } });
    assert.equal(first.status, 206); assert.equal(first.headers.get('accept-ranges'), 'bytes');
    assert.equal(first.headers.get('content-length'), '256');
    assert.match(first.headers.get('content-type'), /^video\//);
    const range = /^bytes 0-255\/(\d+)$/.exec(first.headers.get('content-range'));
    assert.ok(range); const length = Number(range[1]); assert.ok(length > 10 * 1024 * 1024, 'A complete long original, not a short local clip');
    const etag = first.headers.get('etag');
    const bytes = Buffer.from(await first.arrayBuffer()); assert.equal(bytes.length, 256);
    assert.ok(['ftyp', 'wide', 'moov'].includes(bytes.subarray(4, 8).toString('ascii')), 'MOV container bytes');
    const head = await request(url, { method: 'HEAD' });
    assert.equal(head.status, 200); assert.equal(Number(head.headers.get('content-length')), length);
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    const tail = await request(url, { headers: { Range: 'bytes=-128' } });
    assert.equal(tail.status, 206); assert.equal(Number(tail.headers.get('content-length')), 128);
    assert.equal(tail.headers.get('content-range'), 'bytes ' + (length - 128) + '-' + (length - 1) + '/' + length);
    assert.equal((await tail.arrayBuffer()).byteLength, 128);
    const matching = await request(url, { headers: { Range: 'bytes=0-127', 'If-Range': etag } });
    assert.equal(matching.status, 206); assert.equal((await matching.arrayBuffer()).byteLength, 128);
    const outside = await request(url, { headers: { Range: 'bytes=' + (length + 1) + '-' } });
    assert.equal(outside.status, 416);
    // Apple's 416 may omit Content-Range; never invent metadata upstream did not send.
    if (outside.headers.get('content-range')) assert.equal(outside.headers.get('content-range'), 'bytes */' + length);
    assert.equal((await outside.arrayBuffer()).byteLength, 0);
    console.log('PASS: official pinned Apple CA, fixed catalog, method/input validation, CORS, real MOV bytes, HEAD, single/suffix Range, If-Range and 416; no full download');
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
