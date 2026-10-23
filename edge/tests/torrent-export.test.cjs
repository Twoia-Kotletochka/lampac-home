'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readTorrent, checksum } = require('../torrent-export/bolt-reader.cjs');
const { torrentFile, filename } = require('../torrent-export/server.cjs');

const info = Buffer.from('d6:lengthi123e4:name8:test.mkv12:piece lengthi16384e6:pieces20:01234567890123456789e');
const hash = crypto.createHash('sha1').update(info).digest('hex');
const record = { InfoBytes: info.toString('base64'), Trackers: [['https://tracker.example/announce?passkey=test'], ['udp://tracker.example:80']], DisplayName: 'test' };
const torrent = torrentFile(record, hash);
assert.ok(torrent.includes(Buffer.concat([Buffer.from('4:info'), info])));
assert.ok(torrent.includes(Buffer.from('https://tracker.example/announce?passkey=test')));
assert.ok(torrent.includes(Buffer.from('udp://tracker.example:80')));
assert.equal(torrentFile({}, hash), null);
assert.throws(() => torrentFile(record, '0'.repeat(40)), /hash mismatch/);
assert.throws(() => torrentFile({ InfoBytes: 'not base64' }, hash), /Invalid/);
assert.equal(filename('/torrent-download/' + encodeURIComponent('Фильм.torrent')), 'Фильм.torrent');
assert.equal(filename('/torrent-download/%0D%0Atest.torrent'), 'test.torrent');
assert.equal(filename('/torrent-download/../../bad'), 'download.torrent');

// Synthetic bbolt pages: branch descent, leaf offsets, overflow, inline buckets,
// checksums and deletion. Runtime artifacts stay in a fresh temporary directory.
const size = 4096;
function page(id, flags, entries) {
    const length = 16 + entries.length * 16 + entries.reduce((sum, e) => sum + Buffer.byteLength(e.key) + (e.value?.length || 0), 0);
    const bytes = Buffer.alloc(Math.ceil(length / size) * size);
    bytes.writeBigUInt64LE(BigInt(id)); bytes.writeUInt16LE(flags, 8);
    bytes.writeUInt16LE(entries.length, 10); bytes.writeUInt32LE(bytes.length / size - 1, 12);
    let data = 16 + entries.length * 16;
    entries.forEach((entry, index) => {
        const element = 16 + index * 16, key = Buffer.from(entry.key);
        if (flags === 2) {
            bytes.writeUInt32LE(entry.flags || 0, element); bytes.writeUInt32LE(data - element, element + 4);
            bytes.writeUInt32LE(key.length, element + 8); bytes.writeUInt32LE(entry.value.length, element + 12);
        } else {
            bytes.writeUInt32LE(data - element, element); bytes.writeUInt32LE(key.length, element + 4);
            bytes.writeBigUInt64LE(BigInt(entry.child), element + 8);
        }
        key.copy(bytes, data); data += key.length;
        if (entry.value) { entry.value.copy(bytes, data); data += entry.value.length; }
    });
    return bytes;
}
function database(inline = false, deleted = false) {
    const bytes = Buffer.alloc(size * 16);
    for (const [id, txid] of [[0, 2], [1, 1]]) {
        const offset = id * size;
        bytes.writeBigUInt64LE(BigInt(id), offset); bytes.writeUInt16LE(4, offset + 8);
        bytes.writeUInt32LE(0xed0cdaed, offset + 16); bytes.writeUInt32LE(2, offset + 20);
        bytes.writeUInt32LE(size, offset + 24); bytes.writeBigUInt64LE(2n, offset + 32);
        bytes.writeBigUInt64LE(15n, offset + 48); bytes.writeBigUInt64LE(16n, offset + 56);
        bytes.writeBigUInt64LE(BigInt(txid), offset + 64);
        bytes.writeBigUInt64LE(checksum(bytes.subarray(offset + 16, offset + 72)), offset + 72);
    }
    const value = Buffer.from(JSON.stringify({ ...record, Padding: 'x'.repeat(inline ? 0 : 6000) }));
    const entries = deleted ? [] : [{ key: hash, value }];
    const bucket = Buffer.alloc(16);
    bucket.writeBigUInt64LE(inline ? 0n : 4n);
    page(2, 1, [{ key: 'Torrents', child: 3 }]).copy(bytes, size * 2);
    page(3, 2, [{ key: 'Torrents', flags: 1, value: inline ? Buffer.concat([bucket, page(0, 2, entries)]) : bucket }]).copy(bytes, size * 3);
    if (!inline) {
        page(4, 1, [{ key: '0'.repeat(40), child: 5 }, { key: hash, child: 6 }]).copy(bytes, size * 4);
        page(5, 2, []).copy(bytes, size * 5);
        page(6, 2, entries).copy(bytes, size * 6);
    }
    // Stale record in an unreachable page must never be found, even after delete.
    page(10, 2, [{ key: hash, value }]).copy(bytes, size * 10);
    return bytes;
}
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'lampac-bolt-test-'));
try {
    const file = path.join(temporary, 'config.db');
    for (const inline of [false, true]) {
        fs.writeFileSync(file, database(inline));
        assert.equal(readTorrent(file, hash).InfoBytes, record.InfoBytes);
        assert.equal(readTorrent(file, '0'.repeat(40)), null);
        fs.writeFileSync(file, database(inline, true));
        assert.equal(readTorrent(file, hash), null);
    }
    const invalid = database(); invalid[72] ^= 1; invalid[size + 72] ^= 1;
    fs.writeFileSync(file, invalid);
    assert.throws(() => readTorrent(file, hash), /snapshot/);
    assert.throws(() => readTorrent(file, '../config.db'), /Invalid torrent hash/);
} finally { fs.rmSync(temporary, { recursive: true }); }
console.log('PASS: exact infohash, tracker tiers, metadata validation, filenames; read-only bbolt branches, overflow, inline buckets, checksums and deleted records');
