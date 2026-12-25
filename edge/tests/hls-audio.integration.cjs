'use strict';

// Synthetic media only, in an existing disposable container and our own CDP
// context. The default browser page, production mounts and user media are untouched.
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const WebSocket = require('ws');
const container = process.env.LAMPAC_TEST_CONTAINER || 'lampac-metadata-check';
const cdpBase = process.env.LAMPAC_BROWSER_CDP || 'http://127.0.0.1:19222';
const port = Number(process.env.LAMPAC_HLS_AUDIO_PORT || 19225);
const vendor = process.env.LAMPAC_HLS_VENDOR || path.join(__dirname, '../../lampac-docker/browser-playback/vendor/hls-1.7.5.min.js');
const fixture = '/tmp/lampac-hls-audio-' + crypto.randomUUID();
function run(args, input) {
    return cp.execFileSync('docker', ['exec', ...(input ? ['-i'] : []), container, ...args],
        { input, maxBuffer: 12 * 1024 * 1024, timeout: 30000 });
}

class CDP {
    constructor(socket) {
        this.socket = socket; this.sequence = 0; this.pending = new Map();
        socket.on('message', bytes => {
            const message = JSON.parse(bytes);
            if (!message.id) return;
            const entry = this.pending.get(message.id);
            if (!entry) return;
            clearTimeout(entry.timer); this.pending.delete(message.id);
            if (message.error) entry.reject(new Error(message.error.message));
            else entry.resolve(message.result);
        });
    }
    call(method, params = {}, sessionId) {
        const id = ++this.sequence;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('CDP timeout: ' + method)); }, 110000);
            this.pending.set(id, { resolve, reject, timer });
            this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
        });
    }
    async evaluate(session, expression, awaitPromise = false) {
        const result = await this.call('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, userGesture: true }, session);
        if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || 'Diagnostic page evaluation failed');
        return result.result.value;
    }
}

const meter = `class Meter extends AudioWorkletProcessor {
    constructor() { super(); this.count=0; this.squares=0; this.diffSquares=0; this.peak=0; this.previous=0; this.clipped=0; this.crossings=0; }
    process(inputs,outputs) {
        const channels=inputs[0]; if (!channels?.[0]) return true;
        for(let ch=0;ch<outputs[0].length;ch++) if(channels[ch]) outputs[0][ch].set(channels[ch]);
        for(const sample of channels[0]) {
            this.squares+=sample*sample; const diff=sample-this.previous; this.diffSquares+=diff*diff;
            if(this.previous<=0&&sample>0)this.crossings++;
            this.previous=sample; this.peak=Math.max(this.peak,Math.abs(sample)); if(Math.abs(sample)>=0.999) this.clipped++;
            if(++this.count===1024) {
                const rms=Math.sqrt(this.squares/this.count);
                this.port.postMessage({rms,roughness:Math.sqrt(this.diffSquares/this.count)/(rms+1e-12),peak:this.peak,clipped:this.clipped,crossings:this.crossings,frames:this.count});
                this.count=0; this.squares=0; this.diffSquares=0; this.peak=0; this.clipped=0; this.crossings=0;
            }
        }
        return true;
    }
} registerProcessor('meter',Meter);`;

