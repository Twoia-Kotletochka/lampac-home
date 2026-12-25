using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Caching.Memory;
using Newtonsoft.Json.Linq;
using Shared;
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace GStreamer;

// MPEG-TS HLS with one source timeline. A segment muxer discards seek preroll
// at keyframes; -ss/-t streamcopy alone repeats frames from the previous GOP.
public class DlnaBrowserController : Controller
{
    sealed record Source(string Relative, long Length, DateTime Stamp, double[] Cuts, bool CopyVideo, bool CopyAudio, bool Hardware, bool Hdr, string FrameRate);
    static readonly MemoryCache sources = new(new MemoryCacheOptions { SizeLimit = 128 });
    static readonly MemoryCache segments = new(new MemoryCacheOptions { SizeLimit = 128L * 1024 * 1024 });
    static readonly SemaphoreSlim preparation = new(2, 2);
    static bool HardwareEnabled => Environment.GetEnvironmentVariable("LAMPAC_DLNA_HWACCEL") == "vaapi" && System.IO.File.Exists("/dev/dri/renderD128");

    static string Root => Path.GetFullPath(CoreInit.CurrentConf?["DLNA"]?["path"]?.ToString() ?? "data/dlna");

    static string Find(string relative)
    {
        if (string.IsNullOrEmpty(relative) || relative.Length > 4096 || Path.IsPathRooted(relative) ||
            relative.Contains('\\') || relative.Any(char.IsControl)) return null;
        string path = Root;
        foreach (string part in relative.Split('/'))
        {
            if (part.Length == 0 || part == "." || part == "..") return null;
            path = Path.Combine(path, part);
            if (new FileInfo(path).LinkTarget != null) return null;
        }
        string extension = Path.GetExtension(path);
        return (extension.Equals(".mkv", StringComparison.OrdinalIgnoreCase) ||
                extension.Equals(".webm", StringComparison.OrdinalIgnoreCase)) && System.IO.File.Exists(path) ? path : null;
    }

