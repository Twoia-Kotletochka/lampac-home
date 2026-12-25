using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.WebUtilities;
using Shared.Models.Module;
using Shared.Models.Module.Interfaces;
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace TorrentActions;

// Same-origin downloads on the existing LAN address. The external Caddy routes
// still require Basic Auth; the export service itself stays loopback-only.
public class ModInit : IModuleLoaded
{
    static readonly object playbackReportLock = new object();
    static long nextPlaybackReport;
    static readonly HttpClient client = new HttpClient(new SocketsHttpHandler
    {
        AllowAutoRedirect = false,
        UseProxy = false,
        ConnectTimeout = TimeSpan.FromSeconds(5)
    }) { Timeout = System.Threading.Timeout.InfiniteTimeSpan };

    public void Loaded(InitspaceModel config)
    {
        // Register before forwarded headers and BaseMod. Use the actual socket
        // peer, not a supplied X-Forwarded-For; support HEAD and Unicode names.
        config.app.Use(async (context, next) =>
        {
            string path = context.Request.Path.Value ?? "";
            if (path == "/uatv.js" && await HomeUatv(context)) return;
            if (path.StartsWith("/screensaver/aerial/", StringComparison.Ordinal))
            {
                if (!LocalAddress(context.Connection.RemoteIpAddress)) context.Response.StatusCode = 403;
                else await AerialProxy.Handle(context);
            }
            else if (path == "/playback-report")
                await PlaybackReport(context);
            else if (path.StartsWith("/film-download/", StringComparison.Ordinal) ||
                path.StartsWith("/torrent-download/", StringComparison.Ordinal) || path == "/openin")
                await Download(context);
            else
                await next();
        });
    }

    public void Dispose() { }

