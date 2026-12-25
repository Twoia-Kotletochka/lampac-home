(function () {
    'use strict';
    if (!window.Lampa || !Lampa.PlayerInfo || !Lampa.PlayerVideo || window.lampacPlayerInfo) return;
    var originalSet = Lampa.PlayerInfo.set;
    Lampa.PlayerInfo.set = function (need, value) {
        // The core reads an obsolete private HLS field in modern versions. An
        // unavailable estimate is not a measured zero and not a network fault.
        if (need === 'bitrate' && typeof value === 'string') {
            arguments[1] = value.replace(/(^|[\s>~])(?:NaN|[+-]?Infinity)(?=$|[\s<])/g, '$1—');
        }
        return originalSet.apply(this, arguments);
    };
    var style = document.createElement('style');
    style.textContent = '.player-info .head-backward{min-width:0;max-width:100%}' +
        '.player-info .head-backward__title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}';
    (document.head || document.documentElement).appendChild(style);
    var pending = null, session = null;
    function eligible() { var data = Lampa.Player.playdata(); return data && data.lampac_dlna_browser ? data : null; }
    function reset() {
        if (pending && session && pending.media === session.media) pending.time = session.media.currentTime;
    }
    function progress() {
        var state = pending, current = session;
        if (!state || !current || state.media !== current.media || state.data !== eligible() ||
            Lampa.PlayerVideo.video() !== state.media) return;
        var media = state.media;
        if (media.currentTime < state.time) { state.time = media.currentTime; return; }
        if (media.paused || media.seeking || media.error || media.readyState < 3 ||
            media.currentTime <= state.time + 0.05 ||
            window.lampacDlnaSafari && window.lampacDlnaSafari.status() && window.lampacDlnaSafari.status().waiting) return;
        pending = null;
        var error = Lampa.PlayerInfo.render().find('.player-info__error');
        if (error.text() === state.message) error.addClass('hide').text('');
    }
    function attach() {
        var media = Lampa.PlayerVideo.video(), data = eligible();
        if (session && session.media === media && session.data === data) return;
        detach();
        if (!media || !data) return;
        session = { media: media, data: data };
        media.addEventListener('timeupdate', progress);
        ['seeking', 'seeked', 'playing'].forEach(function (name) { media.addEventListener(name, reset); });
    }
    function detach() {
        if (session) {
            session.media.removeEventListener('timeupdate', progress);
            ['seeking', 'seeked', 'playing'].forEach(function (name) { session.media.removeEventListener(name, reset); });
        }
        session = pending = null;
    }
    Lampa.PlayerVideo.listener.follow('error', function (event) {
        pending = null; // A newer/fatal error must never be cleared by an older recovery.
        var data = eligible(), media = Lampa.PlayerVideo.video();
        if (data && media && event.fatal === false &&
            /\[(?:aborted|bufferStalledError|bufferNudgeOnStall|bufferSeekOverHole)\]/.test(event.error || '')) {
            attach();
            pending = { data: data, media: media, time: media.currentTime, message: event.error };
        }
    });
    Lampa.Player.listener.follow('ready', attach);
    Lampa.Player.listener.follow('destroy', detach);
    window.lampacPlayerInfo = { version: 1 };
})();
