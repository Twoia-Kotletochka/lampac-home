// Compile with TorrentActions/ModInit.cs, Shared.dll, and the .NET/ASP.NET 10
// runtime references. No running server, network listener, SDK or container restart required.
using Microsoft.AspNetCore.Http;
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using TorrentActions;

class PlaybackReportHarness
{
    static readonly MethodInfo handler = typeof(ModInit).GetMethod("PlaybackReport", BindingFlags.NonPublic | BindingFlags.Static);
    static readonly FieldInfo next = typeof(ModInit).GetField("nextPlaybackReport", BindingFlags.NonPublic | BindingFlags.Static);
    static readonly StringWriter log = new StringWriter();
    static int checks;

    static void Check(bool value, string label)
    {
        checks++;
        if (!value) throw new Exception(label);
    }

    static string Payload(string key = null, object value = null)
    {
        var data = new Dictionary<string, object> {
            ["source"] = "vibix", ["card"] = "1234567890123456", ["episode"] = 3,
            ["season"] = 1, ["media_host"] = "CDN.example.test", ["details"] = "fragLoadError", ["fatal"] = true
        };
        if (key != null) data[key] = value;
        return JsonSerializer.Serialize(data);
    }

    // Models chunked transfer: no Content-Length and many small ReadAsync results.
    sealed class ChunkedBody : MemoryStream
    {
        public ChunkedBody(byte[] bytes) : base(bytes) { }
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken token = default)
            => base.ReadAsync(buffer.Slice(0, Math.Min(buffer.Length, 7)), token);
    }

    static async Task<DefaultHttpContext> Call(string body, string method = "POST", string address = "192.168.1.50",
        string contentType = "application/json", long? length = null, string query = "")
    {
        var context = new DefaultHttpContext();
        context.Connection.RemoteIpAddress = IPAddress.Parse(address);
        context.Request.Method = method;
        context.Request.Path = "/playback-report";
        context.Request.ContentType = contentType;
        context.Request.ContentLength = length;
        context.Request.QueryString = new QueryString(query);
        context.Request.Headers["X-Forwarded-For"] = "127.0.0.1";
        context.Request.Headers["User-Agent"] = "Mozilla secret-token UID=user Chrome/149.0.0.0 Safari/537.36 Edg/149.0.3714.0 https://secret.test/?token=never-log";
        context.Request.Body = new ChunkedBody(Encoding.UTF8.GetBytes(body));
        context.Response.Body = new MemoryStream();
        await (Task)handler.Invoke(null, new object[] { context });
        Check(context.Response.Body.Length == 0, "Responses must not expose data or logs");
        Check(context.Response.Headers["Cache-Control"] == "no-store", "Do not cache report responses");
        return context;
    }

    static async Task Status(string body, int expected, string label, string method = "POST", string address = "192.168.1.50",
        string contentType = "application/json", long? length = null, string query = "")
    {
        next.SetValue(null, 0L);
        var context = await Call(body, method, address, contentType, length, query);
        Check(context.Response.StatusCode == expected, label + ": got " + context.Response.StatusCode);
    }

    static async Task Main()
    {
        Console.SetError(log);
        var get = await Call(Payload(), method: "GET");
        Check(get.Response.StatusCode == 405 && get.Response.Headers["Allow"] == "POST", "Reject GET");
        await Status(Payload(), 405, "Reject HEAD", method: "HEAD");
        await Status(Payload(), 405, "Reject PUT", method: "PUT");
        foreach (string address in new[] { "8.8.8.8", "203.0.113.8", "2001:4860:4860::8888", "::ffff:8.8.8.8" })
            await Status(Payload(), 403, "Reject external socket peer despite spoofed XFF", address: address);
        foreach (string address in new[] { "127.0.0.1", "::1", "10.1.2.3", "172.17.0.2", "192.168.3.4", "::ffff:192.168.3.4", "fd12::1" })
            await Status(Payload(), 204, "Accept actual LAN socket peer", address: address);
        await Status(JsonSerializer.Serialize(new { source = "vibix", media_host = "cdn.test", details = "fragLoadError", fatal = true }),
            204, "Card, episode and season are optional");
        await Status(Payload(), 415, "Require JSON", contentType: "text/plain");
        await Status(Payload(), 204, "Accept JSON charset", contentType: "application/json; charset=UTF-8");
        await Status(Payload(), 400, "Reject query strings", query: "?uid=never-log");
        await Status(Payload(), 413, "Reject large declared body before reading", length: 2049);
        string exact = Payload().PadRight(2048);
        await Status(exact, 204, "Accept exactly 2048 bytes without Content-Length");
        await Status(exact + " ", 413, "Reject chunked 2049-byte body");
        await Status("{\"x\":[[[[[[[0]]]]]]]}", 400, "Reject excess depth");
        foreach (string invalid in new[] { "", "{", "[]", "null", "{}", Payload().Replace("\"source\":\"vibix\"", "\"source\":\"vibix\",\"source\":\"other\"") })
            await Status(invalid, 400, "Reject malformed/root/missing/duplicate fields");
        foreach (string key in new[] { "url", "uid", "account_email", "token", "headers", "error", "browser" })
            await Status(Payload(key, "secret-must-not-be-logged"), 400, "Reject unknown field " + key);
        foreach (string invalid in new[] { "", "a.b", "vibix?token=secret", "bad\nsource", new string('a', 49), "плагин" })
            await Status(Payload("source", invalid), 400, "Invalid source identifier");
        foreach (object invalid in new object[] { "", "12345678901234567", "-1", 1.5, true, new { uid = "secret" } })
            await Status(Payload("card", invalid), 400, "Reject non-digit card");
        await Status(Payload("card", 12345), 204, "Accept numeric card");
        foreach (string key in new[] { "episode", "season" })
        {
            foreach (object invalid in new object[] { -1, 10000, 1.5, "2", false })
                await Status(Payload(key, invalid), 400, "Reject invalid episode/season");
            await Status(Payload(key, 0), 204, "Accept zero episode/season");
            await Status(Payload(key, 9999), 204, "Accept maximum episode/season");
        }
        foreach (string invalid in new[] { "", "https://cdn.test/path?token=secret", "cdn.test:443", "user@cdn.test", "cdn.test?uid=secret", "cdn.test/path", "a..b", "-cdn.test", "cdn-.test", new string('a', 64) + ".test", new string('a', 254) })
            await Status(Payload("media_host", invalid), 400, "Reject non-hostname or long host");
        foreach (object invalid in new object[] { "Error", "fragLoadError?token=secret", "fragLoadError\nsecret", "networkError:secret", 2 })
            await Status(Payload("details", invalid), 400, "Reject non-enum details");
        await Status(Payload("details", "fragLoadTimeOut"), 204, "Accept HLS timeout enum");
        await Status(Payload("fatal", "true"), 400, "Require a boolean fatal flag");

        int before = log.ToString().Split("BROWSER_PLAYBACK ").Length;
        await Status(Payload("fatal", false), 204, "Ignore nonfatal events");
        Check(log.ToString().Split("BROWSER_PLAYBACK ").Length == before, "Nonfatal report cannot log or use rate limit");
        next.SetValue(null, 0L);
        var results = await Task.WhenAll(Enumerable.Range(0, 30).Select(_ => Task.Run(() => Call(Payload()))));
        Check(results.Count(result => result.Response.StatusCode == 204) == 1, "Only one concurrent report can log globally");
        Check(results.Count(result => result.Response.StatusCode == 202) == 29, "Other concurrent reports are suppressed");
        next.SetValue(null, Stopwatch.GetTimestamp() - 1);
        Check((await Call(Payload())).Response.StatusCode == 204, "Rate limit expires with monotonic time");

        string[] lines = log.ToString().Split('\n', StringSplitOptions.RemoveEmptyEntries);
        Check(lines.All(line => line.StartsWith("BROWSER_PLAYBACK ")), "Only a single-line structured prefix is logged");
        Check(!log.ToString().Contains("secret") && !log.ToString().Contains("UID") && !log.ToString().Contains("https:"), "Never log URL/token/UID/raw user-agent");
        using var parsed = JsonDocument.Parse(lines.Last().Substring("BROWSER_PLAYBACK ".Length));
        Check(parsed.RootElement.GetProperty("browser").GetString() == "Edg/149.0.3714.0", "Prefer extracted Edge version over Chrome and never full UA");
        Check(parsed.RootElement.GetProperty("media_host").GetString() == "cdn.example.test", "Normalize hostname only");
        Console.WriteLine("PASS: playback report NET10 harness, " + checks + " assertions: validation, bounded chunked body, socket peer, GET denial, secret-free logs and global monotonic rate limit");
    }
}
