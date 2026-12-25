'use strict';

// Existing SDR HEVC + AC3 material only. Required: LAMPAC_DLNA_FILE (relative
// library path). Optional: LAMPAC_TEST_LAN, LAMPAC_TEST_CONTAINER and
// LAMPAC_CLOCK_POINTS=300,600. No media is generated, edited or saved locally.
//
// Audio method: decode source AC3 and served AAC to 8kHz mono PCM in memory;
// normalized FFT cross-correlation locates a 2s output template in a +/-2s
// source window. Compare its actual source time with its TS timestamp - 1.4s.
// Video method: uniquely match eight 48x36 grayscale frames against source
// frames (lossy-encode tolerant RMSE), then compare corresponding timestamps.
// This measures backend-added A/V offset, not intrinsic dubbing lip sync or
// a physical Safari device's output clock. Ambiguous static pictures fail
// explicitly: select other audit points rather than report a false offset.
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const container = process.env.LAMPAC_TEST_CONTAINER || 'lampac-avatar-clock-check';
const base = process.env.LAMPAC_TEST_LAN || 'http://127.0.0.1:19119';
const relative = process.env.LAMPAC_DLNA_FILE;
const sampleRate = 8000, frameBytes = 48 * 36;
function tool(binary, args, input) {
    const result = cp.spawnSync('docker', ['exec', ...(input ? ['-i'] : []), container, 'data/' + binary, ...args],
        { input, maxBuffer: 12 * 1024 * 1024, timeout: 35000 });
    // Never include commands/stderr here: they can contain private library paths.
    if (result.status !== 0) throw new Error(binary + ' failed during bounded read-only audit');
    return result;
}
function probe(args, input) { return JSON.parse(tool('ffprobe', ['-v', 'error', ...args, '-of', 'json'], input).stdout); }
function pcm(args, input) {
    const bytes = tool('ffmpeg', ['-v', 'error', '-threads', '2', ...args, '-ac', '1', '-ar', String(sampleRate), '-f', 'f32le', 'pipe:1'], input).stdout;
    const values = new Float32Array(bytes.length / 4);
    for (let i = 0; i < values.length; i++) values[i] = bytes.readFloatLE(i * 4);
    return values;
}
function fft(re, im, inverse) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
        let bit = n >> 1;
        for (; j & bit; bit >>= 1) j ^= bit;
        j ^= bit;
        if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
    }
    for (let size = 2; size <= n; size *= 2) {
        const angle = (inverse ? 2 : -2) * Math.PI / size, wr = Math.cos(angle), wi = Math.sin(angle);
        for (let i = 0; i < n; i += size) {
            let ur = 1, ui = 0;
            for (let j = 0; j < size / 2; j++) {
                const a = i + j, b = a + size / 2, tr = re[b] * ur - im[b] * ui, ti = re[b] * ui + im[b] * ur;
                re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
                const next = ur * wr - ui * wi; ui = ur * wi + ui * wr; ur = next;
            }
        }
    }
    if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}