function page(version) {
    return `<!doctype html><meta charset="utf-8"><title>Synthetic AAC gap regression</title>
<video id="media" playsinline></video><script src="/hls-${version}.js"></script><script>
window.runAudioTest=async function() {
    const video=document.getElementById('media'), samples=[], errors=[], appendTypes=[], audioCodecs=[];
    const audio=new AudioContext(), resume=audio.resume();
    await audio.audioWorklet.addModule('/meter.js'); await resume;
    if(audio.state!=='running') throw Error('AudioContext did not start');
    const source=audio.createMediaElementSource(video), meter=new AudioWorkletNode(audio,'meter'), silence=audio.createGain();
    silence.gain.value=0; source.connect(meter).connect(silence).connect(audio.destination);
    let phase='initial'; meter.port.onmessage=e=>samples.push({...e.data,time:video.currentTime,phase});
    let objectUrls=0,revokedUrls=0;
    const create=URL.createObjectURL.bind(URL), revoke=URL.revokeObjectURL.bind(URL);
    URL.createObjectURL=function(value){objectUrls++;return create(value);};
    URL.revokeObjectURL=function(value){revokedUrls++;return revoke(value);};
    function instance() {
        const hls=new Hls({enableWorker:false,maxBufferLength:30});
        hls.on(Hls.Events.ERROR,(_,data)=>errors.push({details:data.details,fatal:!!data.fatal,phase}));
        hls.on(Hls.Events.BUFFER_APPENDING,(_,data)=>appendTypes.push(data.type));
        hls.on(Hls.Events.BUFFER_CODECS,(_,data)=>{if(data.audio)audioCodecs.push(data.audio.codec);});
        return hls;
    }
    async function until(test,timeout=35000){const start=performance.now();while(!test()){if(performance.now()-start>timeout)throw Error('Playback wait timeout at '+video.currentTime);await new Promise(r=>setTimeout(r,50));}}
    function cleanup(hls){hls.destroy();video.pause();video.removeAttribute('src');video.load();}
    const hls=instance(); hls.attachMedia(video); hls.loadSource('/fixture/index.m3u8');
    await until(()=>video.readyState>=2); await video.play();
    await until(()=>video.ended,30000);
    const endedTime=video.currentTime;
    phase='seek';video.currentTime=4; await until(()=>!video.seeking);await video.play();
    await until(()=>video.currentTime>8.5);
    cleanup(hls);await until(()=>!video.getAttribute('src')&&video.buffered.length===0);
    const firstCleanup={emptySource:!video.getAttribute('src'),emptyBuffers:video.buffered.length===0,detached:hls.media===null};
    phase='replay';const replay=instance();replay.attachMedia(video);replay.loadSource('/fixture/index.m3u8');
    await until(()=>video.readyState>=2);await video.play();await until(()=>video.currentTime>1.5);
    cleanup(replay);source.disconnect();meter.disconnect();silence.disconnect();await audio.close();
    const summarize=(from,to)=>{
        const selected=samples.filter(s=>s.phase==='initial'&&s.time>=from&&s.time<to);
        const values=selected.map(s=>s.rms).sort((a,b)=>a-b),rough=selected.map(s=>s.roughness).sort((a,b)=>a-b);
        return {blocks:selected.length,rmsMedian:values[Math.floor(values.length/2)]||0,rmsMax:Math.max(0,...values),
            roughnessMedian:rough[Math.floor(rough.length/2)]||0,peak:Math.max(0,...selected.map(s=>s.peak)),clipped:selected.reduce((n,s)=>n+s.clipped,0),
            estimatedHz:selected.reduce((n,s)=>n+s.crossings,0)*audio.sampleRate/(selected.reduce((n,s)=>n+s.frames,0)||1)};
    };
    return {version:Hls.version,sampleRate:audio.sampleRate,endedTime,errors,audioAppends:appendTypes.filter(t=>t==='audio').length,
        audioCodecs:[...new Set(audioCodecs)],before:summarize(3,5),gap:summarize(6.15,6.35),after:summarize(8,10),
        firstCleanup,finalCleanup:{emptySource:!video.getAttribute('src'),emptyBuffers:video.buffered.length===0,detached:replay.media===null,
            audioContextClosed:audio.state==='closed'},objectUrls,revokedUrls};
};</script>`;
}

