using Microsoft.AspNetCore.Http;
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Security;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace TorrentActions;

// Fixed public Apple screensaver assets only; never an arbitrary-URL proxy.
// The Apple ecosystem CA is trusted by this client alone, not the host/other traffic.
internal static class AerialProxy
{
    const string RootHash = "B0B1730ECBC7FF4505142C49F1295E6EDA6BCAED7E2C68C5BE91B5A11001F024";
    const string Certificate = "/lampac/module/TorrentActions/apple-root-ca.pem";
    const string Catalog = "/lampac/wwwroot/screensaver/aerial-catalog.json";
    static readonly SemaphoreSlim slots = new SemaphoreSlim(8, 8);
    static readonly Lazy<Dictionary<string, Dictionary<string, Uri>>> catalog = new(LoadCatalog);
    static readonly Lazy<HttpClient> media = new(CreateClient);

    static bool Allowed(Uri uri) => uri.IsAbsoluteUri && uri.Scheme == "https" &&
        uri.Host == "sylvan.apple.com" && uri.Port == 443 && uri.UserInfo == "" && uri.Query == "" && uri.Fragment == "" &&
        (uri.AbsolutePath.StartsWith("/Videos/", StringComparison.Ordinal) ||
         uri.AbsolutePath.StartsWith("/Aerials/2x/Videos/", StringComparison.Ordinal) ||
         uri.AbsolutePath.StartsWith("/itunes-assets/", StringComparison.Ordinal)) &&
        uri.AbsolutePath.EndsWith(".mov", StringComparison.OrdinalIgnoreCase);

    static Dictionary<string, Dictionary<string, Uri>> LoadCatalog()
    {
        var info = new FileInfo(Catalog);
        if (!info.Exists || info.Length > 1024 * 1024) throw new IOException("Missing or invalid Aerial catalog");
        using var json = JsonDocument.Parse(File.ReadAllBytes(Catalog), new JsonDocumentOptions { MaxDepth = 12 });
        if (json.RootElement.ValueKind != JsonValueKind.Array || json.RootElement.GetArrayLength() > 256)
            throw new IOException("Invalid Aerial catalog");
        var result = new Dictionary<string, Dictionary<string, Uri>>(StringComparer.OrdinalIgnoreCase);
        foreach (var clip in json.RootElement.EnumerateArray())
        {
            string id = clip.GetProperty("id").GetString();
            if (!Guid.TryParseExact(id, "D", out _)) throw new IOException("Invalid Aerial id");
            var variants = new Dictionary<string, Uri>();
            var source = clip.GetProperty("src");
            foreach (var format in new[] { ("1080", "H2641080p"), ("4k", "H2654k") })
                if (source.TryGetProperty(format.Item2, out var value))
                {
                    if (!Uri.TryCreate(value.GetString(), UriKind.Absolute, out var uri) || !Allowed(uri))
                        throw new IOException("Invalid Aerial source");
                    variants.Add(format.Item1, uri);
                }
            if (!variants.ContainsKey("1080") || !result.TryAdd(id, variants)) throw new IOException("Invalid Aerial variants");
        }
        return result;
    }