function correlate(reference, template) {
    let n = 1;
    while (n < reference.length + template.length) n *= 2;
    const rr = new Float64Array(n), ri = new Float64Array(n), tr = new Float64Array(n), ti = new Float64Array(n);
    rr.set(reference); tr.set(template); fft(rr, ri, false); fft(tr, ti, false);
    for (let i = 0; i < n; i++) {
        const real = rr[i] * tr[i] + ri[i] * ti[i], imag = ri[i] * tr[i] - rr[i] * ti[i];
        rr[i] = real; ri[i] = imag;
    }
    fft(rr, ri, true);
    let energy = 0, refEnergy = 0, best = { lag: 0, score: -Infinity };
    for (const value of template) energy += value * value;
    for (let i = 0; i < template.length; i++) refEnergy += reference[i] ** 2;
    assert.ok(energy / template.length > 1e-7, 'Choose an audit point with non-silent existing audio');
    for (let lag = 0; lag <= reference.length - template.length; lag++) {
        if (lag) refEnergy += reference[lag + template.length - 1] ** 2 - reference[lag - 1] ** 2;
        const score = rr[lag] / Math.sqrt(Math.max(1e-20, refEnergy * energy));
        if (score > best.score) best = { lag, score };
    }
    return best;
}
function pictures(args, input) {
    const result = tool('ffmpeg', ['-hide_banner', '-nostats', '-nostdin', '-loglevel', 'info', '-threads', '2', ...args], input);
    const pts = [...result.stderr.toString().matchAll(/pts_time:\s*(-?[0-9.]+)/g)].map(match => Number(match[1]));
    const count = result.stdout.length / frameBytes;
    assert.ok(Number.isInteger(count) && count <= pts.length, 'Match decoded frame bytes to showinfo timestamps');
    // showinfo can observe one look-ahead frame after the output frame limit.
    return { data: result.stdout, pts: pts.slice(0, count) };
}
function matchPictures(reference, output) {
    const count = output.pts.length, matches = [];
    for (let lag = 0; lag <= reference.pts.length - count; lag++) {
        let energy = 0;
        for (let f = 0; f < count; f++) for (let p = 0; p < frameBytes; p++) {
            const diff = reference.data[(lag + f) * frameBytes + p] - output.data[f * frameBytes + p];
            energy += diff * diff;
        }
        matches.push({ lag, rmse: Math.sqrt(energy / (frameBytes * count)) });
    }
    matches.sort((a, b) => a.rmse - b.rmse);
    const best = matches[0], near = matches.filter(match => match.rmse <= best.rmse + 0.03);
    assert.ok(best.rmse < 5, 'Source/output frame sequences are visually equivalent after encoding');
    assert.equal(near.length, 1, 'Picture window is unambiguous; choose another audit point if static');
    return { rmse: best.rmse, error: output.pts[0] - 1.4 - reference.pts[best.lag] };
}
function ratePeriod(rate) {
    const match = /^([1-9]\d{0,8})\/([1-9]\d{0,8})$/.exec(rate || '');
    return match ? Number(match[2]) / Number(match[1]) : NaN;
}
function compatibleRate(rate, values) {
    const period = ratePeriod(rate), points = values.filter(v => v < values[0] + 1).slice(0, 48);
    if (!Number.isFinite(period) || points.length < 24) return false;
    const observed = (points.at(-1) - points[0]) / (points.length - 1);
    return Math.abs(observed - period) <= period * 0.002 + 0.001 / (points.length - 1) &&
        points.slice(1).every((value, i) => Math.abs(value - points[i] - period) <= 0.001 + period * 0.002);
}
function timing(bytes) {
    const result = tool('ffmpeg', ['-v', 'trace', '-i', 'pipe:0', '-map', '0:v:0', '-c:v', 'copy', '-frames:v', '1', '-an',
        '-bsf:v', 'trace_headers', '-f', 'null', '-'], bytes);
    const fields = {};
    for (const line of result.stderr.toString().split('\n')) {
        const match = /\b(num_units_in_tick|time_scale|fixed_frame_rate_flag|nal_hrd_parameters_present_flag|vcl_hrd_parameters_present_flag|payload_type)\s+.*=\s*(\d+)\s*$/.exec(line);
        if (match) (fields[match[1]] ||= new Set()).add(Number(match[2]));
    }
    return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, [...value]]));
}
async function main() {
    assert.ok(relative && !relative.startsWith('/') && !relative.split('/').includes('..'), 'Set LAMPAC_DLNA_FILE to an existing relative library path');
    const source = 'data/dlna/' + relative;
    const sourceStreams = probe(['-show_entries', 'stream=index,codec_type,codec_name,color_transfer', source]).streams;
    assert.equal(sourceStreams.find(s => s.codec_type === 'video').codec_name, 'hevc', 'This codec-clock regression uses existing HEVC material');
    assert.ok(!sourceStreams.some(s => ['smpte2084', 'arib-std-b67'].includes(s.color_transfer)), 'Pixel matching here requires SDR; HDR has separate tone-map regression');
    assert.ok(['ac3', 'eac3'].includes(sourceStreams.find(s => s.codec_type === 'audio').codec_name), 'Exercise existing AC3/EAC3 to AAC mapping');
    const raw = tool('ffmpeg', ['-v', 'error', '-protocol_whitelist', 'file', '-i', source, '-map', '0:v:0', '-c:v', 'copy',
        '-frames:v', '1', '-an', '-sn', '-dn', '-f', 'hevc', 'pipe:1']).stdout;
    const rawRate = probe(['-f', 'hevc', '-show_entries', 'stream=r_frame_rate', 'pipe:0'], raw).streams[0].r_frame_rate;
    const firstPts = [...new Set(probe(['-protocol_whitelist', 'file', '-read_intervals', '%2', '-select_streams', 'v:0',
        '-show_packets', '-show_entries', 'packet=pts_time', source]).packets.map(p => Number(p.pts_time)).filter(Number.isFinite))].sort((a, b) => a - b);
    assert.ok(compatibleRate(rawRate, firstPts), 'Raw parser rate is corroborated by source PTS, not trusted as an arbitrary default');
    const response = await fetch(base + '/dlna/browser.m3u8?' + new URLSearchParams({ path: relative, uid: 'codec-clock-regression' }));
    assert.equal(response.status, 200); assert.equal(response.headers.get('x-lampac-video-mode'), 'vaapi');
    const manifest = await response.text(), urls = manifest.split('\n').filter(line => line.startsWith('/'));
    const durations = [...manifest.matchAll(/#EXTINF:([^,]+)/g)].map(match => Number(match[1])), starts = [];
    let duration = 0;
    for (const value of durations) { starts.push(duration); duration += value; }
    const targets = process.env.LAMPAC_CLOCK_POINTS ? process.env.LAMPAC_CLOCK_POINTS.split(',').map(Number) : [duration / 4, duration / 2];
    assert.equal(targets.length, 2); assert.ok(targets.every(t => t > 3 && t < duration - 10));
    const at = t => starts.findIndex((start, i) => t >= start && t < start + durations[i]);
    const indices = targets.map(at), auditIndices = [...new Set([...indices, indices[1] + 1])];
    let previous;
    for (const index of auditIndices) {
        const part = await fetch(new URL(urls[index], base), { signal: AbortSignal.timeout(35000) });
        assert.equal(part.status, 200);
        const bytes = Buffer.from(await part.arrayBuffer());
        const streams = probe(['-show_streams', '-show_entries', 'stream=index,codec_type,codec_name', 'pipe:0'], bytes).streams;
        const packets = probe(['-show_packets', '-show_entries', 'packet=stream_index,pts_time,dts_time,duration_time', 'pipe:0'], bytes).packets;
        const video = packets.filter(p => p.stream_index === streams.find(s => s.codec_type === 'video').index);
        const audio = packets.filter(p => p.stream_index === streams.find(s => s.codec_type === 'audio').index);
        const sorted = video.map(p => Number(p.pts_time)).sort((a, b) => a - b);
        assert.ok(sorted.slice(1).every((value, i) => value - sorted[i] > ratePeriod(rawRate) / 2), 'No near-zero/colliding video timestamps');
        const sps = timing(bytes);
        assert.equal(sps.num_units_in_tick?.length, 1); assert.equal(sps.time_scale?.length, 1);
        const outputPeriod = 2 * sps.num_units_in_tick[0] / sps.time_scale[0];
        assert.ok(Math.abs(outputPeriod - ratePeriod(rawRate)) < 1e-8, 'H.264 nominal clock matches validated existing codec timing');
        const sourcePackets = probe(['-protocol_whitelist', 'file', '-read_intervals', Math.max(0, starts[index] - 1).toFixed(6) + '%' +
            (starts[index] + durations[index] + 1).toFixed(6), '-select_streams', 'v:0', '-show_packets', '-show_entries', 'packet=pts_time', source]).packets;
        const expectedFrames = sourcePackets.filter(p => Number(p.pts_time) >= starts[index] - 0.0005 &&
            Number(p.pts_time) < starts[index] + durations[index] - 0.0005).length;
        assert.equal(video.length, expectedFrames, 'Segment preserves exactly the source frame count at cue boundaries');
        let audioError = null, videoError = null, correlation = null;
        if (indices.includes(index)) {
            const decoded = pcm(['-i', 'pipe:0', '-map', '0:a:0', '-vn'], bytes), offset = Math.round(0.5 * sampleRate);
            const template = decoded.subarray(offset, Math.min(offset + 2 * sampleRate, decoded.length - 1000));
            const label = Number(audio[0].pts_time) - 1.4 + offset / sampleRate, from = Math.max(0, label - 2);
            const reference = pcm(['-ss', from.toFixed(6), '-i', source, '-t', (template.length / sampleRate + 4).toFixed(6), '-map', '0:a:0', '-vn']);
            const match = correlate(reference, template); correlation = match.score;
            assert.ok(correlation > 0.9, 'Source/output existing sound matches unambiguously after AAC encoding');
            audioError = label - from - match.lag / sampleRate;
            assert.ok(Math.abs(audioError) <= 0.002, 'No backend-added audio priming/resampler offset');
            const output = pictures(['-copyts', '-i', 'pipe:0', '-map', '0:v:0', '-an', '-vf',
                'select=between(n\\,24\\,31),scale=48:36,format=gray,showinfo', '-frames:v', '8', '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1'], bytes);
            const videoFrom = Math.max(0, output.pts[0] - 1.4 - 1);
            const original = pictures(['-copyts', '-ss', videoFrom.toFixed(6), '-i', source, '-map', '0:v:0', '-an', '-vf',
                'scale=48:36,format=gray,showinfo', '-frames:v', '64', '-fps_mode', 'passthrough', '-f', 'rawvideo', 'pipe:1']);
            videoError = matchPictures(original, output).error;
            assert.ok(Math.abs(videoError) <= 0.002, 'Encoded picture content retains its source presentation time');
            assert.ok(Math.abs(audioError - videoError) <= 0.002, 'No backend-added relative lip-sync drift');
        }
        let boundary = null;
        if (previous && previous.index + 1 === index) {
            boundary = { videoMs: 1000 * (Number(video[0].dts_time) - Number(previous.video.dts_time) - Number(previous.video.duration_time)),
                audioMs: 1000 * (Number(audio[0].pts_time) - Number(previous.audio.pts_time) - Number(previous.audio.duration_time)) };
            assert.ok(Math.abs(boundary.videoMs) < 2 && Math.abs(boundary.audioMs) < 2, 'Adjacent A/V packets have no extra gap/overlap');
        }
        console.log(JSON.stringify({ index, validatedCodecRate: rawRate, sourceFrames: expectedFrames, outputFrames: video.length,
            audioPcmCorrelation: correlation, audioErrorMs: audioError === null ? null : audioError * 1000,
            videoErrorMs: videoError === null ? null : videoError * 1000, boundary, sps }));
        previous = { index, video: video.at(-1), audio: audio.at(-1) };
    }
    console.log('PASS: validated codec clock, no timestamp collisions/frame loss, source/output picture and PCM alignment within 2ms, adjacent A/V continuity');
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
