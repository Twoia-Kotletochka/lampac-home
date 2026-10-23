'use strict';

// Read-only bbolt v2 format (TorrServer MatriX.145, bbolt v1.4.3).
// Follow the committed bucket tree, never scan stale/deleted records. Compare
// checksummed transaction metadata after copying: a concurrent commit retries.
// No locks or writes are taken against the running TorrServer database.
const fs = require('node:fs');
const MAX_DATABASE = 64 * 1024 * 1024;

function checksum(bytes) {
    let value = 0xcbf29ce484222325n;
    for (const byte of bytes) value = BigInt.asUintN(64, (value ^ BigInt(byte)) * 0x100000001b3n);
    return value;
}

function meta(bytes) {
    const candidates = [];
    for (const size of [1024, 2048, 4096, 8192, 16384, 32768, 65536]) {
        for (const offset of [0, size]) {
            if (offset + 80 > bytes.length) continue;
            const page = bytes.subarray(offset, offset + 80);
            if (page.readUInt16LE(8) !== 4 || page.readUInt32LE(16) !== 0xed0cdaed ||
                page.readUInt32LE(20) !== 2 || page.readUInt32LE(24) !== size ||
                checksum(page.subarray(16, 72)) !== page.readBigUInt64LE(72)) continue;
            const root = Number(page.readBigUInt64LE(32));
            const pages = Number(page.readBigUInt64LE(56));
            if (!Number.isSafeInteger(pages) || pages * size > MAX_DATABASE || root < 2 || root >= pages) continue;
            candidates.push({ size, root, pages, txid: page.readBigUInt64LE(64), bytes: page });
        }
    }
    candidates.sort((a, b) => a.txid > b.txid ? -1 : a.txid < b.txid ? 1 : 0);
    if (!candidates.length) throw new Error('Invalid database metadata');
    return candidates[0];
}

function snapshot(filename) {
    const fd = fs.openSync(filename, 'r');
    try {
        for (let attempt = 0; attempt < 5; attempt++) {
            const length = fs.fstatSync(fd).size;
            if (length > MAX_DATABASE) throw new Error('Database exceeds export size limit');
            const bytes = Buffer.alloc(length);
            let offset = 0;
            while (offset < length) {
                const count = fs.readSync(fd, bytes, offset, length - offset, offset);
                if (!count) throw new Error('Incomplete database snapshot');
                offset += count;
            }
            let before, after;
            try {
                before = meta(bytes);
                const header = Buffer.alloc(before.size * 2);
                fs.readSync(fd, header, 0, header.length, 0);
                after = meta(header);
            } catch { continue; }
            if (before.txid === after.txid && before.bytes.equals(after.bytes) && before.pages * before.size <= length) {
                return { ...before, bytes };
            }
        }
        throw new Error('Database changed during snapshot');
    } finally { fs.closeSync(fd); }
}

function lookup(db, pageId, key, inline, seen = new Set()) {
    if (seen.size >= 32 || seen.has(pageId)) throw new Error('Invalid database tree');
    seen.add(pageId);
    let page = inline;
    if (!page) {
        if (pageId < 2 || pageId >= db.pages) throw new Error('Invalid database page');
        const offset = pageId * db.size;
        const end = offset + (db.bytes.readUInt32LE(offset + 12) + 1) * db.size;
        if (end > db.pages * db.size) throw new Error('Invalid database overflow');
        page = db.bytes.subarray(offset, end);
        if (page.readBigUInt64LE(0) !== BigInt(pageId)) throw new Error('Invalid database page ID');
    }
    const flags = page.readUInt16LE(8), count = page.readUInt16LE(10);
    if (![1, 2].includes(flags) || 16 + count * 16 > page.length) throw new Error('Invalid database page type');
    let branch;
    for (let index = 0; index < count; index++) {
        const element = 16 + index * 16;
        const start = element + page.readUInt32LE(element + (flags === 2 ? 4 : 0));
        const size = page.readUInt32LE(element + (flags === 2 ? 8 : 4));
        const valueSize = flags === 2 ? page.readUInt32LE(element + 12) : 0;
        if (start < 16 + count * 16 || start + size + valueSize > page.length) throw new Error('Invalid database element');
        const order = Buffer.compare(page.subarray(start, start + size), key);
        if (flags === 2 && order === 0) return { flags: page.readUInt32LE(element), value: page.subarray(start + size, start + size + valueSize) };
        if (flags === 1 && order <= 0) branch = Number(page.readBigUInt64LE(element + 8));
        if (order > 0) break;
    }
    return flags === 1 && branch !== undefined ? lookup(db, branch, key, undefined, seen) : null;
}

function readTorrent(filename, hash) {
    if (!/^[a-f0-9]{40}$/.test(hash)) throw new Error('Invalid torrent hash');
    const db = snapshot(filename);
    const bucket = lookup(db, db.root, Buffer.from('Torrents'));
    if (!bucket) return null;
    if (bucket.flags !== 1 || bucket.value.length < 16) throw new Error('Invalid torrent bucket');
    const root = Number(bucket.value.readBigUInt64LE(0));
    const record = lookup(db, root, Buffer.from(hash), root ? undefined : bucket.value.subarray(16));
    if (!record) return null;
    if (record.flags !== 0) throw new Error('Invalid torrent record');
    return JSON.parse(record.value.toString('utf8'));
}

module.exports = { readTorrent, checksum };
