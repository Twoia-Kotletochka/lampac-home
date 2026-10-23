'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { readTorrent } = require('./bolt-reader.cjs');
const database = process.env.TORRENT_DATABASE || '/torrserver/config.db';
const api = process.env.TORRENT_API || 'http://127.0.0.1:9118/ts/torrents';
const port = Number(process.env.TORRENT_EXPORT_PORT || 9120);
const pending = new Map();

function bencode(value) {
    if (typeof value === 'string') value = Buffer.from(value);
    if (Buffer.isBuffer(value)) return Buffer.concat([Buffer.from(value.length + ':'), value]);
    if (Array.isArray(value)) return Buffer.concat([Buffer.from('l'), ...value.map(bencode), Buffer.from('e')]);
    throw new Error('Unsupported metainfo field');
}

function torrentFile(record, hash) {
    if (!record || typeof record.InfoBytes !== 'string' || !record.InfoBytes) return null;
    if (record.InfoBytes.length > 24 * 1024 * 1024 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(record.InfoBytes)) {
        throw new Error('Invalid torrent metadata');
    }
    const info = Buffer.from(record.InfoBytes, 'base64');
    if (info[0] !== 100 || info.at(-1) !== 101 || crypto.createHash('sha1').update(info).digest('hex') !== hash) {
        throw new Error('Torrent metadata hash mismatch');
    }
    const trackers = (Array.isArray(record.Trackers) ? record.Trackers : []).map(tier =>
        (Array.isArray(tier) ? tier : []).filter(url => typeof url === 'string' && /^(https?|udp|wss?):\/\//i.test(url))
    ).filter(tier => tier.length);
    const fields = { 'created by': 'Lampac torrent export' };
    if (trackers.length) {
        fields.announce = trackers[0][0];
        fields['announce-list'] = trackers;
    }
    // Keep the exact original info dictionary, not decoded/re-encoded names or
    // pieces. This preserves the infohash, private flag and all files.
    return Buffer.concat([Buffer.from('d'), ...Object.keys({ ...fields, info: null }).sort().flatMap(key =>
        [bencode(key), key === 'info' ? info : bencode(fields[key])]), Buffer.from('e')]);
}

async function request(body) {
    return fetch(api, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(8000)
    });
}

async function prepare(hash) {
    const saved = torrentFile(readTorrent(database, hash), hash);
    if (saved) return saved;
    // Only export a known, already loaded torrent. Never accept arbitrary URLs
    // or start discovering an unknown hash. Saving metadata does not download
    // the movie and preserves the existing torrent's trackers and attributes.
    const response = await request({ action: 'get', hash });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error('Torrent service unavailable');
    const status = await response.json();
    if (!Array.isArray(status.file_stats) || !status.file_stats.length) return null;
    const added = await request({ action: 'add', link: hash, save_to_db: true });
    if (!added.ok) throw new Error('Cannot save torrent metadata');
    for (let attempt = 0; attempt < 20; attempt++) {
        const file = torrentFile(readTorrent(database, hash), hash);
        if (file) return file;
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    return null;
}

function filename(pathname) {
    const name = decodeURIComponent(pathname.slice('/torrent-download/'.length))
        .split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f]/g, '').slice(0, 180);
    return name && /\.torrent$/i.test(name) ? name : 'download.torrent';
}

const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') return res.end('ok');
    const hashes = url.searchParams.getAll('hash');
    if (!['GET', 'HEAD'].includes(req.method) || !url.pathname.startsWith('/torrent-download/') ||
        hashes.length !== 1 || !/^[a-f0-9]{40}$/i.test(hashes[0])) return res.writeHead(400).end('Invalid torrent hash');
    const hash = hashes[0].toLowerCase();
    if (!pending.has(hash)) {
        if (pending.size >= 4) return res.writeHead(503).end('Torrent export is busy; retry shortly');
        pending.set(hash, prepare(hash).finally(() => pending.delete(hash)));
    }
    try {
        const file = await pending.get(hash);
        if (!file) return res.writeHead(409).end('Torrent metadata unavailable; open the torrent file list and retry');
        const name = filename(url.pathname);
        const encoded = encodeURIComponent(name).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
        res.setHeader('Content-Type', 'application/x-bittorrent');
        res.setHeader('Content-Disposition', 'attachment; filename="download.torrent"; filename*=UTF-8\'\'' + encoded);
        res.setHeader('Content-Length', file.length);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.writeHead(200).end(req.method === 'HEAD' ? undefined : file);
    } catch {
        // Do not log tracker URLs/passkeys, database records or credentials.
        res.writeHead(503).end('Cannot export torrent metadata; retry shortly');
    }
});

if (require.main === module) server.listen(port, '127.0.0.1', () => console.log('Torrent export ready on loopback port ' + port));
module.exports = { torrentFile, filename, server };
