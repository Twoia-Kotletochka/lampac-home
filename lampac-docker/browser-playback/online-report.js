(function () {
    'use strict';
    if (!window.Lampa || !Lampa.PlayerVideo || window.lampacPlaybackReporting) return;
    var reportUrl = '';
    var lastReport = 0;
    try {
        var scriptUrl = document.currentScript && document.currentScript.src;
        if (!scriptUrl) {
            var scripts = document.getElementsByTagName('script');
            for (var i = scripts.length - 1; i >= 0; i--) {
                if (/\/browser-playback\/online-report\.js(?:[?#]|$)/.test(scripts[i].src)) { scriptUrl = scripts[i].src; break; }
            }
        }
        var endpoint = new URL('/playback-report', scriptUrl || location.href);
        if (/^https?:$/.test(endpoint.protocol)) reportUrl = endpoint.href;
    } catch (e) {}

    // The server cannot see browser-to-CDN failures in its normal HTTP log.
    // Report only bounded diagnostic fields, never signed URLs/account/UID.
    function report(event) {
        if (!reportUrl || event.fatal !== true || Date.now() - lastReport < 3000) return;
        var data = Lampa.Player.playdata();
        if (!data || data.isonline !== true || typeof data.url !== 'string') return;
        var match = /details\s*\[([A-Za-z]+(?:Error|TimeOut))\]/.exec(String(event.error || ''));
        if (!match) return;
        try {
            var activity = Lampa.Activity && Lampa.Activity.active ? Lampa.Activity.active() : null;
            var movie = data.card || (activity && activity.movie) || {};
            var card = String(movie.id || '');
            var choices = Lampa.Storage.cache('online_last_balanser', 3000, {});
            var source = String(choices[card] || Lampa.Storage.get('online_balanser', '') || 'unknown');
            if (!/^[A-Za-z0-9_-]{1,48}$/.test(source)) source = 'unknown';
            var media = new URL(data.url, location.href);
            var payload = {
                source: source,
                media_host: media.origin === new URL(reportUrl).origin ? 'lampac-local' : media.hostname,
                details: match[1], fatal: true
            };
            if (/^[0-9]{1,16}$/.test(card)) payload.card = card;
            ['episode', 'season'].forEach(function (name) {
                var value = Number(data[name]);
                if (isFinite(value) && value >= 0 && value <= 9999 && Math.floor(value) === value) payload[name] = value;
            });
            lastReport = Date.now();
            var body = JSON.stringify(payload);
            if (navigator.sendBeacon && window.Blob && navigator.sendBeacon(reportUrl, new Blob([body], { type: 'application/json' }))) return;
            if (window.fetch) window.fetch(reportUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: body, credentials: 'same-origin', keepalive: true })['catch'](function () {});
        } catch (e) {}
    }

    Lampa.PlayerVideo.listener.follow('error', report);
    window.lampacPlaybackReporting = { version: 1 };
})();
