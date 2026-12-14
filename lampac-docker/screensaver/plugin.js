(function () {
    'use strict';

    // ES5: the same extension runs in native TV applications and web browsers.
    if (!window.Lampa || !Lampa.Screensaver || window.lampacScreensaver) return;
    var manager = Lampa.Screensaver;
    if (!manager.class_list || !Lampa.Params || !Lampa.Params.select) return;

    var script = document.currentScript;
    if (!script || !script.src) {
        var scripts = document.getElementsByTagName('script');
        for (var i = scripts.length - 1; i >= 0; i--) {
            if (/\/screensaver\/plugin\.js(?:[?#]|$)/.test(scripts[i].src)) {
                script = scripts[i];
                break;
            }
        }
    }
    // Use the extension's server, NOT location.origin (file:// in TV apps).
    var root = script && /^https?:\/\//i.test(script.src) ? script.src.replace(/[^/]*$/, '') : '';
    var localUrl = root ? root + 'idle-v1.mp4' : '';
    var failed = {};
    var limit = 8000;

    var style = document.createElement('style');
    style.textContent = '.lampac-idle{position:absolute;left:0;top:0;width:100%;height:100%;overflow:hidden;background:#071524;' +
        'background:linear-gradient(125deg,#071524,#143b43,#25203e);color:white}' +
        '.lampac-idle video{position:absolute;width:100%;height:100%;object-fit:cover;opacity:.8}' +
        '.lampac-idle-clock{position:absolute;z-index:1;left:10%;top:15%;font-size:5vw;' +
        'line-height:1.3;text-shadow:0 2px 12px #000;transition:left 3s,top 3s}' +
        '.lampac-idle-date{font-size:1.6vw;opacity:.8}';
    (document.head || document.documentElement).appendChild(style);

    function releaseVideo(video) {
        if (!video) return;
        video.onerror = null;
        try { video.pause(); video.removeAttribute('src'); video.load(); } catch (e) {}
    }

    function Local() {}
    Local.prototype.create = function () {
        var self = this;
        this.closed = false;
        this.html = $('<div class="screensaver lampac-idle" data-mode="local"></div>');
        this.clock = $('<div class="lampac-idle-clock"><div class="lampac-idle-time"></div><div class="lampac-idle-date"></div></div>');
        this.html.append(this.clock);
        this.started = this.lastProgress = Date.now();
        this.position = 0;
        this.lastTime = -1;
        this.update();
        this.timer = setInterval(function () { self.update(); }, 1000);
        if (!localUrl) return this.background();
        var video = document.createElement('video');
        this.video = video;
        video.muted = true;
        video.defaultMuted = true;
        video.autoplay = true;
        video.loop = true;
        video.setAttribute('muted', '');
        video.setAttribute('playsinline', '');
        video.setAttribute('webkit-playsinline', '');
        video.setAttribute('preload', 'auto');
        video.onerror = function () { self.background(); };
        this.html.prepend(video);
        video.src = localUrl;
        try {
            var play = video.play();
            if (play && play['catch']) play['catch'](function () { self.background(); });
        } catch (e) { this.background(); }
    };
    Local.prototype.update = function () {
        if (this.closed) return;
        var now = new Date();
        var pad = function (v) { return v < 10 ? '0' + v : String(v); };
        this.clock.find('.lampac-idle-time').text(pad(now.getHours()) + ':' + pad(now.getMinutes()));
        this.clock.find('.lampac-idle-date').text(now.toLocaleDateString());
        // Move the clock even without CSS animation support, to reduce static areas.
        var position = Math.floor((Date.now() - this.started) / 30000);
        if (position !== this.position) {
            this.position = position;
            this.clock.css({ left: [10, 60, 55, 15][position % 4] + '%', top: [15, 20, 65, 60][position % 4] + '%' });
        }
        if (this.video) {
            if (this.video.currentTime !== this.lastTime && this.video.currentTime > 0) {
                this.lastTime = this.video.currentTime;
                this.lastProgress = Date.now();
            }
            if (this.video.error || Date.now() - this.lastProgress >= limit) this.background();
        }
    };
    Local.prototype.background = function () {
        if (this.closed) return;
        var video = this.video;
        this.video = null;
        releaseVideo(video);
        if (video && video.parentNode) video.parentNode.removeChild(video);
        this.html.attr('data-mode', 'background');
    };
    Local.prototype.render = function () { return this.html; };
    Local.prototype.destroy = function () {
        this.closed = true;
        clearInterval(this.timer);
        releaseVideo(this.video);
        this.video = null;
        this.html.remove();
    };

    // Keep explicit Aerial/custom CUB choices, but never wait indefinitely for them.
    function guarded(Original, kind) {
        function Guard(params) { this.params = params; }
        Guard.prototype.create = function () {
            var self = this;
            var source = this.params && this.params.url || Lampa.Storage.get('cub_screensaver', '');
            this.key = kind === 'cub' ? kind + ':' + source : kind;
            this.html = $('<div class="lampac-idle-guard" style="position:absolute;left:0;top:0;width:100%;height:100%"></div>');
            this.lastProgress = Date.now();
            this.lastTime = -1;
            // Default CUB is served locally too; no mirrors, token or full-file XHR.
            if ((kind === 'cub' && !source) || failed[this.key]) return this.fallback(false);
            try {
                this.child = new Original(this.params);
                if (kind === 'cub') {
                    // Stream custom files directly too: IndexedDB/blob caching can
                    // hang on TV WebViews and private/mobile browser profiles.
                    this.child.cache = function (url) {
                        if (!self.closed && !self.local) this.video(url);
                    };
                }
                if (kind === 'aerial') {
                    this.child.play = function () {
                        var child = this;
                        if (self.closed || self.local) return;
                        child.video.muted = true;
                        child.video.setAttribute('playsinline', '');
                        // Upstream explicitly downgrades Apple URLs to HTTP.
                        child.video.src = child.object.src.H2641080p.replace(/^http:/, 'https:');
                        child.video.load();
                        try {
                            var playing = child.video.play();
                            var started = function () { if (!self.closed && !self.local) { child.preload.remove(); child.wait_load = false; } };
                            if (playing && playing.then) playing.then(started)['catch'](function () { self.fallback(true); });
                            else started();
                        } catch (e) { self.fallback(true); }
                    };
                }
                this.child.create();
                // A synchronous play failure may already have selected the fallback.
                if (this.local) return;
                this.html.append(this.child.render());
                this.timer = setInterval(function () {
                    var video = self.html.find('video')[0];
                    if (video && video.currentTime > 0 && self.lastTime !== video.currentTime) {
                        self.lastTime = video.currentTime;
                        self.lastProgress = Date.now();
                    }
                    if ((video && video.error) || Date.now() - self.lastProgress >= limit) self.fallback(true);
                }, 500);
            } catch (e) { this.fallback(true); }
        };
        Guard.prototype.release = function () {
            clearInterval(this.timer);
            this.html.find('video').each(function () { releaseVideo(this); });
            if (this.child) {
                var child = this.child;
                this.child = null;
                // Some Lampa builds do not release Utils.time() in destroy().
                try { if (child.time && child.time.destroy) child.time.destroy(); } catch (e) {}
                try { child.destroy(); } catch (e) {}
            }
        };
        Guard.prototype.fallback = function (remember) {
            if (this.closed || this.local) return;
            if (remember) failed[this.key] = true;
            this.release();
            this.html.empty();
            this.local = new Local();
            this.local.create();
            this.html.append(this.local.render());
        };
        Guard.prototype.render = function () { return this.html; };
        Guard.prototype.destroy = function () {
            this.closed = true;
            this.release();
            if (this.local) this.local.destroy();
            this.html.remove();
        };
        return Guard;
    }

    manager.class_list.lampac_local = Local;
    ['aerial', 'cub'].forEach(function (kind) {
        if (manager.class_list[kind]) manager.class_list[kind] = guarded(manager.class_list[kind], kind);
    });
    var language = Lampa.Storage.get('language', 'ru');
    Lampa.Params.select('screensaver_type', {
        nature: '#{settings_param_screensaver_nature}', chrome: 'ChromeCast', cub: 'CUB', aerial: 'Aerial',
        lampac_local: language === 'uk' ? 'Локальна (без інтернету)' : language === 'ru' ? 'Локальная (без интернета)' : 'Local (offline)'
    }, 'lampac_local');
    window.lampacScreensaver = { version: 1, localUrl: localUrl };
})();
