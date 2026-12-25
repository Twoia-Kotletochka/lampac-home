'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const original = '// existing working UATV plugin\n';
const valid = '#EXTM3U\n#EXTINF:-1 group-title="General",Fixture TV\nhttps://video.example/live/index.m3u8\n';

function run(command, args, options) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, options);
        let output = '';
        child.stdout?.on('data', b => { output += b; });
        child.stderr?.on('data', b => { output += b; });
        child.on('error', reject);
        child.on('close', code => resolve({ code, output }));
    });
}

async function main() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lampac-uatv-test-'));
    const project = path.join(directory, 'project with spaces');
    const bin = path.join(directory, 'bin');
    const scratch = path.join(directory, 'scratch');
    let response = { target: '', status: 200, body: valid };
    let requests = [];
    const server = http.createServer((req, res) => {
        requests.push(req.url);
        const selected = req.url === response.target;
        if (selected && response.truncated) {
            res.writeHead(200, { 'Content-Length': '10000' });
            res.write(valid);
            setImmediate(() => res.destroy());
            return;
        }
        res.writeHead(selected ? response.status : 200, { 'Content-Type': 'text/plain' });
        res.end(selected ? response.body : valid);
    });
    try {
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const base = 'http://127.0.0.1:' + server.address().port;
        fs.mkdirSync(path.join(project, 'plugins'), { recursive: true });
        fs.mkdirSync(bin);
        fs.mkdirSync(scratch);
        for (const file of ['refresh_uatv.sh', 'gen_uatv.py']) {
            fs.copyFileSync(path.join(root, 'lampac-docker', file), path.join(project, file));
        }
        // Retain all production curl flags; rewrite only the two explicit URLs
        // to our fake HTTP server. Never contact or modify a real channel source.
        fs.writeFileSync(path.join(bin, 'curl'), '#!/usr/bin/env node\n' +
            'const {spawnSync}=require("node:child_process");\n' +
            'const urls={"https://iptv-org.github.io/iptv/countries/ua.m3u":' + JSON.stringify(base + '/source') + ',"https://iptv.org.ua/iptv/ua.m3u":' + JSON.stringify(base + '/extra') + '};\n' +
            'const args=process.argv.slice(2).map(a=>urls[a]||a);\n' +
            'process.exit(spawnSync("/usr/bin/curl",args,{stdio:"inherit"}).status ?? 1);\n', { mode: 0o755 });
        const output = path.join(project, 'plugins/uatv.js');
        const log = path.join(project, 'uatv-refresh.log');
        const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH, TMPDIR: scratch };
        const failures = [
            { name: 'HTTP 500 first source', target: '/source', status: 500, body: 'Server error' },
            { name: 'HTTP 404 extra source', target: '/extra', status: 404, body: 'Not found' },
            { name: 'HTML with HTTP 200', target: '/source', status: 200, body: '<html>upstream error</html>' },
            { name: 'empty response', target: '/extra', status: 200, body: '' },
            { name: 'M3U without channels', target: '/source', status: 200, body: '#EXTM3U\n' },
            { name: 'unfinished channel', target: '/extra', status: 200, body: '#EXTM3U\n#EXTINF:-1,Broken\n' },
            { name: 'invalid metadata', target: '/extra', status: 200, body: '#EXTM3U\n#EXTINFjunk,Broken\nhttps://video.example/live\n' },
            { name: 'invalid stream URL', target: '/source', status: 200, body: '#EXTM3U\n#EXTINF:-1,Broken\njavascript:alert(1)\n' },
            { name: 'truncated HTTP response', target: '/source', status: 200, truncated: true },
            { name: 'all channels filtered', target: '/extra', status: 200, body: '#EXTM3U\n#EXTINF:-1 group-title="РАДІО",Radio\nhttps://video.example/radio\n' }
        ];
        for (const item of failures) {
            response = item;
            requests = [];
            fs.writeFileSync(output, original);
            fs.writeFileSync(log, '');
            const before = fs.statSync(output);
            const result = await run('bash', [path.join(project, 'refresh_uatv.sh')], { env });
            assert.notEqual(result.code, 0, item.name + ': report failure');
            assert.equal(fs.readFileSync(output, 'utf8'), original, item.name + ': preserve published bytes');
            assert.equal(fs.statSync(output).ino, before.ino, item.name + ': do not replace old file');
            assert.ok(!fs.readFileSync(log, 'utf8').includes('list1 (iptv-org):'), item.name + ': no success message');
            assert.deepEqual(fs.readdirSync(scratch), [], 'Clean isolated downloads after failure');
            assert.deepEqual(fs.readdirSync(path.join(project, 'plugins')), ['uatv.js']);
            if (item.status >= 400 && item.target === '/source') assert.deepEqual(requests, ['/source'], 'Stop after failed first download');
        }

        response = { target: '', status: 200, body: valid };
        fs.writeFileSync(output, original, { mode: 0o644 });
        fs.chmodSync(output, 0o644);
        const before = fs.statSync(output);
        const oldReader = fs.openSync(output, 'r');
        try {
            const result = await run('bash', [path.join(project, 'refresh_uatv.sh')], { env });
            assert.equal(result.code, 0, result.output);
            const published = fs.readFileSync(output, 'utf8');
            const lists = JSON.parse(published.match(/var LISTS = (\[.*\]);/)[1]);
            assert.equal(lists.length, 2);
            assert.ok(lists.every(list => list.channels.length === 1));
            assert.notEqual(fs.statSync(output).ino, before.ino, 'Publish by atomic rename, not truncate/write');
            assert.equal(fs.readFileSync(oldReader, 'utf8'), original, 'Existing readers retain complete old content');
            assert.equal(fs.statSync(output).mode & 0o777, 0o644, 'Published plugin remains readable');
            assert.deepEqual(fs.readdirSync(scratch), []);
            assert.deepEqual(fs.readdirSync(path.join(project, 'plugins')), ['uatv.js']);
        } finally { fs.closeSync(oldReader); }

        const publishedBeforeMissing = fs.readFileSync(output, 'utf8');
        const inodeBeforeMissing = fs.statSync(output).ino;
        const missing = await run('python3', [path.join(project, 'gen_uatv.py'), '--source', path.join(directory, 'missing'), '--extra-source', path.join(directory, 'also-missing')], { env });
        assert.notEqual(missing.code, 0, 'Missing inputs are not a successful empty update');
        assert.equal(fs.readFileSync(output, 'utf8'), publishedBeforeMissing);
        assert.equal(fs.statSync(output).ino, inodeBeforeMissing);
        console.log('PASS UATV refresh: HTTP errors, HTML, empty/malformed/filtered playlists, partial downloads preserve old plugin; valid update is atomic; no live sources used');
    } finally {
        await new Promise(resolve => server.close(resolve));
        fs.rmSync(directory, { recursive: true, force: true });
    }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
