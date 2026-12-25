(function () {
    'use strict';

    if (!window.Lampa || !Lampa.PlayerVideo || window.lampacOnlineRecovery) return;
    var player = Lampa.PlayerVideo;
    var originalUrl = player.url;
    var originalDestroy = player.destroy;
    var active = null;
    var networkError = /\[(?:fragLoadError|fragLoadTimeOut|manifestLoadError|manifestLoadTimeOut|levelLoadError|levelLoadTimeOut|keyLoadError|keyLoadTimeOut)\]/;
    var stallError = /\[(?:bufferStalledError|bufferNudgeOnStall|bufferSeekOverHole)\]/;

    function eligible(data, url) {
        return /^https?:$/.test(location.protocol) && data && data.isonline === true &&
            /(?:Chrome|Chromium|Edg)\/[0-9]/.test(navigator.userAgent) &&
            !data.url_reserve && typeof data.error !== 'function' &&
            typeof url === 'string' && /\.m3u8(?:[?#]|$)/.test(url) &&
            (!Lampa.Platform.tv || !Lampa.Platform.tv());
    }
    function current(session) {
        return active === session && Lampa.Player.playdata() === session.data &&
            session.media === player.video() && session.media && document.documentElement.contains(session.media);
    }
    function detach(session) {
        if (!session) return;
        clearTimeout(session.timer);
        (session.handlers || []).forEach(function (entry) { entry.media.removeEventListener(entry.name, entry.fn); });
        session.handlers = [];
    }
    function clear() {
        detach(active);
        active = null;
    }
    function listen(session, name, fn) {
        session.media.addEventListener(name, fn);
        session.handlers.push({ media: session.media, name: name, fn: fn });
    }
    function watch(session, restore) {
        session.resumeAt = restore || 0;
        var restored = !(restore > 0);
        var resume = function () {
            if (!current(session) || restored || session.media.readyState < 1) return;
            var duration = session.media.duration;
            var position = isFinite(duration) && duration > 0 ? Math.min(restore, Math.max(0, duration - 0.1)) : restore;
            try { session.media.currentTime = position; restored = true; } catch (e) {}
        };
        listen(session, 'loadedmetadata', resume);
        listen(session, 'canplay', resume);
        listen(session, 'timeupdate', function () {
            if (!current(session) || !session.message || session.blocked || session.media.paused ||
                session.media.seeking || session.media.readyState < 3 || session.media.currentTime <= session.errorAt + 0.15) return;
            if (Lampa.PlayerInfo && Lampa.PlayerInfo.render) {
                var error = Lampa.PlayerInfo.render().find('.player-info__error');
                if (error.text() === session.message) error.addClass('hide').text('');
            }
            session.message = '';
        });
    }
    function restart(session) {
        if (!current(session)) return;
        var position = session.media.currentTime || Number(session.data.timeline && session.data.timeline.time) || 0;
        if (!isFinite(position) || position < 0) position = 0;
        detach(session);
        session.attempts++;
        session.timer = null;
        // The stock url() path replaces normalization without destroying its
        // previous WebAudio graph. Use its supported quality-change cleanup.
        originalDestroy.call(player, true);
        // Public PlayerVideo API destroys the previous HLS/MSE instance first.
        // Do not change signed URLs or append cache-busting parameters to them.
        originalUrl.call(player, session.url);
        session.media = player.video();
        session.blocked = false;
        session.errorAt = position;
        watch(session, position);
    }

    player.url = function (url) {
        clear();
        var result = originalUrl.apply(this, arguments);
        var data = Lampa.Player.playdata();
        if (eligible(data, url)) {
            active = { data: data, url: url, media: player.video(), attempts: 0, handlers: [], message: '' };
            if (active.media) watch(active, 0);
        }
        return result;
    };
    player.destroy = function () {
        clear();
        return originalDestroy.apply(this, arguments);
    };
    player.listener.follow('error', function (event) {
        var session = active;
        if (!session || !current(session)) return;
        var message = String(event.error || '');
        if (event.fatal === true && networkError.test(message)) {
            session.message = message;
            session.blocked = true;
            if (session.attempts === 0 && !session.timer) session.timer = setTimeout(function () { restart(session); }, 1000);
        } else if (event.fatal === false && stallError.test(message) && !session.blocked) {
            session.message = message;
            session.errorAt = Math.max(session.media.currentTime, session.resumeAt || 0);
        }
    });
    window.lampacOnlineRecovery = {
        version: 1,
        status: function () {
            return active ? { current: !!current(active), attempts: active.attempts, waiting: !!active.timer } : null;
        }
    };
})();
