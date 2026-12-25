(function () {
    'use strict';

    if (!window.Lampa || !Lampa.PlayerVideo || window.lampacBrowserHls) return;
    var chrome = /(?:Chrome|Chromium|Edg)\/([0-9]+)/.exec(navigator.userAgent);
    if (!/^https?:$/.test(location.protocol) || !chrome || Number(chrome[1]) < 120 ||
        /tizen|web[o0]s|smart[- ]?tv|hbbtv|vidaa|viera|bravia|appletv|aft[a-z0-9]+|lampa_client|android tv|googletv/i.test(navigator.userAgent) ||
        (Lampa.Platform.tv && Lampa.Platform.tv())) return;

    var version = '1.7.5';
    var state = 'loading';
    var stock = window.Hls;
    var modern = null;
    var pending = null;
    var player = Lampa.PlayerVideo;
    var originalUrl = player.url;
    var timer;

    function cancel() {
        var wasPending = !!pending;
        pending = null;
        if (wasPending && Lampa.Loading) Lampa.Loading.stop();
    }
    function restoreStock() {
        if (stock) window.Hls = stock;
        else if (window.Hls && window.Hls.version === version) delete window.Hls;
    }
    function finish(success) {
        if (state !== 'loading') {
            if (state === 'fallback') restoreStock();
            return;
        }
        clearTimeout(timer);
        var candidate = window.Hls;
        if (success && candidate && candidate.version === version && candidate.isSupported()) {
            modern = candidate;
            state = 'ready';
        } else {
            state = 'fallback';
            if (!stock && candidate && candidate.version !== version) stock = candidate;
            restoreStock();
        }
        var next = pending;
        pending = null;
        if (next) {
            if (Lampa.Loading) Lampa.Loading.stop();
            Lampa.Player.play(next);
        }
    }

    // Set the constructor immediately before a fresh instance is created, never
    // replace an active HLS instance. A late stock loader cannot undo this choice.
    player.url = function () {
        if (modern) window.Hls = modern;
        else if (state === 'fallback') restoreStock();
        return originalUrl.apply(this, arguments);
    };
    Lampa.Player.listener.follow('create', function (event) {
        if (state !== 'loading') return;
        if (!event || !event.data || typeof event.data.url !== 'string' ||
            !/\.m3u8(?:[?#]|$)/.test(event.data.url)) { cancel(); return; }
        event.abort();
        pending = event.data;
        if (Lampa.Loading) Lampa.Loading.start(cancel);
    });
    Lampa.Player.listener.follow('destroy', cancel);
    window.lampacBrowserHls = {
        version: version,
        status: function () { return { state: state, queued: !!pending, activeVersion: window.Hls && window.Hls.version }; }
    };

    try {
        var scriptUrl = document.currentScript && document.currentScript.src;
        if (!scriptUrl) {
            var scripts = document.getElementsByTagName('script');
            for (var i = scripts.length - 1; i >= 0; i--) {
                if (/\/browser-playback\/browser-hls\.js(?:[?#]|$)/.test(scripts[i].src)) { scriptUrl = scripts[i].src; break; }
            }
        }
        if (!scriptUrl) scriptUrl = new URL('/browser-playback/browser-hls.js', location.href).href;
        var script = document.createElement('script');
        script.src = new URL('vendor/hls-1.7.5.min.js', scriptUrl).href;
        script.crossOrigin = 'anonymous';
        script.integrity = 'sha384-OYXwUsBNRex9vwWB4Qxhv5BJQXmysScivKT6Q/AC3xiCOcczxtUcVMrTZ4DbM7M2';
        script.onload = function () { finish(true); };
        script.onerror = function () { finish(false); };
        timer = setTimeout(function () { finish(false); }, 8000);
        (document.head || document.documentElement).appendChild(script);
    } catch (e) { finish(false); }
})();
