using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Caching.Memory;
using Newtonsoft.Json.Linq;
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace DLNA;

// Read-only, local metadata. Never treat dubbing/subtitle track labels as film titles.
public class MovieMetadataController : Controller
{
    public sealed record Title(string Language, string Text);
    public sealed record Metadata(string Path, string Title, string Language, Title[] Titles);
    static readonly MemoryCache cache = new(new MemoryCacheOptions { SizeLimit = 4096 });
    static readonly SemaphoreSlim probes = new(2, 2);
    static readonly string[] formats = { ".mkv", ".webm", ".mp4", ".m4v", ".mov", ".avi", ".ts", ".mts", ".m2ts", ".mpeg", ".mpg", ".ogv" };

    static string Find(string relative)
    {
        if (string.IsNullOrEmpty(relative) || relative.Length > 4096 || Path.IsPathRooted(relative) ||
            relative.Contains('\\') || relative.Any(char.IsControl)) return null;
        string path = Path.GetFullPath(ModInit.conf.path);
        foreach (string part in relative.Split('/'))
        {
            if (part.Length == 0 || part == "." || part == "..") return null;
            path = Path.Combine(path, part);
            if (new FileInfo(path).LinkTarget != null) return null;
        }
        return formats.Contains(Path.GetExtension(path), StringComparer.OrdinalIgnoreCase) && System.IO.File.Exists(path) ? path : null;
    }

    static string Language(string value)
    {
        string code = (value ?? "und").Trim().ToLowerInvariant().Replace('_', '-').Split('-')[0];
        return code switch { "ru" or "rus" => "ru", "uk" or "ukr" or "ua" => "uk", "en" or "eng" => "en", "" => "und", _ => code };
    }
    static int Rank(string language) => language switch { "ru" => 0, "uk" => 1, "en" => 2, "und" => 3, _ => 4 };

    static bool IsImageName(string value) => Regex.IsMatch(value ?? "", @"\.(?:jpe?g|png|webp|gif|bmp|tiff?|svg|avif|heic|ico)$", RegexOptions.IgnoreCase);

    static bool IsTitleVideo(JObject stream)
    {
        if (stream.Value<string>("codec_type") != "video") return false;
        // Matroska cover attachments and MP4 cover art are exposed as video streams.
        // Their TITLE belongs to the image, not the movie, even if it looks human-readable.
        var disposition = stream["disposition"];
        if (new[] { "attached_pic", "timed_thumbnails", "still_image" }.Any(flag => disposition?.Value<int?>(flag) == 1)) return false;
        var tags = stream["tags"];
        return !(tags?.Value<string>("mimetype")?.StartsWith("image/", StringComparison.OrdinalIgnoreCase) ?? false) &&
            !IsImageName(tags?.Value<string>("filename"));
    }

    public static Metadata Select(string path, JObject probe)
    {
        var titles = new List<Title>();
        void Read(JObject tags, string fallback)
        {
            if (tags == null) return;
            foreach (var tag in tags.Properties())
            {
                // FFmpeg exposes Matroska TagLanguage as TITLE-rus/TITLE-ukr,
                // including non-default translations; do not only request "title".
                var key = Regex.Match(tag.Name, @"^(?:(?:EPISODE|MOVIE)/)?TITLE(?:[-_:](?<language>[a-zA-Z][a-zA-Z0-9_-]*))?$", RegexOptions.IgnoreCase);
                if (!key.Success || tag.Value.Type != JTokenType.String) continue;
                string text = Regex.Replace(tag.Value.ToString(), @"[\s\p{Cc}]+", " ").Trim();
                if (text.Length == 0 || text.Length > 512 || text.Equals(System.IO.Path.GetFileName(path), StringComparison.OrdinalIgnoreCase) ||
                    Regex.IsMatch(text, @"^(?:video|audio|track\s*\d*|und|eng|rus|ukr|h\.?264|hevc|aac|ac-?3|\d{3,4}p)$", RegexOptions.IgnoreCase) ||
                    Regex.IsMatch(text, @"\.(?:mkv|mp4|avi|webm)$", RegexOptions.IgnoreCase) || IsImageName(text)) continue;
                string language = Language(key.Groups["language"].Success ? key.Groups["language"].Value : fallback);
                if (!titles.Any(t => t.Language == language && t.Text == text)) titles.Add(new Title(language, text));
            }
        }
        // Video's TITLE is usually episode-specific; audio titles are dubbing credits.
        foreach (var stream in probe["streams"]?.OfType<JObject>() ?? Enumerable.Empty<JObject>())
            if (IsTitleVideo(stream)) Read(stream["tags"] as JObject, stream["tags"]?["language"]?.ToString());
        Read(probe["format"]?["tags"] as JObject, probe["format"]?["tags"]?["language"]?.ToString());
        var sorted = titles.OrderBy(t => Rank(t.Language)).Take(32).ToArray();
        return new Metadata(path, sorted.FirstOrDefault()?.Text, sorted.FirstOrDefault()?.Language, sorted);
    }

