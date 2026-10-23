'use strict';

// Only resets the dedicated synthetic fixture, never a user's torrent.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const decodeTorrent = require('./torrent-decode.cjs');
const { readTorrent } = require('../torrent-export/bolt-reader.cjs');
const base = process.env.LAMPAC_TEST_EDGE || 'http://127.0.0.1:19119';
const api = 'http://127.0.0.1:9118/ts/torrents';
const [user, password] = fs.readFileSync(path.join(__dirname, '../creds.txt'), 'utf8').trim().split(/\r?\n/);
const headers = { Authorization: 'Basic ' + Buffer.from(user + ':' + password).toString('base64') };
async function post(body) {
    const response = await fetch(api, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
    assert.equal(response.status, 200);
    return response;
}
async function main() {
    const fixture = await fetch('http://127.0.0.1:19224/fixture').then(r => r.json());
    assert.equal(fixture.hash, '84e726cad7ae3136a7a73a1626c1ee2933d8e785');
    await post({ action: 'rem', hash: fixture.hash });
    assert.equal(readTorrent(path.join(__dirname, '../../data/ts/config.db'), fixture.hash), null);
    const link = 'magnet:?xt=urn:btih:' + fixture.hash + '&tr=' + encodeURIComponent('http://127.0.0.1:19224/announce');
    await post({ action: 'add', link, save_to_db: false });
    let ready = false;
    for (let attempt = 0; attempt < 100; attempt++) {
        const status = await (await post({ action: 'get', hash: fixture.hash })).json();
        if (status.file_stats?.length === 2) { ready = true; break; }
        await new Promise(resolve => setTimeout(resolve, 200));
    }
    assert.ok(ready, 'Synthetic magnet metadata received from local seeder');
    assert.equal(readTorrent(path.join(__dirname, '../../data/ts/config.db'), fixture.hash), null);
    const exported = await fetch(base + '/torrent-download/magnet-fixture.torrent?hash=' + fixture.hash, { headers, signal: AbortSignal.timeout(15000) });
    assert.equal(exported.status, 200);
    const torrent = decodeTorrent(Buffer.from(await exported.arrayBuffer()));
    assert.equal(crypto.createHash('sha1').update(torrent.infoBytes).digest('hex'), fixture.hash);
    assert.equal(torrent.info.files.length, 2);
    assert.ok(torrent['announce-list'].some(tier => tier.some(tracker => tracker.toString() === 'http://127.0.0.1:19224/announce')));
    assert.ok(readTorrent(path.join(__dirname, '../../data/ts/config.db'), fixture.hash)?.InfoBytes);
    const stats = await fetch('http://127.0.0.1:19224/fixture').then(r => r.json());
    assert.ok(stats.metadataRequests > fixture.metadataRequests);
    console.log('PASS: magnet-only unsaved torrent, real peer metadata exchange, automatic metadata persistence, exported .torrent with matching infohash and trackers');
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