    static HttpClient CreateClient()
    {
        var root = X509CertificateLoader.LoadCertificateFromFile(Certificate);
        if (root.GetCertHashString(HashAlgorithmName.SHA256) != RootHash)
            throw new IOException("Unexpected Apple Root CA");
        var policy = new X509ChainPolicy
        {
            TrustMode = X509ChainTrustMode.CustomRootTrust,
            RevocationMode = X509RevocationMode.Online,
            RevocationFlag = X509RevocationFlag.ExcludeRoot,
            UrlRetrievalTimeout = TimeSpan.FromSeconds(5)
        };
        policy.CustomTrustStore.Add(root);
        policy.ApplicationPolicy.Add(new Oid("1.3.6.1.5.5.7.3.1")); // TLS server authentication.
        return new HttpClient(new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            UseProxy = false,
            ConnectTimeout = TimeSpan.FromSeconds(8),
            MaxConnectionsPerServer = 8,
            PooledConnectionLifetime = TimeSpan.FromMinutes(15),
            SslOptions = new SslClientAuthenticationOptions { CertificateChainPolicy = policy }
            // No certificate callback: .NET still validates name, dates, chain and EKU.
        }) { Timeout = Timeout.InfiniteTimeSpan };
    }

    internal static async Task Handle(HttpContext context)
    {
        var request = context.Request;
        var response = context.Response;
        response.Headers["X-Content-Type-Options"] = "nosniff";
        response.Headers["Access-Control-Allow-Origin"] = "*";
        if (HttpMethods.IsOptions(request.Method))
        {
            response.StatusCode = 204;
            response.Headers["Access-Control-Allow-Methods"] = "GET, HEAD, OPTIONS";
            response.Headers["Access-Control-Allow-Headers"] = "Range, If-Range";
            return;
        }
        if (!HttpMethods.IsGet(request.Method) && !HttpMethods.IsHead(request.Method))
        { response.StatusCode = 405; response.Headers["Allow"] = "GET, HEAD, OPTIONS"; return; }
        var match = Regex.Match(request.Path.Value ?? "", @"\A/screensaver/aerial/([A-Fa-f0-9-]{36})/(1080|4k)\.mov\z");
        if (!match.Success || request.QueryString.HasValue) { response.StatusCode = 400; return; }
        Uri target;
        try
        {
            if (!catalog.Value.TryGetValue(match.Groups[1].Value, out var variants) ||
                !variants.TryGetValue(match.Groups[2].Value, out target)) { response.StatusCode = 404; return; }
        }
        catch { response.StatusCode = 503; return; }
        RangeHeaderValue range = null;
        if (request.Headers.TryGetValue("Range", out var ranges) &&
            (ranges.Count != 1 || ranges.ToString().Length > 80 || !RangeHeaderValue.TryParse(ranges.ToString(), out range) ||
             range.Unit != "bytes" || range.Ranges.Count != 1)) { response.StatusCode = 400; return; }
        string ifRange = request.Headers["If-Range"].ToString();
        if (ifRange.Length > 128 || request.Headers["If-Range"].Count > 1 || ifRange.Length > 0 &&
            !EntityTagHeaderValue.TryParse(ifRange, out _) &&
            !DateTimeOffset.TryParseExact(ifRange, "r", CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out _))
        { response.StatusCode = 400; return; }
        if (!await slots.WaitAsync(TimeSpan.FromSeconds(3), context.RequestAborted)) { response.StatusCode = 503; return; }
        try
        {
            using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(context.RequestAborted);
            lifetime.CancelAfter(TimeSpan.FromMinutes(30));
            using var upstreamRequest = new HttpRequestMessage(HttpMethods.IsHead(request.Method) ? HttpMethod.Head : HttpMethod.Get, target);
            upstreamRequest.Headers.Range = range;
            if (ifRange.Length > 0) upstreamRequest.Headers.TryAddWithoutValidation("If-Range", ifRange);
            using var headersDeadline = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token);
            headersDeadline.CancelAfter(TimeSpan.FromSeconds(15));
            using var upstream = await media.Value.SendAsync(upstreamRequest, HttpCompletionOption.ResponseHeadersRead, headersDeadline.Token);
            headersDeadline.CancelAfter(Timeout.InfiniteTimeSpan);
            if (upstream.StatusCode != HttpStatusCode.OK && upstream.StatusCode != HttpStatusCode.PartialContent &&
                upstream.StatusCode != HttpStatusCode.RequestedRangeNotSatisfiable)
            { response.StatusCode = 502; return; }
            response.StatusCode = (int)upstream.StatusCode;
            response.ContentType = "video/quicktime";
            response.Headers["Cache-Control"] = "public, max-age=86400";
            response.Headers["Accept-Ranges"] = "bytes";
            response.Headers["Access-Control-Expose-Headers"] = "Content-Length, Content-Range, Accept-Ranges";
            if (upstream.Content.Headers.ContentRange != null)
                response.Headers["Content-Range"] = upstream.Content.Headers.ContentRange.ToString();
            if (upstream.Headers.ETag != null) response.Headers["ETag"] = upstream.Headers.ETag.ToString();
            if (upstream.StatusCode == HttpStatusCode.RequestedRangeNotSatisfiable) { response.ContentLength = 0; return; }
            response.ContentLength = upstream.Content.Headers.ContentLength;
            if (!HttpMethods.IsHead(request.Method))
                await upstream.Content.CopyToAsync(response.Body, lifetime.Token);
        }
        catch (OperationCanceledException) when (context.RequestAborted.IsCancellationRequested) { }
        catch
        {
            if (response.HasStarted) context.Abort();
            else { response.ContentLength = null; response.StatusCode = 502; }
        }
        finally { slots.Release(); }
    }
}
