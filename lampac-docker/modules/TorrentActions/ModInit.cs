using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.WebUtilities;
using Shared.Models.Module;
using Shared.Models.Module.Interfaces;
using System;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace TorrentActions;

// Same-origin downloads on the existing LAN address. The external Caddy routes
// still require Basic Auth; the export service itself stays loopback-only.
public class ModInit : IModuleLoaded
{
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
            if (path.StartsWith("/film-download/", StringComparison.Ordinal) ||
                path.StartsWith("/torrent-download/", StringComparison.Ordinal) || path == "/openin")
                await Download(context);
            else
                await next();
        });
    }

    public void Dispose() { }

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