    static async Task<JObject> Probe(string file, CancellationToken cancel)
    {
        var start = new ProcessStartInfo("/usr/bin/nice") { UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true };
        foreach (string arg in new[] { "-n", "15", Path.GetFullPath("data/ffprobe"), "-v", "error", "-threads", "1", "-protocol_whitelist", "file",
            "-format_whitelist", "matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,avi,mpegts,mpeg,mpegvideo,ogg",
            "-show_entries", "format_tags:stream=codec_type:stream_disposition=attached_pic,timed_thumbnails,still_image:stream_tags", "-of", "json", file }) start.ArgumentList.Add(arg);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        deadline.CancelAfter(TimeSpan.FromSeconds(8));
        using var process = Process.Start(start);
        async Task Drain() { var buffer = new char[2048]; while (await process.StandardError.ReadAsync(buffer, deadline.Token) > 0) { } }
        var errors = Drain();
        try
        {
            using var output = new MemoryStream(); var buffer = new byte[16384]; int count;
            while ((count = await process.StandardOutput.BaseStream.ReadAsync(buffer, deadline.Token)) > 0)
            {
                if (output.Length + count > 1024 * 1024) throw new IOException("Metadata exceeds limit");
                output.Write(buffer, 0, count);
            }
            await process.WaitForExitAsync(deadline.Token); await errors;
            if (process.ExitCode != 0) throw new IOException("Metadata unavailable");
            return JObject.Parse(Encoding.UTF8.GetString(output.ToArray()));
        }
        finally
        {
            if (!process.HasExited) { process.Kill(entireProcessTree: true); await process.WaitForExitAsync(); }
            try { await errors; } catch (OperationCanceledException) { }
        }
    }

    static async Task<Metadata> Read(string relative, CancellationToken cancel)
    {
        try
        {
            string file = Find(relative);
            if (file == null) return new Metadata(relative, null, null, Array.Empty<Title>());
            var info = new FileInfo(file);
            string key = file + ":" + info.Length + ":" + info.LastWriteTimeUtc.Ticks;
            if (cache.TryGetValue(key, out Metadata result)) return result;
            await probes.WaitAsync(cancel);
            try
            {
                if (cache.TryGetValue(key, out result)) return result;
                result = Select(relative, await Probe(file, cancel));
                cache.Set(key, result, new MemoryCacheEntryOptions().SetSize(1).SetSlidingExpiration(TimeSpan.FromHours(6)));
                return result;
            }
            finally { probes.Release(); }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or OperationCanceledException or Newtonsoft.Json.JsonException)
        { return new Metadata(relative, null, null, Array.Empty<Title>()); }
    }

    [HttpPost("dlna/titles")]
    [RequestSizeLimit(300000)]
    public async Task<IActionResult> Titles([FromBody] string[] paths, CancellationToken cancel)
    {
        Response.Headers["Cache-Control"] = "private, no-store";
        if (paths == null || paths.Length > 64 || paths.Any(path => path == null || path.Length > 4096)) return BadRequest();
        var result = await Task.WhenAll(paths.Distinct(StringComparer.Ordinal).Select(path => Read(path, cancel)));
        return Json(result.Select(metadata => new { path = metadata.Path, title = metadata.Title, language = metadata.Language,
            titles = metadata.Titles.Select(title => new { language = title.Language, title = title.Text }) }));
    }
}