    [HttpGet("dlna/browser.m3u8")]
    public async Task<IActionResult> Browser(string path, string uid)
    {
        Response.Headers["Cache-Control"] = "no-store";
        if (Request.Query["path"].Count != 1 ||
            string.IsNullOrEmpty(uid) || !Regex.IsMatch(uid, "\\A[a-zA-Z0-9_-]{1,64}\\z")) return BadRequest();
        string file;
        try { file = Find(path); }
        catch (IOException) { return NotFound(); }
        catch (UnauthorizedAccessException) { return NotFound(); }
        if (file == null) return NotFound();
        if (!await preparation.WaitAsync(TimeSpan.FromSeconds(5), HttpContext.RequestAborted)) return StatusCode(503);
        try
        {
            var info = new FileInfo(file);
            string id = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes("ts7-clock1:" + HardwareEnabled + ":" + path + ":" + info.Length + ":" + info.LastWriteTimeUtc.Ticks))).ToLowerInvariant();
            if (!sources.TryGetValue(id, out Source source))
            {
                byte[] json = await Run("data/ffprobe", new[] { "-v", "error", "-protocol_whitelist", "file", "-show_entries",
                    "stream=index,codec_type,codec_name,pix_fmt,color_transfer,avg_frame_rate,r_frame_rate", "-of", "json", file }, 1024 * 1024, HttpContext.RequestAborted);
                var probe = JObject.Parse(Encoding.UTF8.GetString(json));
                var video = probe["streams"]?.FirstOrDefault(s => s["codec_type"]?.ToString() == "video");
                var audio = probe["streams"]?.FirstOrDefault(s => s["codec_type"]?.ToString() == "audio");
                if (video == null || audio == null) return StatusCode(422, "В файле не найдены видео и звуковая дорожка для браузерного просмотра.");
                var cues = CueTimes(file);
                // Container duration includes every subtitle/audio/attachment track.
                // Probe only the tail of the streams actually mapped by Package().
                // The video cue index locates that tail without scanning the movie.
                double duration = await MediaEnd(file, cues[cues.Length - 1], video, audio, HttpContext.RequestAborted);
                if (!double.IsFinite(duration) || duration <= 0) return StatusCode(422, "Не удалось определить длительность видео и звука.");
                string codec = video["codec_name"]?.ToString(), pixel = video["pix_fmt"]?.ToString();
                bool copyVideo = codec == "h264" && pixel == "yuv420p";
                // Transcoded segments must be completed before Safari can read
                // them. Prefer shorter cue-aligned batches for quicker seeks;
                // leave the cheap H.264 stream-copy path unchanged.
                double interval = copyVideo ? 6 : 3;
                var cuts = new List<double> { 0 };
                foreach (double cue in cues)
                    if (cue >= cuts[cuts.Count - 1] + interval && cue < duration - 0.1) cuts.Add(cue);
                cuts.Add(duration);
                if (cuts.Zip(cuts.Skip(1), (a, b) => b - a).Any(length => length > 30))
                    return StatusCode(422, "В видео слишком большой интервал между опорными кадрами для безопасной перемотки.");
                bool hardware = HardwareEnabled && (codec == "hevc" || codec == "vp9" || codec == "av1") &&
                    (pixel == "yuv420p" || pixel == "yuv420p10le");
                bool hdr = video["color_transfer"]?.ToString() is "smpte2084" or "arib-std-b67";
                string frameRate = !copyVideo && codec == "hevc" ? await TryCodecFrameRate(file, HttpContext.RequestAborted) : null;
                source = new Source(path, info.Length, info.LastWriteTimeUtc, cuts.ToArray(),
                    copyVideo, audio["codec_name"]?.ToString() == "aac", hardware, hdr, frameRate);
                sources.Set(id, source, new MemoryCacheEntryOptions().SetSize(1).SetSlidingExpiration(TimeSpan.FromHours(4)));
            }
            int target = (int)Math.Ceiling(source.Cuts.Zip(source.Cuts.Skip(1), (a, b) => b - a).Max());
            Response.Headers["X-Lampac-Video-Mode"] = source.CopyVideo ? "copy" : source.Hardware ? "vaapi" : "software";
            var playlist = new StringBuilder("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:")
                .Append(target).Append("\n#EXT-X-MEDIA-SEQUENCE:0\n");
            for (int index = 0; index < source.Cuts.Length - 1; index++)
                playlist.Append("#EXTINF:")
                    .Append((source.Cuts[index + 1] - source.Cuts[index]).ToString("F6", CultureInfo.InvariantCulture))
                    .Append(",\n/dlna/browser-segment/").Append(id).Append('/').Append(index).Append(".ts\n");
            return Content(playlist.Append("#EXT-X-ENDLIST\n").ToString(), "application/vnd.apple.mpegurl; charset=utf-8");
        }
        catch (OperationCanceledException) when (HttpContext.RequestAborted.IsCancellationRequested) { return new EmptyResult(); }
        catch (OperationCanceledException) { return StatusCode(503, "Подготовка видео заняла слишком много времени. Повторите запуск."); }
        catch (IOException error)
        {
            Console.Error.WriteLine("DLNA browser manifest: " + error.Message);
            return StatusCode(502, "Не удалось прочитать индекс или дорожки видео для браузерного просмотра.");
        }
        finally { preparation.Release(); }
    }

    [HttpGet("dlna/browser-segment/{id}/{index:int}.ts")]
    public async Task<IActionResult> Segment(string id, int index)
    {
        Response.Headers["Cache-Control"] = "private, max-age=120";
        if (id == null || !Regex.IsMatch(id, "\\A[a-f0-9]{64}\\z") || !sources.TryGetValue(id, out Source source) ||
            index < 0 || index >= source.Cuts.Length - 1) return NotFound();
        try
        {
            string file = Find(source.Relative);
            if (file == null) return NotFound();
            var info = new FileInfo(file);
            if (info.Length != source.Length || info.LastWriteTimeUtc != source.Stamp) return NotFound();
            Response.Headers["X-Lampac-Video-Mode"] = source.CopyVideo ? "copy" : source.Hardware ? "vaapi" : "software";
            string key = id + ":" + index;
            if (!segments.TryGetValue(key, out byte[] data))
            {
                await preparation.WaitAsync(HttpContext.RequestAborted);
                try
                {
                    if (!segments.TryGetValue(key, out data))
                    {
                        data = await Package(source, file, index, HttpContext.RequestAborted);
                        if (data.Length < 188 || data[0] != 0x47) throw new IOException("Invalid TS segment");
                        segments.Set(key, data, new MemoryCacheEntryOptions().SetSize(data.Length).SetSlidingExpiration(TimeSpan.FromMinutes(2)));
                    }
                }
                finally { preparation.Release(); }
            }
            return File(data, "video/mp2t", enableRangeProcessing: true);
        }
        catch (OperationCanceledException) { return StatusCode(503); }
        catch (IOException error) { Console.Error.WriteLine("DLNA browser segment " + index + ": " + error.Message); return StatusCode(502); }
        catch (UnauthorizedAccessException) { return NotFound(); }
    }

    static string Time(double value) => value.ToString("F6", CultureInfo.InvariantCulture);

    static double Number(JToken value)
        => double.TryParse(value?.ToString(), NumberStyles.Float, CultureInfo.InvariantCulture, out double number) && double.IsFinite(number) ? number : double.NaN;

    static async Task<string> TryCodecFrameRate(string file, CancellationToken cancel)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        deadline.CancelAfter(TimeSpan.FromSeconds(5));
        try { return await CodecFrameRate(file, deadline.Token); }
        catch (OperationCanceledException) when (!cancel.IsCancellationRequested) { return null; }
        catch (IOException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
        catch (Newtonsoft.Json.JsonException) { return null; }
    }

    static async Task<string> CodecFrameRate(string file, CancellationToken cancel)
    {
        // Matroska DefaultDuration may round 23.976 fps to 42 ms (23.809 fps).
        // Read the existing codec timing, then corroborate it with source PTS.
        byte[] raw = await Run("data/ffmpeg", new[] { "-v", "error", "-nostdin", "-protocol_whitelist", "file", "-i", file,
            "-map", "0:v:0", "-c:v", "copy", "-frames:v", "1", "-an", "-sn", "-dn", "-f", "hevc", "pipe:1" }, 8 * 1024 * 1024, cancel);
        string directory = Directory.CreateTempSubdirectory("lampac-codec-rate-").FullName;
        try
        {
            string frame = Path.Combine(directory, "frame.hevc");
            await System.IO.File.WriteAllBytesAsync(frame, raw, cancel);
            byte[] json = await Run("data/ffprobe", new[] { "-v", "error", "-protocol_whitelist", "file", "-f", "hevc",
                "-show_entries", "stream=r_frame_rate", "-of", "json", frame }, 65536, cancel);
            string rate = JObject.Parse(Encoding.UTF8.GetString(json))["streams"]?.FirstOrDefault()?["r_frame_rate"]?.ToString();
            if (!Regex.IsMatch(rate ?? "", @"\A[1-9][0-9]{0,8}/[1-9][0-9]{0,8}\z")) return null;
            string[] ratio = rate.Split('/');
            double period = double.Parse(ratio[1], CultureInfo.InvariantCulture) / double.Parse(ratio[0], CultureInfo.InvariantCulture);
            // A raw parser can default to 25 fps without SPS timing. Do not
            // replace real VFR timing or trust that default without evidence.
            byte[] ptsJson = await Run("data/ffprobe", new[] { "-v", "error", "-protocol_whitelist", "file",
                "-read_intervals", "%2", "-select_streams", "v:0", "-show_packets", "-show_entries", "packet=pts_time",
                "-of", "json", file }, 1024 * 1024, cancel);
            var values = JObject.Parse(Encoding.UTF8.GetString(ptsJson))["packets"]?
                .Select(packet => Number(packet["pts_time"])).Where(double.IsFinite).Distinct().OrderBy(value => value).ToArray();
            if (values == null || values.Length < 24) return null;
            // Reordered B frames near the end of the demux window can be
            // incomplete; use its first second, not its last packets.
            var points = values.Where(value => value < values[0] + 1).Take(48).ToArray();
            if (points.Length < 24) return null;
            double observed = (points[points.Length - 1] - points[0]) / (points.Length - 1);
            double tolerance = period * 0.002 + 0.001 / (points.Length - 1);
            if (Math.Abs(observed - period) > tolerance ||
                points.Zip(points.Skip(1), (a, b) => b - a).Any(step => Math.Abs(step - period) > 0.001 + period * 0.002))
                return null;
            return rate;
        }
        finally { Directory.Delete(directory, recursive: true); }
    }

    static async Task<double> MediaEnd(string file, double lastCue, JToken video, JToken audio, CancellationToken cancel)
    {
        if (!double.IsFinite(lastCue) || lastCue < 0) throw new IOException("Invalid final video cue");
        double frameDuration = 0.04;
        foreach (string rate in new[] { video["avg_frame_rate"]?.ToString(), video["r_frame_rate"]?.ToString() })
        {
            var parts = (rate ?? "").Split('/');
            if (parts.Length == 2 && double.TryParse(parts[0], NumberStyles.Float, CultureInfo.InvariantCulture, out double numerator) &&
                double.TryParse(parts[1], NumberStyles.Float, CultureInfo.InvariantCulture, out double denominator) &&
                numerator > 0 && denominator > 0 && double.IsFinite(numerator) && double.IsFinite(denominator))
            { frameDuration = denominator / numerator; break; }
        }
        // Keep video enabled during seeking: selecting audio alone can make
        // Matroska scan from the beginning when it has video-only Cues. Bound
        // the tail to the segment safety limit, then filter stream IDs here.
        byte[] json = await Run("data/ffprobe", new[] { "-v", "error", "-protocol_whitelist", "file",
            "-read_intervals", Time(Math.Max(0, lastCue - 1)) + "%" + Time(lastCue + 31), "-show_packets",
            "-show_entries", "packet=stream_index,pts_time,dts_time,duration_time", "-of", "json", file }, 4 * 1024 * 1024, cancel);
        int videoIndex = video["index"].Value<int>(), audioIndex = audio["index"].Value<int>();
        double videoEnd = 0, audioEnd = 0, videoLength = frameDuration, audioLength = 0.001;
        var packets = JObject.Parse(Encoding.UTF8.GetString(json))["packets"];
        if (packets != null) foreach (var packet in packets)
        {
            int? index = packet["stream_index"]?.Value<int>();
            if (index != videoIndex && index != audioIndex) continue;
            double pts = Number(packet["pts_time"]);
            if (!double.IsFinite(pts)) pts = Number(packet["dts_time"]);
            if (!double.IsFinite(pts)) continue;
            double length = Number(packet["duration_time"]);
            // Some demuxers omit the final packet duration. Use the preceding
            // packet from the same track rather than shortening its last frame.
            if (!double.IsFinite(length) || length <= 0) length = index == videoIndex ? videoLength : audioLength;
            else if (index == videoIndex) videoLength = length;
            else audioLength = length;
            if (!double.IsFinite(pts + length)) continue;
            if (index == videoIndex) videoEnd = Math.Max(videoEnd, pts + length);
            else audioEnd = Math.Max(audioEnd, pts + length);
        }
        if (videoEnd <= 0) throw new IOException("Missing final video packets");
        return Math.Max(videoEnd, audioEnd);
    }

    static async Task<byte[]> Package(Source source, string file, int index, CancellationToken cancel)
    {
        double from = source.Cuts[index], until = source.Cuts[index + 1];
        var input = new[] { "-hide_banner", "-loglevel", "error", "-nostdin", "-threads", "2", "-protocol_whitelist", "file",
            "-copyts", "-ss", Time(from), "-noaccurate_seek", "-i", file };
        var probeArgs = new List<string>(input);
        probeArgs.AddRange(new[] { "-map", "0:v:0", "-frames:v", "1" });
        if (source.CopyVideo) probeArgs.AddRange(new[] { "-c:v", "copy" });
        else probeArgs.AddRange(new[] { "-fps_mode", "passthrough", "-enc_time_base:v", "demux" });
        probeArgs.AddRange(new[] { "-f", "framecrc", "pipe:1" });
        string crc = Encoding.UTF8.GetString(await Run("data/ffmpeg", probeArgs, 65536, cancel));
        var timebase = Regex.Match(crc, @"#tb 0: (\d+)/(\d+)");
        var packet = crc.Split('\n').FirstOrDefault(line => line.Length > 0 && line[0] != '#')?.Split(',');
        if (!timebase.Success || packet == null || packet.Length < 3) throw new IOException("Missing seek timestamp");
        double first = double.Parse(packet[2], CultureInfo.InvariantCulture) *
            double.Parse(timebase.Groups[1].Value, CultureInfo.InvariantCulture) / double.Parse(timebase.Groups[2].Value, CultureInfo.InvariantCulture);
        if (!double.IsFinite(first) || first > from + 0.05 || from - first > 30) throw new IOException("Unsafe seek preroll");
        bool preroll = first < from - 0.001;
        string cuts = (preroll ? Time(from - first) + "," : "") + Time(until - first);
        string directory = Directory.CreateTempSubdirectory("lampac-dlna-").FullName;
        try
        {
            var args = new List<string>(input);
            if (source.Hardware) args.InsertRange(0, new[] { "-init_hw_device", "vaapi=va:/dev/dri/renderD128",
                "-hwaccel", "vaapi", "-hwaccel_device", "va", "-hwaccel_output_format", "vaapi" });
            args.AddRange(new[] { "-map", "0:v:0", "-map", "0:a:0", "-sn", "-dn", "-c:v", source.CopyVideo ? "copy" : source.Hardware ? "h264_vaapi" : "libx264" });
            if (source.Hardware)
            {
                // Decode, HDR-to-SDR tone mapping and encoding stay on Intel GPU.
                // Preserve source resolution; direct/VLC and H.264 copy paths are unchanged.
                args.AddRange(new[] { "-vf", source.Hdr ? "tonemap_vaapi=format=nv12:matrix=bt709:primaries=bt709:transfer=bt709" : "scale_vaapi=format=nv12",
                    "-qp", "21", "-quality", "4", "-async_depth", "4" });
            }
            else if (!source.CopyVideo) args.AddRange(new[] { "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p", "-threads", "2" });
            if (!source.CopyVideo)
            {
                args.AddRange(new[] { "-bf", "0", "-fps_mode", "passthrough", "-enc_time_base:v", "demux",
                    "-force_key_frames", Time(from) + "," + Time(until) });
                if (source.FrameRate != null)
                {
                    string[] rate = source.FrameRate.Split('/');
                    string tickRate = (2 * long.Parse(rate[0], CultureInfo.InvariantCulture)).ToString(CultureInfo.InvariantCulture) + "/" + rate[1];
                    args.AddRange(new[] { "-bsf:v", "h264_metadata=tick_rate=" + tickRate });
                }
            }
            args.AddRange(new[] { "-c:a", source.CopyAudio ? "copy" : "aac" });
            // Lock AAC encoder frames to one global 1024-sample grid. The
            // reencoded-video path must also discard encoder-delay audio outside
            // this clip, otherwise adjacent encodings repeat AAC packets.
            if (!source.CopyAudio) args.AddRange(new[] { "-ac", "2", "-b:a", "192k", "-ar", "48000", "-af",
                "aresample=async=1:first_pts=" + ((long)Math.Floor(first * 48000 / 1024) * 1024).ToString(CultureInfo.InvariantCulture) });
            if (!source.CopyVideo) args.AddRange(new[] { "-bsf:a", "noise=amount=0:drop='" +
                (index == 0 ? "" : "lt(pts*tb," + Time(from - 0.000001) + ")+") +
                "gte(pts*tb," + Time(until - 0.000001) + ")'" });
            // Both the outer segment muxer AND each child TS muxer must preserve
            // PTS/DTS. A constant offset avoids negative initial DTS without a
            // different make_zero shift for every segment (and resulting gaps).
            args.AddRange(new[] { "-to", Time(until + 0.5), "-avoid_negative_ts", "disabled", "-output_ts_offset", "1.4",
                "-f", "segment", "-segment_format", "mpegts", "-segment_format_options", "mpegts_copyts=1:avoid_negative_ts=disabled",
                "-segment_times", cuts, "-segment_time_delta", "0.0005", "-reset_timestamps", "0", Path.Combine(directory, "%d.ts") });
            await Run("data/ffmpeg", args, 65536, cancel);
            string segment = Path.Combine(directory, preroll ? "1.ts" : "0.ts");
            var info = new FileInfo(segment);
            if (!info.Exists || info.Length > 64 * 1024 * 1024) throw new IOException("Invalid segment size");
            return await System.IO.File.ReadAllBytesAsync(segment, cancel);
        }
        finally { Directory.Delete(directory, recursive: true); }
    }

    static async Task<byte[]> Run(string executable, IEnumerable<string> arguments, int limit, CancellationToken cancel)
    {
        var start = new ProcessStartInfo("/usr/bin/nice") { UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true };
        start.ArgumentList.Add("-n"); start.ArgumentList.Add("10"); start.ArgumentList.Add(Path.GetFullPath(executable));
        foreach (string argument in arguments) start.ArgumentList.Add(argument);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        deadline.CancelAfter(TimeSpan.FromSeconds(35));
        using var process = Process.Start(start);
        var diagnostic = new StringBuilder();
        async Task Drain()
        {
            var chars = new char[2048]; int count;
            while ((count = await process.StandardError.ReadAsync(chars, deadline.Token)) > 0)
            {
                diagnostic.Append(chars, 0, count);
                if (diagnostic.Length > 4096) diagnostic.Remove(0, diagnostic.Length - 4096);
            }
        }
        var errors = Drain();
        try
        {
            using var output = new MemoryStream(); var buffer = new byte[65536]; int count;
            while ((count = await process.StandardOutput.BaseStream.ReadAsync(buffer, deadline.Token)) > 0)
            {
                if (output.Length + count > limit) throw new IOException("Media output exceeds limit");
                output.Write(buffer, 0, count);
            }
            await process.WaitForExitAsync(deadline.Token); await errors;
            if (process.ExitCode != 0) throw new IOException("Media packaging failed: " + diagnostic.ToString().Trim());
            return output.ToArray();
        }
        finally
        {
            if (!process.HasExited) { process.Kill(entireProcessTree: true); await process.WaitForExitAsync(); }
            try { await errors; } catch (OperationCanceledException) { }
        }
    }

    // Seek directly to the small Matroska Cues table. Do not scan movie data.
    record Element(ulong Id, long Start, long Size) { public long End => checked(Start + Size); }
    static double[] CueTimes(string file)
    {
        using var stream = System.IO.File.OpenRead(file);
        int Byte() { int value = stream.ReadByte(); return value < 0 ? throw new IOException("Truncated EBML") : value; }
        ulong Vint(bool id)
        {
            int first = Byte(), mask = 128, count = 1;
            while (count <= 8 && (first & mask) == 0) { count++; mask >>= 1; }
            if (count > 8 || (id && count > 4)) throw new IOException("Invalid EBML integer");
            ulong value = (ulong)(id ? first : first & (mask - 1));
            for (int n = 1; n < count; n++) value = (value << 8) | (uint)Byte();
            return value;
        }
        Element At(long position, long bound)
        {
            if (position < 0 || position >= bound) throw new IOException("Invalid EBML offset");
            stream.Position = position; ulong id = Vint(true), size = Vint(false);
            if (size > (ulong)(bound - stream.Position))
            { if (id != 0x18538067) throw new IOException("Invalid EBML size"); size = (ulong)(bound - stream.Position); }
            return new Element(id, stream.Position, checked((long)size));
        }
        ulong UInt(Element element)
        {
            if (element.Size > 8) throw new IOException("Invalid EBML uint");
            stream.Position = element.Start; ulong value = 0;
            for (long n = 0; n < element.Size; n++) value = (value << 8) | (uint)Byte();
            return value;
        }
        var header = At(0, stream.Length); var segment = At(header.End, stream.Length);
        if (segment.Id != 0x18538067) throw new IOException("Not Matroska");
        long cuesAt = -1, infoAt = -1, tracksAt = -1;
        for (long p = segment.Start, count = 0; p < segment.End && count++ < 64;)
        {
            var item = At(p, segment.End);
            if (item.Id == 0x114d9b74)
                for (long q = item.Start; q < item.End;)
                {
                    var seek = At(q, item.End); ulong id = 0, offset = 0;
                    if (seek.Id == 0x4dbb)
                        for (long r = seek.Start; r < seek.End;)
                        {
                            var field = At(r, seek.End);
                            if (field.Id == 0x53ab) id = UInt(field);
                            if (field.Id == 0x53ac) offset = UInt(field);
                            r = field.End;
                        }
                    if (offset <= (ulong)(segment.End - segment.Start))
                    {
                        if (id == 0x1c53bb6b) cuesAt = checked(segment.Start + (long)offset);
                        if (id == 0x1549a966) infoAt = checked(segment.Start + (long)offset);
                        if (id == 0x1654ae6b) tracksAt = checked(segment.Start + (long)offset);
                    }
                    q = seek.End;
                }
            if (item.Id == 0x1549a966) infoAt = p;
            if (item.Id == 0x1654ae6b) tracksAt = p;
            if ((cuesAt >= 0 && infoAt >= 0) || item.Id == 0x1f43b675) break;
            p = item.End;
        }
        if (cuesAt < 0) throw new IOException("Missing Matroska cue index");
        if (tracksAt < 0) throw new IOException("Missing Matroska tracks");
        ulong videoTrack = 0;
        var tracks = At(tracksAt, segment.End);
        for (long p = tracks.Start; p < tracks.End && videoTrack == 0;)
        {
            var entry = At(p, tracks.End); ulong number = 0, type = 0;
            if (entry.Id == 0xae)
                for (long q = entry.Start; q < entry.End;)
                {
                    var field = At(q, entry.End);
                    if (field.Id == 0xd7) number = UInt(field);
                    if (field.Id == 0x83) type = UInt(field);
                    q = field.End;
                }
            if (type == 1) videoTrack = number;
            p = entry.End;
        }
        if (videoTrack == 0) throw new IOException("Missing video track");
        double scale = 0.001;
        if (infoAt >= 0)
        {
            var info = At(infoAt, segment.End);
            for (long p = info.Start; p < info.End;)
            {
                var item = At(p, info.End);
                if (item.Id == 0x2ad7b1) scale = UInt(item) / 1_000_000_000d;
                p = item.End;
            }
        }
        var cues = At(cuesAt, segment.End);
        if (cues.Id != 0x1c53bb6b || cues.Size > 16 * 1024 * 1024) throw new IOException("Invalid cue index");
        var times = new SortedSet<double>();
        for (long p = cues.Start; p < cues.End;)
        {
            var point = At(p, cues.End);
            if (point.Id == 0xbb)
            {
                double? time = null; bool video = false;
                for (long q = point.Start; q < point.End;)
                {
                    var item = At(q, point.End);
                    if (item.Id == 0xb3) time = UInt(item) * scale;
                    if (item.Id == 0xb7)
                        for (long r = item.Start; r < item.End;)
                        {
                            var field = At(r, item.End);
                            if (field.Id == 0xf7 && UInt(field) == videoTrack) video = true;
                            r = field.End;
                        }
                    q = item.End;
                }
                // Subtitle/audio Cues are not video keyframes. Including them
                // creates false cuts, incorrect EXTINF and seek/buffer stalls.
                if (video && time.HasValue) times.Add(time.Value);
            }
            p = point.End;
        }
        if (times.Count < 2) throw new IOException("Empty cue index");
        return times.ToArray();
    }
}
