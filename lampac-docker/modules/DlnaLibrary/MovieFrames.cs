using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Caching.Memory;
using Shared.Services.Utilities;
using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;

namespace DLNA;

public class MovieFramesController : Controller
{
    static readonly SemaphoreSlim encoder = new(1, 1);
    static readonly MemoryCache failures = new(new MemoryCacheOptions { SizeLimit = 512 });
    static readonly string[] images = { ".jpg", ".jpeg", ".png", ".webp" };
    static readonly string[] videos = { ".mkv", ".mp4", ".mov", ".m4v", ".avi", ".ts", ".mts", ".m2ts", ".webm", ".mpeg", ".mpg", ".mpe", ".mpv", ".ogv", ".qt", ".dv", ".dif", ".fli" };

    static bool Video(string path) => videos.Contains(Path.GetExtension(path), StringComparer.OrdinalIgnoreCase);
    static bool Regular(string path) => System.IO.File.Exists(path) && new FileInfo(path).LinkTarget == null;

    // Only open ordinary files below the configured library, including each parent component.
    static string FindSource(string root, string relative)
    {
        if (string.IsNullOrEmpty(relative) || relative.Length > 4096 || Path.IsPathRooted(relative) ||
            relative.Contains('\\') || relative.Any(char.IsControl)) return null;
        string path = root;
        foreach (string part in relative.Split('/'))
        {
            if (part.Length == 0 || part == "." || part == "..") return null;
            path = Path.Combine(path, part);
            if (new FileInfo(path).LinkTarget != null) return null;
        }

        bool folder = Directory.Exists(path);
        if (!folder && (!Video(path) || !Regular(path))) return null;
        string stem = folder ? Path.Combine(path, "poster") : Path.ChangeExtension(path, null);
        foreach (string prefix in folder ? new[] { stem, Path.Combine(path, "folder") } : new[] { stem + "-poster", stem })
            foreach (string ext in images)
                if (Regular(prefix + ext)) return prefix + ext;

        if (!folder) return path;
        return Directory.EnumerateFiles(path).Where(p => Video(p) && Regular(p))
            .OrderBy(p => p, StringComparer.Ordinal).FirstOrDefault();
    }

    static bool Fresh(string path, DateTime stamp) =>
        System.IO.File.Exists(path) && System.IO.File.GetLastWriteTimeUtc(path) == stamp;

    static async Task<bool> Extract(string source, string output, int? offset, CancellationToken cancel, bool embedded = false)
    {
        var start = new ProcessStartInfo("/usr/bin/nice") { UseShellExecute = false };
        void Arg(string value) => start.ArgumentList.Add(value);
        foreach (var a in new[] { "-n", "15", Path.GetFullPath("data/ffmpeg"), "-hide_banner", "-loglevel", "quiet",
            "-nostdin", "-y", "-protocol_whitelist", "file", "-format_whitelist",
            "matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,avi,mpegts,mpeg,mpegvideo,ogg,dv,flic,image2,jpeg_pipe,png_pipe,webp_pipe",
            "-threads", "1", "-filter_threads", "1" }) Arg(a);
        if (offset > 0)
        {
            Arg("-ss"); Arg(offset.Value.ToString(CultureInfo.InvariantCulture));
            Arg("-noaccurate_seek"); Arg("-skip_frame"); Arg("nokey");
        }
        if (offset.HasValue || embedded) { Arg("-t"); Arg("4"); }
        Arg("-i"); Arg(source); Arg("-map"); Arg(embedded ? "0:v:disp:attached_pic:0" : offset.HasValue ? "0:V:0" : "0:v:0");
        Arg("-an"); Arg("-sn"); Arg("-dn"); Arg("-vf");
        string scale = "scale=480:270:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1";
        Arg(offset > 0 ? scale + ",blackframe=amount=0,metadata=select:key=lavfi.blackframe.pblack:value=88:function=less" : scale);
        foreach (var a in new[] { "-frames:v", "1", "-c:v", "mjpeg", "-pix_fmt", "yuvj420p", "-threads", "1",
            "-q:v", "4", "-f", "image2", "-atomic_writing", "1", "-update", "1", output }) Arg(a);

        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        deadline.CancelAfter(TimeSpan.FromSeconds(18));
        using var process = Process.Start(start);
        try
        {
            var finished = process.WaitForExitAsync(deadline.Token);
            // The image muxer publishes a complete JPEG by rename. Some Matroska
            // demuxers continue reading after the attachment has already been emitted.
            while (embedded && !finished.IsCompleted)
            {
                if (System.IO.File.Exists(output))
                {
                    if (!process.HasExited) process.Kill(entireProcessTree: true);
                    await process.WaitForExitAsync();
                    return new FileInfo(output).Length > 100;
                }
                await Task.WhenAny(finished, Task.Delay(60, deadline.Token));
            }
            await finished;
        }
        catch (OperationCanceledException)
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
            await process.WaitForExitAsync();
            cancel.ThrowIfCancellationRequested();
            return false;
        }
        return process.ExitCode == 0 && System.IO.File.Exists(output) && new FileInfo(output).Length > 100;
    }

    [HttpGet("dlna/frame")]
    public async Task<IActionResult> Frame(string path, CancellationToken cancel)
    {
        try
        {
            string root = Path.GetFullPath(ModInit.conf.path);
            string source = FindSource(root, path);
            if (source == null) return NotFound();
            var info = new FileInfo(source);
            if (info.Length == 0) return NotFound();
            DateTime stamp = info.LastWriteTimeUtc;
            string cacheDir = Path.GetFullPath("cache/dlna-frames");
            string cache = Path.Combine(cacheDir, CrypTo.md5("art2/" + Path.GetRelativePath(root, source)) + ".jpg");
            if (!Fresh(cache, stamp))
            {
                string retryKey = cache + ":" + stamp.Ticks;
                if (failures.TryGetValue(retryKey, out _)) return NotFound();
                await encoder.WaitAsync(cancel);
                try
                {
                    if (!Fresh(cache, stamp))
                    {
                        if (failures.TryGetValue(retryKey, out _)) return NotFound();
                        Directory.CreateDirectory(cacheDir);
                        string tmp = Path.Combine(cacheDir, Guid.NewGuid().ToString("N") + ".tmp");
                        try
                        {
                            bool video = Video(source);
                            bool ok = video && await Extract(source, tmp, null, cancel, embedded: true);
                            if (!ok)
                            {
                                foreach (int? offset in video ? new int?[] { 600, 90, 12, 0 } : new int?[] { null })
                                {
                                    System.IO.File.Delete(tmp);
                                    if (await Extract(source, tmp, offset, cancel)) { ok = true; break; }
                                }
                            }
                            if (!ok)
                            {
                                failures.Set(retryKey, true, new MemoryCacheEntryOptions().SetSize(1).SetAbsoluteExpiration(TimeSpan.FromMinutes(2)));
                                return NotFound();
                            }
                            if (System.IO.File.GetLastWriteTimeUtc(source) != stamp) return StatusCode(503);
                            System.IO.File.SetLastWriteTimeUtc(tmp, stamp);
                            System.IO.File.Move(tmp, cache, true);
                        }
                        finally { System.IO.File.Delete(tmp); System.IO.File.Delete(tmp + ".tmp"); }
                    }
                }
                finally { encoder.Release(); }
            }
            Response.Headers["Cache-Control"] = "private, max-age=600";
            return PhysicalFile(cache, "image/jpeg");
        }
        catch (IOException) { return NotFound(); }
        catch (UnauthorizedAccessException) { return NotFound(); }
    }
}