async function main() {
    assert.ok(container.endsWith('-check') && container !== 'lampac', 'Use a disposable check container');
    const inspect = JSON.parse(cp.execFileSync('docker', ['inspect', container], { encoding: 'utf8' }))[0];
    assert.ok(!inspect.Mounts.some(m => fixture === m.Destination || fixture.startsWith(m.Destination.replace(/\/$/, '') + '/')),
        'Refuse to create fixtures on mounted storage');
    assert.ok(fs.existsSync(vendor), 'The verified full 1.7.5 vendor must already exist');
    const scripts = {
        // Read-only copy of the exact old runtime bundle; no production exec writes.
        old: cp.execFileSync('docker', ['exec', process.env.LAMPAC_HLS_OLD_CONTAINER || 'lampac',
            'head', '-c', '3000000', '/lampac/wwwroot/lampa-main/vender/hls/hls.js'], { maxBuffer: 3 * 1024 * 1024 }),
        new: fs.readFileSync(vendor)
    };
    run(['mkdir', '-p', fixture]);
    run(['data/ffmpeg', '-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24:duration=18.5',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=18',
        '-af', 'asetpts=PTS+if(gte(T\\,6)\\,0.5/TB\\,0)', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '1',
        '-g', '48', '-keyint_min', '48', '-sc_threshold', '0', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-profile:a', 'aac_low', '-b:a', '128k', '-ar', '44100', '-ac', '2',
        '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_segment_filename', fixture + '/segment-%02d.ts', fixture + '/index.m3u8']);
    const probe = JSON.parse(run(['data/ffprobe', '-v', 'error', '-select_streams', 'a:0', '-show_packets', '-show_streams',
        '-show_entries', 'stream=codec_name,profile,sample_rate,channels:packet=pts_time,duration_time', '-of', 'json', fixture + '/index.m3u8']));
    const audio = probe.streams[0], gaps = [];
    assert.equal(audio.codec_name, 'aac'); assert.equal(audio.profile, 'LC'); assert.equal(audio.sample_rate, '44100'); assert.equal(audio.channels, 2);
    for (let i = 1; i < probe.packets.length; i++) {
        const gap = Number(probe.packets[i].pts_time) - Number(probe.packets[i - 1].pts_time) - Number(probe.packets[i - 1].duration_time);
        if (gap > 0.05) gaps.push({ at: Number(probe.packets[i].pts_time), seconds: gap });
    }
    assert.equal(gaps.length, 1); assert.ok(Math.abs(gaps[0].seconds - 0.5) < 0.002, 'Fixture contains a real 0.5s AAC timestamp gap');
    run(['data/ffmpeg', '-hide_banner', '-v', 'error', '-i', fixture + '/index.m3u8', '-map', '0:a:0', '-vn', '-f', 'null', '-']);
    const files = new Map([['index.m3u8', run(['head', '-c', '100000', fixture + '/index.m3u8'])]]);
    for (const file of files.get('index.m3u8').toString().split('\n').filter(l => l && !l.startsWith('#'))) {
        assert.match(file, /^segment-\d+\.ts$/); files.set(file, run(['head', '-c', '5000000', fixture + '/' + file]));
    }
    const server = http.createServer((request, response) => {
        const url = new URL(request.url, 'http://127.0.0.1');
        let body, type;
        if (url.pathname === '/') { body = page(url.searchParams.get('version') === 'new' ? 'new' : 'old'); type = 'text/html'; }
        else if (url.pathname === '/meter.js') { body = meter; type = 'application/javascript'; }
        else if (url.pathname === '/hls-old.js' || url.pathname === '/hls-new.js') { body = scripts[url.pathname.includes('old') ? 'old' : 'new']; type = 'application/javascript'; }
        else if (url.pathname.startsWith('/fixture/') && files.has(url.pathname.slice(9))) {
            body = files.get(url.pathname.slice(9)); type = url.pathname.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t';
        }
        else { response.writeHead(404); response.end(); return; }
        response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' }); response.end(body);
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
    let cdp, socket, browserContextId;
    try {
        const version = await (await fetch(cdpBase + '/json/version')).json();
        socket = new WebSocket(version.webSocketDebuggerUrl); await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
        cdp = new CDP(socket);
        ({ browserContextId } = await cdp.call('Target.createBrowserContext', { disposeOnDetach: true }));
        const results = [];
        for (const version of ['old', 'new']) {
            const { targetId } = await cdp.call('Target.createTarget', { url: 'about:blank', browserContextId });
            try {
                const { sessionId } = await cdp.call('Target.attachToTarget', { targetId, flatten: true });
                await cdp.call('Page.enable', {}, sessionId);
                await cdp.call('Page.navigate', { url: 'http://127.0.0.1:' + port + '/?version=' + version }, sessionId);
                const deadline = Date.now() + 10000;
                while (!await cdp.evaluate(sessionId, 'typeof window.runAudioTest === "function"')) {
                    assert.ok(Date.now() < deadline, 'Harness page/script loaded'); await new Promise(resolve => setTimeout(resolve, 100));
                }
                const result = await cdp.evaluate(sessionId, 'window.runAudioTest()', true);
                assert.equal(result.version, version === 'old' ? '1.4.7' : '1.7.5');
                assert.equal(result.errors.filter(e => e.fatal).length, 0, 'No fatal media error in ' + version);
                assert.ok(result.audioAppends > 0 && result.endedTime > 18, 'Actually append audio and play through the fixture');
                assert.ok(result.before.blocks > 0 && result.after.blocks > 0 && result.gap.blocks > 0, 'Measure actual decoded PCM in all windows');
                assert.ok(result.before.rmsMedian > 0.01 && result.after.rmsMedian > 0.01, 'Nonzero decoded tone before and after the gap');
                assert.ok(Math.abs(result.before.estimatedHz - 440) < 5, 'Baseline decoded PCM contains the generated 440Hz tone');
                assert.ok(Object.values(result.firstCleanup).every(Boolean) && Object.values(result.finalCleanup).every(Boolean), 'Seek/replay and source/audio cleanup');
                if (version === 'new') {
                    assert.ok(result.gap.rmsMedian < result.before.rmsMedian * 0.1, 'New AAC-LC gap frames decode as silence');
                    assert.ok(Math.abs(result.before.estimatedHz - 440) < 5 && Math.abs(result.after.estimatedHz - 440) < 5,
                        'New decoded PCM retains the synthetic 440Hz tone before and after the gap');
                }
                results.push(result); console.log(JSON.stringify({ fixtureGap: gaps[0].seconds, ...result }));
            }
            finally { await cdp.call('Target.closeTarget', { targetId }); }
        }
        const [old, fresh] = results;
        const reproduced = old.gap.rmsMedian > old.before.rmsMedian * 0.1;
        const toneCorruption = Math.abs(old.after.estimatedHz - 440) > 15;
        console.log(JSON.stringify({ outcome: 'PASS', pcmNoiseRegressionReproduced: reproduced,
            pcmPostGapToneCorruptionReproduced: toneCorruption,
            gapRmsOld: old.gap.rmsMedian, gapRmsNew: fresh.gap.rmsMedian,
            conclusion: reproduced || toneCorruption ? 'Synthetic AAC gap behavior differs in measured decoded PCM; not a claim about the user recording or physical Edge audio output.' :
                'Synthetic playback, PCM silence, seek/replay and cleanup passed; audible regression was not reproduced in this Chromium.' }));
    }
    finally {
        if (cdp && browserContextId) await cdp.call('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
        socket?.close(); await new Promise(resolve => server.close(resolve));
    }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