    static async Task<bool> HomeUatv(HttpContext context)
    {
        // A directory mount follows atomic cron replacements; a single-file bind
        // would keep serving the inode that was mounted before os.replace().
        FileStream script;
        try
        {
            script = new FileStream("/lampac/home-plugins/uatv.js", FileMode.Open, FileAccess.Read,
                FileShare.ReadWrite | FileShare.Delete, 16384, FileOptions.Asynchronous | FileOptions.SequentialScan);
        }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }
        using (script)
        {
            var response = context.Response;
            response.Headers["Cache-Control"] = "no-store";
            response.Headers["X-Content-Type-Options"] = "nosniff";
            if (!HttpMethods.IsGet(context.Request.Method) && !HttpMethods.IsHead(context.Request.Method))
            {
                response.StatusCode = 405;
                response.Headers["Allow"] = "GET, HEAD";
                return true;
            }
            response.ContentType = "application/javascript; charset=utf-8";
            response.ContentLength = script.Length;
            if (!HttpMethods.IsHead(context.Request.Method)) await script.CopyToAsync(response.Body, context.RequestAborted);
        }
        return true;
    }

    static bool LocalAddress(IPAddress address)
    {
        if (address == null) return false;
        if (address.IsIPv4MappedToIPv6) address = address.MapToIPv4();
        if (IPAddress.IsLoopback(address)) return true;
        byte[] bytes = address.GetAddressBytes();
        if (address.AddressFamily == AddressFamily.InterNetwork)
            return bytes[0] == 10 || (bytes[0] == 172 && bytes[1] >= 16 && bytes[1] <= 31) ||
                (bytes[0] == 192 && bytes[1] == 168) || (bytes[0] == 169 && bytes[1] == 254);
        return address.IsIPv6LinkLocal || (bytes[0] & 0xfe) == 0xfc;
    }

    static bool LocalHost(string host)
        => host == "localhost" || (IPAddress.TryParse(host.Trim('[', ']'), out var address) && LocalAddress(address));

    static async Task PlaybackReport(HttpContext context)
    {
        var request = context.Request;
        var response = context.Response;
        response.Headers["Cache-Control"] = "no-store";
        response.Headers["X-Content-Type-Options"] = "nosniff";
        // This middleware runs before forwarded headers: trust only the socket peer.
        if (!LocalAddress(context.Connection.RemoteIpAddress)) { response.StatusCode = 403; return; }
        if (!HttpMethods.IsPost(request.Method))
        {
            response.StatusCode = 405;
            response.Headers["Allow"] = "POST";
            return;
        }
        if (request.QueryString.HasValue) { response.StatusCode = 400; return; }
        if (!string.Equals((request.ContentType ?? "").Split(';')[0].Trim(), "application/json", StringComparison.OrdinalIgnoreCase) ||
            request.Headers.ContainsKey("Content-Encoding")) { response.StatusCode = 415; return; }
        if (request.ContentLength > 2048) { response.StatusCode = 413; return; }

        // Read one extra byte, including for chunked requests; never buffer an unbounded body.
        var bytes = new byte[2049];
        int used = 0;
        try
        {
            while (used < bytes.Length)
            {
                int read = await request.Body.ReadAsync(bytes.AsMemory(used, bytes.Length - used), context.RequestAborted);
                if (read == 0) break;
                used += read;
            }
        }
        catch (OperationCanceledException) when (context.RequestAborted.IsCancellationRequested) { return; }
        catch (IOException) { response.StatusCode = 400; return; }
        if (used > 2048) { response.StatusCode = 413; return; }

        var report = new Dictionary<string, object>();
        int fields = 0;
        try
        {
            using var document = JsonDocument.Parse(bytes.AsMemory(0, used), new JsonDocumentOptions { MaxDepth = 6 });
            if (document.RootElement.ValueKind != JsonValueKind.Object) { response.StatusCode = 400; return; }
            foreach (var property in document.RootElement.EnumerateObject())
            {
                int flag;
                object value;
                switch (property.Name)
                {
                    case "source":
                        flag = 1;
                        if (property.Value.ValueKind != JsonValueKind.String ||
                            !Regex.IsMatch(property.Value.GetString(), "\\A[A-Za-z0-9_-]{1,48}\\z")) { response.StatusCode = 400; return; }
                        value = property.Value.GetString();
                        break;
                    case "media_host":
                        flag = 2;
                        if (property.Value.ValueKind != JsonValueKind.String) { response.StatusCode = 400; return; }
                        string host = property.Value.GetString();
                        if (host.Length > 253 || !Regex.IsMatch(host,
                            "\\A[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\\z"))
                        { response.StatusCode = 400; return; }
                        value = host.ToLowerInvariant();
                        break;
                    case "details":
                        flag = 4;
                        if (property.Value.ValueKind != JsonValueKind.String) { response.StatusCode = 400; return; }
                        string details = property.Value.GetString();
                        if (details.Length > 64 || !Regex.IsMatch(details, "\\A[A-Za-z]+(?:Error|TimeOut)\\z")) { response.StatusCode = 400; return; }
                        value = details;
                        break;
                    case "fatal":
                        flag = 8;
                        if (property.Value.ValueKind != JsonValueKind.True && property.Value.ValueKind != JsonValueKind.False)
                        { response.StatusCode = 400; return; }
                        value = property.Value.GetBoolean();
                        break;
                    case "card":
                        flag = 16;
                        string card = property.Value.ValueKind == JsonValueKind.String ? property.Value.GetString() :
                            property.Value.ValueKind == JsonValueKind.Number ? property.Value.GetRawText() : "";
                        if (!Regex.IsMatch(card, "\\A[0-9]{1,16}\\z")) { response.StatusCode = 400; return; }
                        value = card;
                        break;
                    case "episode":
                    case "season":
                        flag = property.Name == "episode" ? 32 : 64;
                        if (property.Value.ValueKind != JsonValueKind.Number || !property.Value.TryGetInt32(out int number) || number < 0 || number > 9999)
                        { response.StatusCode = 400; return; }
                        value = number;
                        break;
                    default:
                        response.StatusCode = 400;
                        return;
                }
                // Reject duplicates too; never accept arbitrary payload fields or nested data.
                if ((fields & flag) != 0) { response.StatusCode = 400; return; }
                fields |= flag;
                report.Add(property.Name, value);
            }
        }
        catch (JsonException) { response.StatusCode = 400; return; }
        if ((fields & 15) != 15) { response.StatusCode = 400; return; }
        if (!(bool)report["fatal"]) { response.StatusCode = 204; return; }

        string userAgent = request.Headers["User-Agent"].ToString();
        var browser = Regex.Match(userAgent, "\\bEdg/[0-9]{1,6}(?:\\.[0-9]{1,6}){0,3}\\b");
        if (!browser.Success) browser = Regex.Match(userAgent, "\\bChrome/[0-9]{1,6}(?:\\.[0-9]{1,6}){0,3}\\b");
        if (browser.Success) report.Add("browser", browser.Value);
        lock (playbackReportLock)
        {
            long now = Stopwatch.GetTimestamp();
            if (now < nextPlaybackReport) { response.StatusCode = 202; return; }
            nextPlaybackReport = now + Stopwatch.Frequency * 2;
            Console.Error.WriteLine("BROWSER_PLAYBACK " + JsonSerializer.Serialize(report));
        }
        response.StatusCode = 204;
    }

    static bool Hash(IQueryCollection query, out string hash)
    {
        hash = query["hash"].ToString();
        return query["hash"].Count == 1 && Regex.IsMatch(hash, "\\A[a-fA-F0-9]{40}\\z");
    }

    static string Name(string path, string fallback)
    {
        string name = path.Substring(path.LastIndexOf('/') + 1);
        name = Regex.Replace(name.Replace('\\', '_'), "[\\x00-\\x1f\\x7f]", "");
        if (name.Length > 180) name = name.Substring(0, 180);
        return string.IsNullOrWhiteSpace(name) ? fallback : name;
    }

    static async Task Download(HttpContext context)
    {
        var request = context.Request;
        var response = context.Response;
        response.Headers["Cache-Control"] = "no-store";
        response.Headers["X-Content-Type-Options"] = "nosniff";
        // Reject public peers/Host names, including DNS-rebinding requests.
        if (!LocalAddress(context.Connection.RemoteIpAddress) || !LocalHost(request.Host.Host))
        {
            response.StatusCode = 403;
            return;
        }
        if (!HttpMethods.IsGet(request.Method) && !HttpMethods.IsHead(request.Method))
        {
            response.StatusCode = 405;
            response.Headers["Allow"] = "GET, HEAD";
            return;
        }
        if (request.Path == "/openin")
        {
            await Playlist(context);
            return;
        }
        string path = request.Path.Value;
        bool film = path.StartsWith("/film-download/", StringComparison.Ordinal);
        string index = request.Query["index"].ToString();
        if (!Hash(request.Query, out string hash) ||
            (film && (request.Query["index"].Count != 1 || !Regex.IsMatch(index, "\\A[1-9][0-9]{0,8}\\z"))))
        {
            response.StatusCode = 400;
            return;
        }
        string filename = Name(path, film ? "video.mkv" : "download.torrent");
        if (!film && !filename.EndsWith(".torrent", StringComparison.OrdinalIgnoreCase)) filename += ".torrent";
        string target = film
            ? "http://127.0.0.1:9118/ts/stream/video?link=" + hash + "&index=" + index + "&play"
            : "http://127.0.0.1:9120/torrent-download/" + Uri.EscapeDataString(filename) + "?hash=" + hash;
        try
        {
            // Stream the movie without holding it in memory. Forward ranges for
            // resumable downloads, but no credentials, arbitrary URLs or headers.
            using (var upstreamRequest = new HttpRequestMessage(HttpMethod.Get, target))
            {
                if (film && request.Headers.TryGetValue("Range", out var range))
                    upstreamRequest.Headers.TryAddWithoutValidation("Range", range.ToString());
                if (film && request.Headers.TryGetValue("If-Range", out var ifRange))
                    upstreamRequest.Headers.TryAddWithoutValidation("If-Range", ifRange.ToString());
                using (var upstream = await client.SendAsync(upstreamRequest, HttpCompletionOption.ResponseHeadersRead, context.RequestAborted))
                {
                    response.StatusCode = (int)upstream.StatusCode;
                    response.ContentType = film ? "application/octet-stream" : upstream.Content.Headers.ContentType?.ToString();
                    response.ContentLength = upstream.Content.Headers.ContentLength;
                    if (upstream.IsSuccessStatusCode)
                    {
                        response.Headers["Content-Disposition"] = new ContentDispositionHeaderValue("attachment")
                        {
                            FileName = film ? "video" : "download.torrent",
                            FileNameStar = filename
                        }.ToString();
                    }
                    if (upstream.Content.Headers.ContentRange != null)
                        response.Headers["Content-Range"] = upstream.Content.Headers.ContentRange.ToString();
                    if (upstream.Headers.AcceptRanges.Count > 0)
                        response.Headers["Accept-Ranges"] = string.Join(", ", upstream.Headers.AcceptRanges);
                    if (!HttpMethods.IsHead(request.Method))
                        await upstream.Content.CopyToAsync(response.Body, context.RequestAborted);
                }
            }
        }
        catch (OperationCanceledException) when (context.RequestAborted.IsCancellationRequested) { }
        catch
        {
            // Never report upstream paths, tracker passkeys or credentials.
            if (response.HasStarted) context.Abort();
            else { response.ContentLength = null; response.StatusCode = 502; }
        }
    }

    static async Task Playlist(HttpContext context)
    {
        var request = context.Request;
        var response = context.Response;
        string link = request.Query["u"].ToString();
        if (request.Query["u"].Count != 1 || !Uri.TryCreate(link, UriKind.Absolute, out var url) ||
            !string.Equals(url.Scheme, request.Scheme, StringComparison.OrdinalIgnoreCase) ||
            !string.Equals(url.Authority, request.Host.Value, StringComparison.OrdinalIgnoreCase) ||
            url.UserInfo != "" || !url.AbsolutePath.StartsWith("/ts/stream/", StringComparison.Ordinal))
        {
            response.StatusCode = 400;
            return;
        }
        var query = QueryHelpers.ParseQuery(url.Query);
        string hash = query.TryGetValue("link", out var hashes) ? hashes.ToString() : "";
        string index = query.TryGetValue("index", out var indexes) ? indexes.ToString() : "";
        if (hashes.Count != 1 || indexes.Count != 1 || !Regex.IsMatch(hash, "\\A[a-fA-F0-9]{40}\\z") ||
            !Regex.IsMatch(index, "\\A[1-9][0-9]{0,8}\\z"))
        {
            response.StatusCode = 400;
            return;
        }
        string title = Regex.Replace(request.Query["title"].ToString(), "[\\x00-\\x1f\\x7f]+", " ");
        if (title.Length > 120) title = title.Substring(0, 120);
        string stream = request.Scheme + "://" + request.Host.Value + url.AbsolutePath + "?link=" + hash + "&index=" + index + "&play";
        byte[] bytes = Encoding.UTF8.GetBytes("#EXTM3U\n#EXTINF:-1," + title + "\n" + stream + "\n");
        response.ContentType = "application/octet-stream";
        response.Headers["Content-Disposition"] = "attachment; filename=\"lampa.m3u\"";
        response.ContentLength = bytes.Length;
        if (!HttpMethods.IsHead(request.Method)) await response.Body.WriteAsync(bytes, context.RequestAborted);
    }
}
