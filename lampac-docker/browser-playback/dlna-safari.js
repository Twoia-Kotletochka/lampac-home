(function () {
    'use strict';
    if (!window.Lampa || !Lampa.PlayerVideo || window.lampacDlnaSafari) return;
    var appleTouch = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
        /Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1;
    if (!appleTouch || !/^https?:$/.test(location.protocol) || Lampa.Platform.tv()) return;
    var player = Lampa.PlayerVideo, active = null, ignoredClickUntil = 0;
    var originalUrl = player.url, originalDestroy = player.destroy;
    var nativePlay = HTMLMediaElement.prototype.play;
    function data() { return Lampa.Player.playdata && Lampa.Player.playdata(); }
    function eligible() { var current = data(); return current && current.lampac_dlna_browser; }
    function inline(media) {
        media.playsInline = true;
        media.setAttribute('playsinline', '');
        media.setAttribute('webkit-playsinline', '');
        media.controls = false;
    }
    // The stock url() calls play() before the DLNA plugin can prime its element.
    // Set inline attributes before that first call, including desktop-mode iPad.
    HTMLMediaElement.prototype.play = function () {
        if (eligible() && this.classList && this.classList.contains('player-video__video')) inline(this);
        if (active && active.media === this && active.drag) return Promise.resolve();
        if (active && active.media === this && active.waiting) this.muted = true;
        return nativePlay.apply(this, arguments);
    };
    var style = document.createElement('style');
    style.textContent = '.player.lampac-dlna-ios{position:fixed!important;inset:0 auto auto 0!important;width:100%!important;' +
        'height:var(--lampac-ios-height,100%)!important;overflow:hidden!important;overscroll-behavior:none;touch-action:manipulation;background:#000}' +
        '@supports(height:100svh){.player.lampac-dlna-ios{height:100svh!important}}' +
        '.player.lampac-dlna-ios:fullscreen,.player.lampac-dlna-ios:-webkit-full-screen{width:100%!important;height:100%!important}' +
        '.lampac-dlna-ios .player-video__video{position:absolute!important;inset:0!important;width:100%!important;height:100%!important;' +
        'margin:0!important;object-fit:var(--lampac-ios-fit,contain);transform:var(--lampac-ios-transform,none)!important}' +
        '.lampac-dlna-ios .player-panel,.lampac-dlna-ios .player-info,.lampac-dlna-ios .player-footer,' +
        '.lampac-dlna-ios .player-video__paused,.lampac-dlna-ios .player-video__loader,.lampac-dlna-ios .player-video__subtitles{position:absolute!important}' +
        '.lampac-dlna-ios .player-panel{padding-bottom:max(1em,env(safe-area-inset-bottom));pointer-events:auto!important}' +
        '.lampac-dlna-ios .player-panel__timeline,.lampac-dlna-ios .player-panel__time-touch-zone{touch-action:none!important}' +
        '.lampac-ios-seek{position:absolute;inset:0;background:#000;display:flex;align-items:center;justify-content:center;' +
        'color:#fff;font-size:1.4em;pointer-events:none;z-index:2}.lampac-ios-seek[hidden]{display:none}' +
        '.lampac-dlna-ios .lampac-ios-preview{position:absolute;bottom:100%;padding:.35em;background:#222;color:#fff;pointer-events:none}' +
        '.lampac-ios-drag .player-panel,.lampac-ios-drag .player-info,.lampac-ios-drag .player-footer{visibility:visible!important;opacity:1!important;transform:none!important}' +
        '@media(min-width:768px){.lampac-dlna-ios .player-panel__line{flex-wrap:nowrap!important;padding-bottom:0!important;margin-bottom:0!important}' +
        '.lampac-dlna-ios .player-panel__center{width:auto!important;flex:1;font-size:1.2em!important;margin:0!important}' +
        '.lampac-dlna-ios .player-panel__right{width:auto!important;font-size:1em!important;justify-content:flex-end!important}' +
        '.lampac-dlna-ios .player-panel__right>div+div{margin-left:1em!important}.lampac-dlna-ios .player-panel__timeline{font-size:1em!important}' +
        '.lampac-dlna-ios .player-panel__left{display:none!important}.lampac-dlna-ios .player-panel__center .player-panel__prev,' +
        '.lampac-dlna-ios .player-panel__center .player-panel__next{display:flex!important}' +
        '.lampac-dlna-ios .player-panel__playlist{order:0!important}.lampac-dlna-ios .player-panel__quality{width:2em!important}' +
        '.lampac-dlna-ios .player-panel__tstart,.lampac-dlna-ios .player-panel__tend,.lampac-dlna-ios .player-panel__rprev,' +
        '.lampac-dlna-ios .player-panel__rnext{display:none!important}.lampac-dlna-ios .player-panel__playpause{margin:0 1em!important}' +
        '.lampac-dlna-ios .player-panel__center .player-panel__prev{order:-1!important}}';
    (document.head || document.documentElement).appendChild(style);
    function clearSeek(session) {
        var gated = session.drag || session.waiting;
        clearTimeout(session.timer);
        if (session.frame && session.media.cancelVideoFrameCallback) session.media.cancelVideoFrameCallback(session.frame);
        session.frame = 0; session.drag = false; session.waiting = false;
        if (gated) session.media.muted = session.muted;
        session.root.classList.remove('lampac-ios-drag');
        session.preview.hidden = true;
    }
    function cleanup() {
        var session = active;
        if (!session) return;
        active = null;
        clearSeek(session);
        session.events.forEach(function (entry) { entry[0].removeEventListener(entry[1], entry[2], entry[3]); });
        session.root.classList.remove('lampac-dlna-ios');
        session.root.style.removeProperty('--lampac-ios-height');
        session.root.style.removeProperty('--lampac-ios-fit');
        session.root.style.removeProperty('--lampac-ios-transform');
        session.overlay.remove(); session.preview.remove();
    }
    function listen(session, target, name, callback, options) {
        target.addEventListener(name, callback, options);
        session.events.push([target, name, callback, options]);
    }
    function valid(session) { return active === session && player.video() === session.media && eligible(); }
    function sizing(type) {
        if (!active || !valid(active)) return;
        var zoom = { s115: 'scale(1.15)', s130: 'scale(1.34)', v115: 'scale(1.01,1.15)', v130: 'scale(1.01,1.34)' };
        active.root.style.setProperty('--lampac-ios-fit', type === 'fill' ? 'fill' : type === 'cover' ? 'cover' : 'contain');
        active.root.style.setProperty('--lampac-ios-transform', zoom[type] || 'none');
    }
    function time(seconds) { return Lampa.Utils.secondsToTime(Math.max(0, seconds)); }
    function show(session, message) { session.overlay.textContent = message; session.overlay.hidden = false; }
    function finish(session) {
        if (!valid(session) || !session.waiting || session.media.seeking || session.media.readyState < 2) return;
        if (Math.abs(session.media.currentTime - session.target) > 2) return;
        clearSeek(session); session.overlay.hidden = true;
        if (!session.resume) session.media.pause();
    }
    function check(session) {
        if (!valid(session) || !session.waiting || session.media.seeking || session.media.readyState < 2) return;
        if (!session.resume || !session.media.requestVideoFrameCallback) { finish(session); return; }
        if (session.frame) return;
        var generation = session.generation;
        session.frame = session.media.requestVideoFrameCallback(function (_, frame) {
            if (!valid(session) || !session.waiting || generation !== session.generation) return;
            session.frame = 0;
            if (Math.abs(frame.mediaTime - session.target) < 2) finish(session);
            else check(session);
        });
    }
    function begin(session, target) {
        if (!valid(session)) return;
        if (!session.drag && !session.waiting) {
            session.resume = !session.media.paused;
            session.muted = session.media.muted;
        }
        clearTimeout(session.timer);
        if (session.frame && session.media.cancelVideoFrameCallback) session.media.cancelVideoFrameCallback(session.frame);
        session.frame = 0; session.waiting = false; session.drag = true;
        session.generation = (session.generation || 0) + 1;
        session.media.pause(); session.media.muted = true;
        session.target = Math.max(0, Math.min(session.media.duration - 0.05, target));
        session.root.classList.add('lampac-ios-drag');
        show(session, time(session.target));
        session.preview.hidden = false;
        session.preview.textContent = time(session.target);
        session.preview.style.left = Math.min(95, session.target / session.media.duration * 100) + '%';
    }
    function commit(session) {
        if (!valid(session) || !session.drag) return;
        session.drag = false; session.waiting = true;
        var generation = session.generation;
        show(session, 'Переход к ' + time(session.target) + '…');
        session.timer = setTimeout(function () {
            if (!valid(session) || !session.waiting || generation !== session.generation) return;
            session.media.pause(); clearSeek(session);
            show(session, 'Видео ещё не готово. Выберите время повторно или нажмите ▶');
        }, 20000);
        try {
            session.media.currentTime = session.target;
            if (session.resume) {
                // Retain Safari's user gesture, but do not release old audio or
                // reveal a stale decoded frame while the new GOP is prepared.
                var playing = nativePlay.call(session.media);
                if (playing && playing.catch) playing.catch(function () {
                    if (valid(session) && session.waiting && generation === session.generation) { session.resume = false; check(session); }
                });
            }
            check(session);
        } catch (_) { session.media.pause(); clearSeek(session); show(session, 'Не удалось перемотать видео'); }
    }
    function attach() {
        if (!eligible()) { cleanup(); return; }
        var media = player.video(), container = Lampa.Player.render && Lampa.Player.render();
        var root = container && (container[0] || container);
        if (!media || !root || active && active.media === media) return;
        cleanup(); inline(media);
        var bar = root.querySelector('.player-panel__timeline');
        if (!bar) return;
        var overlay = document.createElement('div'), preview = document.createElement('div');
        overlay.className = 'lampac-ios-seek'; overlay.hidden = true; overlay.setAttribute('role', 'status');
        preview.className = 'lampac-ios-preview'; preview.hidden = true;
        root.appendChild(overlay); bar.appendChild(preview);
        var session = active = { media: media, root: root, bar: bar, overlay: overlay, preview: preview,
            events: [], muted: media.muted, drag: false, waiting: false, frame: 0 };
        root.classList.add('lampac-dlna-ios');
        sizing(Lampa.Storage && Lampa.Storage.get ? Lampa.Storage.get('player_size', 'default') : 'default');
        function geometry() { root.style.setProperty('--lampac-ios-height', window.innerHeight + 'px'); }
        geometry();
        listen(session, window, 'orientationchange', function () { setTimeout(function () { if (valid(session)) geometry(); }, 250); });
        listen(session, document, 'fullscreenchange', geometry);
        listen(session, document, 'webkitfullscreenchange', geometry);
        ['seeked', 'loadeddata', 'canplay', 'playing', 'timeupdate'].forEach(function (name) {
            listen(session, media, name, function () { check(session); });
        });
        function position(event) {
            var point = event.touches && event.touches[0] || event.changedTouches && event.changedTouches[0] || event;
            var box = bar.getBoundingClientRect();
            return Math.max(0, Math.min(1, (point.clientX - box.left) / box.width)) * media.duration;
        }
        function stop(event) { event.preventDefault(); event.stopImmediatePropagation(); }
        function down(event) {
            if (!valid(session) || !isFinite(media.duration) || media.duration <= 0 || event.button > 0) return;
            if (event.isPrimary === false || session.drag && event.pointerId !== undefined && event.pointerId !== session.pointer) return;
            if (!event.target.closest('.player-panel__timeline')) return;
            if (event.touches && event.touches.length > 1) return;
            stop(event); begin(session, position(event));
            session.pointer = event.pointerId;
            if (bar.setPointerCapture && event.pointerId !== undefined) try { bar.setPointerCapture(event.pointerId); } catch (_) {}
        }
        function move(event) {
            if (!session.drag || event.pointerId !== undefined && event.pointerId !== session.pointer) return;
            stop(event); begin(session, position(event));
        }
        function up(event) {
            if (!session.drag || event.pointerId !== undefined && event.pointerId !== session.pointer) return;
            stop(event); begin(session, position(event)); commit(session); ignoredClickUntil = Date.now() + 750;
        }
        function cancel(event) {
            if (!session.drag || event.pointerId !== undefined && event.pointerId !== session.pointer) return;
            stop(event); var resume = session.resume; clearSeek(session); session.overlay.hidden = true;
            if (resume) { var playing = nativePlay.call(media); if (playing && playing.catch) playing.catch(function () {}); }
        }
        if (window.PointerEvent) {
            listen(session, root, 'pointerdown', down, { capture: true, passive: false });
            listen(session, window, 'pointermove', move, { capture: true, passive: false });
            listen(session, window, 'pointerup', up, { capture: true, passive: false });
            listen(session, window, 'pointercancel', cancel, { capture: true, passive: false });
            // iOS emits legacy TouchEvents as well as PointerEvents. Do not let
            // the stock touch handler issue a second, differently offset seek.
            function legacy(event) {
                if (valid(session) && event.target.closest('.player-panel__timeline')) stop(event);
            }
            listen(session, root, 'touchstart', legacy, { capture: true, passive: false });
            ['touchmove', 'touchend', 'touchcancel'].forEach(function (name) {
                listen(session, window, name, legacy, { capture: true, passive: false });
            });
        } else {
            listen(session, root, 'touchstart', down, { capture: true, passive: false });
            listen(session, window, 'touchmove', move, { capture: true, passive: false });
            listen(session, window, 'touchend', up, { capture: true, passive: false });
            listen(session, window, 'touchcancel', cancel, { capture: true, passive: false });
        }
        listen(session, root, 'click', function (event) {
            if (Date.now() < ignoredClickUntil && event.target.closest('.player-panel__timeline')) { stop(event); return; }
            var full = event.target.closest('.player-panel__fullscreen');
            if (!full) return;
            var current = document.fullscreenElement || document.webkitFullscreenElement;
            var method = current === root ? document.exitFullscreen || document.webkitExitFullscreen :
                root.requestFullscreen || root.webkitRequestFullscreen || root.webkitRequestFullScreen;
            if (!method) return;
            stop(event);
            try {
                var result = method.call(current === root ? document : root);
                if (result && result.catch) result.catch(function () { Lampa.Noty.show('Полный экран недоступен — оставлен плеер Lampa'); });
            } catch (_) { Lampa.Noty.show('Полный экран недоступен — оставлен плеер Lampa'); }
        }, true);
    }
    player.url = function () { cleanup(); var result = originalUrl.apply(this, arguments); attach(); return result; };
    player.destroy = function () { cleanup(); return originalDestroy.apply(this, arguments); };
    Lampa.Player.listener.follow('ready', attach);
    Lampa.Player.listener.follow('destroy', cleanup);
    if (Lampa.PlayerPanel && Lampa.PlayerPanel.listener) Lampa.PlayerPanel.listener.follow('size', function (event) { sizing(event.size); });
    window.lampacDlnaSafari = { version: 1, status: function () { return active ?
        { dragging: active.drag, waiting: active.waiting, target: active.target, paused: active.media.paused } : null; } };
    // Plugins may arrive after a fast first launch from a saved device profile.
    if (eligible() && player.video()) attach();
})();
