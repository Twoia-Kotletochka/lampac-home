'use strict';

// Own, synthetic two-file torrent. No external tracker or copyrighted content.
// Run during integration checks; Ctrl-C removes it from TorrServer.
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const torrentApi = process.env.LAMPAC_FIXTURE_API || 'http://127.0.0.1:9118';
const peerAddress = Object.values(os.networkInterfaces()).flat().find(item => item.family === 'IPv4' && !item.internal)?.address;
if (!peerAddress) throw new Error('No local IPv4 interface for the fixture seeder');

function bencode(value) {
    if (Buffer.isBuffer(value)) return Buffer.concat([Buffer.from(value.length + ':'), value]);
    if (typeof value === 'string') return bencode(Buffer.from(value));
    if (typeof value === 'number') return Buffer.from('i' + value + 'e');
    if (Array.isArray(value)) return Buffer.concat([Buffer.from('l'), ...value.map(bencode), Buffer.from('e')]);
    return Buffer.concat([Buffer.from('d'), ...Object.keys(value).sort().flatMap(key => [bencode(key), bencode(value[key])]), Buffer.from('e')]);
}

const readme = Buffer.from('Synthetic test fixture.\n');
const video = Buffer.alloc(256 * 1024);
for (let i = 0; i < video.length; i++) video[i] = i % 251;
const payload = Buffer.concat([readme, video]);
const pieceLength = 16384;
const pieceCount = Math.ceil(payload.length / pieceLength);
const pieces = [];
for (let i = 0; i < pieceCount; i++) pieces.push(crypto.createHash('sha1').update(payload.subarray(i * pieceLength, (i + 1) * pieceLength)).digest());
const info = {
    name: 'Lampac download fixture',
    files: [{ length: readme.length, path: ['readme.txt'] }, { length: video.length, path: ['Тестовый фильм.mkv'] }],
    'piece length': pieceLength, pieces: Buffer.concat(pieces), private: 1
};
const infoHash = crypto.createHash('sha1').update(bencode(info)).digest();
const metadata = bencode(info);
const hash = infoHash.toString('hex');

function message(id, data = Buffer.alloc(0)) {
    const header = Buffer.alloc(5);
    header.writeUInt32BE(data.length + 1);
    header[4] = id;
    return Buffer.concat([header, data]);
}

const sockets = new Set();
let requests = 0, blocks = 0, metadataRequests = 0;
function servePeer(socket, initiate = false) {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let buffer = Buffer.alloc(0), handshake = false, metadataExtension = 1;
    const response = Buffer.alloc(68);
    response[0] = 19;
    response.write('BitTorrent protocol', 1);
    response[25] = 0x10;
    infoHash.copy(response, 28);
    response.write('-LC0001-123456789012', 48);
    if (initiate) socket.once('connect', () => socket.write(response));
    socket.on('data', data => {
        buffer = Buffer.concat([buffer, data]);
        if (!handshake) {
            if (buffer.length < 68) return;
            if (buffer[0] !== 19 || !buffer.subarray(28, 48).equals(infoHash)) {
                return socket.destroy();
            }
            if (!initiate) socket.write(response);
            socket.write(message(20, Buffer.concat([Buffer.from([0]), bencode({ m: { ut_metadata: 1 }, metadata_size: metadata.length })])));
            const bitfield = Buffer.alloc(Math.ceil(pieceCount / 8));
            for (let i = 0; i < pieceCount; i++) bitfield[i >> 3] |= 128 >> (i % 8);
            socket.write(message(5, bitfield));
            socket.write(message(1));
            buffer = buffer.subarray(68);
            handshake = true;
        }
        while (buffer.length >= 4) {
            const length = buffer.readUInt32BE(0);
            if (length > 1024 * 1024) return socket.destroy();
            if (buffer.length < length + 4) break;
            const frame = buffer.subarray(4, length + 4);
            buffer = buffer.subarray(length + 4);
            if (frame[0] === 20 && frame[1] === 0) {
                const match = frame.subarray(2).toString().match(/11:ut_metadatai([0-9]+)e/);
                if (match) metadataExtension = Number(match[1]);
                continue;
            }
            if (frame[0] === 20 && frame[1] === 1) {
                metadataRequests++;
                const match = frame.subarray(2).toString().match(/5:piecei([0-9]+)e/);
                if (match) {
                    const piece = Number(match[1]);
                    socket.write(message(20, Buffer.concat([Buffer.from([metadataExtension]), bencode({ msg_type: 1, piece, total_size: metadata.length }), metadata.subarray(piece * 16384, (piece + 1) * 16384)])));
                }
                continue;
            }
            if (frame[0] !== 6 || frame.length !== 13) continue;
            requests++;
            const piece = frame.readUInt32BE(1), begin = frame.readUInt32BE(5), size = frame.readUInt32BE(9);
            const offset = piece * pieceLength + begin;
            if (size > pieceLength || offset + size > payload.length) return socket.destroy();
            socket.write(message(7, Buffer.concat([frame.subarray(1, 9), payload.subarray(offset, offset + size)])));
            blocks++;
        }
    });
}
const seeder = net.createServer(socket => servePeer(socket));
let outgoing = false;

const tracker = http.createServer((request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    if (path === '/fixture.torrent') {
        response.setHeader('Content-Type', 'application/x-bittorrent');
        return response.end(bencode({ announce: 'http://127.0.0.1:19224/announce', info }));
    }
    if (path === '/announce') {
        // The pinned TorrServer client first tries encrypted outgoing handshakes.
        // Seed via an incoming plaintext connection (ForceEncrypt must be false).
        const port = Number(new URL(request.url, 'http://127.0.0.1').searchParams.get('port'));
        if (!outgoing && port > 0 && port < 65536) {
            outgoing = true;
            const socket = net.createConnection({ host: new URL(torrentApi).hostname, port });
            socket.on('close', () => { outgoing = false; });
            servePeer(socket, true);
        }
        const peer = Buffer.alloc(6);
        peer.set(peerAddress.split('.').map(Number));
        peer.writeUInt16BE(19223, 4);
        return response.end(bencode({ complete: 1, incomplete: 0, interval: 10, peers: peer }));
    }
    if (path === '/expected') return response.end(video);
    if (path === '/fixture') {
        response.setHeader('Content-Type', 'application/json');
        return response.end(JSON.stringify({ hash, index: 2, filename: 'Тестовый фильм.mkv', length: video.length, sha256: crypto.createHash('sha256').update(video).digest('hex'), requests, blocks, metadataRequests }));
    }
    response.writeHead(404).end();
});

async function cleanup() {
    await fetch(torrentApi + '/ts/torrents', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'rem', hash })
    }).catch(() => {});
    for (const socket of sockets) socket.destroy();
    seeder.close(); tracker.close();
}
process.once('SIGINT', cleanup);
process.once('SIGTERM', cleanup);
seeder.listen(19223, peerAddress, () => tracker.listen(19224, process.env.LAMPAC_FIXTURE_BIND || '127.0.0.1', async () => {
    try {
        const response = await fetch(torrentApi + '/ts/torrents', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'add', link: 'http://127.0.0.1:19224/fixture.torrent', title: 'Lampac integration test', save_to_db: true })
        });
        if (!response.ok) throw new Error('TorrServer add returned ' + response.status + ': ' + await response.text());
        console.log(JSON.stringify({ ready: true, hash, index: 2, length: video.length }));
    } catch (error) { console.error(error.message); await cleanup(); process.exitCode = 1; }
}));
