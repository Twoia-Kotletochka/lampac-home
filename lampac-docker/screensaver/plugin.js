(function () {
    'use strict';

    // ES5: the same extension runs in native TV applications and web browsers.
    if (!window.Lampa || !Lampa.Screensaver || window.lampacScreensaver && window.lampacScreensaver.version >= 3) return;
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
    var footage = ['clouds-v1.mp4', 'river-v1.mp4', 'sunflower-v1.mp4'];
    var localUrls = root ? footage.map(function (file) { return root + file; }) : [];
    var posterUrl = root ? root + 'footage-poster-v1.jpg' : '';
    // Randomize the starting scene, then visit every clip before repeating.
    var nextFootage = Math.floor(Math.random() * footage.length);
    var failed = {};
    var limit = 8000;
    var aerialLimit = 15000;
    var aerialCatalog;

    var style = document.createElement('style');
    style.textContent = '.lampac-idle,.lampac-aerial{position:absolute;left:0;top:0;width:100%;height:100%;overflow:hidden;background:#071524;' +
        'background-size:cover;background-position:center;color:white}' +
        '.lampac-idle video,.lampac-aerial video{position:absolute;width:100%;height:100%;object-fit:cover;opacity:.8}' +
        '.lampac-aerial video{opacity:1}' +
        '.lampac-aerial-info{position:absolute;z-index:1;left:6%;bottom:8%;font-size:2.3vw;text-shadow:0 2px 8px #000}' +
        '.lampac-aerial-place{font-size:1.4vw}' +
        '.lampac-idle-clock{position:absolute;z-index:1;left:10%;top:15%;font-size:5vw;' +
        'line-height:1.3;text-shadow:0 2px 12px #000;transition:left 3s,top 3s}' +
        '.lampac-idle-date{font-size:1.6vw;opacity:.8}';
    (document.head || document.documentElement).appendChild(style);

    function releaseVideo(video) {
        if (!video) return;
        video.onerror = null;
        video.onended = null;
        video.onplaying = null;
        try { video.pause(); video.removeAttribute('src'); video.load(); } catch (e) {}
    }

    function Local() {}
    Local.prototype.create = function () {
        var self = this;
        this.closed = false;
        this.html = $('<div class="screensaver lampac-idle" data-mode="footage"></div>');
        if (posterUrl) this.html.css('background-image', 'url("' + posterUrl.replace(/"/g, '%22') + '")');
        this.clock = $('<div class="lampac-idle-clock"><div class="lampac-idle-time"></div><div class="lampac-idle-date"></div></div>');
        this.html.append(this.clock);
        this.started = this.lastProgress = Date.now();
        this.position = 0;
        this.lastTime = -1;
        this.failures = 0;
        this.generation = 0;
        this.update();
        this.timer = setInterval(function () { self.update(); }, 1000);
        if (!localUrls.length) return this.background();
        var video = document.createElement('video');
        this.video = video;
        video.muted = true;
        video.defaultMuted = true;
        video.autoplay = true;
        video.loop = false;
        video.poster = posterUrl;
        video.setAttribute('muted', '');
        video.setAttribute('playsinline', '');
        video.setAttribute('webkit-playsinline', '');
        video.setAttribute('preload', 'auto');
        video.onended = function () { self.next(false); };
        this.html.prepend(video);
        this.next(false);
    };
    Local.prototype.next = function (failed) {
        if (this.closed || !this.video) return;
        if (failed && ++this.failures >= localUrls.length) return this.background();
        var self = this;
        var generation = ++this.generation;
        var video = this.video;
        this.lastTime = -1;
        this.lastProgress = Date.now();
        var index = nextFootage++ % localUrls.length;
        this.html.attr('data-footage', footage[index]);
        video.onerror = function () { if (generation === self.generation) self.next(true); };
        video.src = localUrls[index];
        try {
            video.load();
            var play = video.play();
            if (play && play['catch']) play['catch'](function () {
                if (generation === self.generation) self.next(true);
            });
        } catch (e) { if (generation === self.generation) this.next(true); }
    };
    function updateClock() {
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
    }
    Local.prototype.update = function () {
        if (this.closed) return;
        updateClock.call(this);
        if (this.video) {
            if (this.video.currentTime !== this.lastTime && this.video.currentTime > 0) {
                this.lastTime = this.video.currentTime;
                this.lastProgress = Date.now();
                this.failures = 0;
            }
            if (this.video.error || Date.now() - this.lastProgress >= limit) this.next(true);
        }
    };
    Local.prototype.background = function () {
        if (this.closed) return;
        var video = this.video;
        this.video = null;
        this.generation++;
        releaseVideo(video);
        if (video && video.parentNode) video.parentNode.removeChild(video);
        this.html.attr('data-mode', 'background');
    };
    Local.prototype.render = function () { return this.html; };
    Local.prototype.destroy = function () {
        this.closed = true;
        clearInterval(this.timer);
        this.generation++;
        if (this.video) this.video.onended = null;
        releaseVideo(this.video);
        this.video = null;
        this.html.remove();
    };

    // Independent implementation: never inherit a cached v1/v2 Aerial wrapper.
    function Panorama() {}
    Panorama.prototype.create = function () {
        var self = this;
        this.closed = false;
        this.generation = 0;
        this.failures = 0;
        this.bag = [];
        this.started = Date.now();
        this.position = 0;
        this.html = $('<div class="screensaver lampac-aerial" data-mode="catalog"></div>');
        if (posterUrl) this.html.css('background-image', 'url("' + posterUrl.replace(/"/g, '%22') + '")');
        this.clock = $('<div class="lampac-idle-clock"><div class="lampac-idle-time"></div><div class="lampac-idle-date"></div></div>');
        this.title = $('<div class="lampac-aerial-name"></div>');
        this.place = $('<div class="lampac-aerial-place"></div>');
        this.html.append(this.clock).append($('<div class="lampac-aerial-info"></div>').append(this.title).append(this.place));
        updateClock.call(this);
        this.timer = setInterval(function () { self.tick(); }, 500);
        if (!root) return this.fallback();
        if (aerialCatalog) { this.items = aerialCatalog; return this.next(); }
        var request = this.request = new XMLHttpRequest();
        request.open('GET', root + 'aerial-catalog.json', true);
        request.timeout = 8000;
        request.onerror = request.ontimeout = function () { if (!self.closed) self.fallback(); };
        request.onload = function () {
            if (self.closed || self.local) return;
            try {
                if (request.status !== 200 || request.responseText.length > 512000) return self.fallback();
                var data = JSON.parse(request.responseText), seen = {};
                if (!Array.isArray(data) || data.length > 256) return self.fallback();
                self.items = data.filter(function (item) {
                    if (!item || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(item.id || '') ||
                        seen[item.id.toLowerCase()] || !item.src || !item.src.H2641080p ||
                        ['cityscape', 'landscape'].indexOf(item.type) < 0) return false;
                    seen[item.id.toLowerCase()] = true;
                    return true;
                });
                if (!self.items.length) return self.fallback();
                aerialCatalog = self.items;
                self.next();
            } catch (e) { self.fallback(); }
        };
        try { request.send(); } catch (e) { this.fallback(); }
    };
    Panorama.prototype.next = function () {
        if (this.closed || this.local) return;
        if (!this.bag.length) {
            this.bag = this.items.slice();
            for (var i = this.bag.length - 1; i > 0; i--) {
                var random = Math.floor(Math.random() * (i + 1));
                var swap = this.bag[i]; this.bag[i] = this.bag[random]; this.bag[random] = swap;
            }
            var end = this.bag.length - 1;
            if (end > 0 && this.bag[end].id === this.lastId) {
                var first = this.bag[0]; this.bag[0] = this.bag[end]; this.bag[end] = first;
            }
        }
        this.item = this.bag.pop();
        this.lastId = this.item.id;
        this.title.text(String(this.item.name || 'Aerial').slice(0, 200));
        this.place.text(String(this.item.accessibilityLabel || '').slice(0, 200));
        if (!this.video) {
            this.video = document.createElement('video');
            this.video.muted = this.video.defaultMuted = this.video.autoplay = true;
            this.video.loop = false;
            this.video.poster = posterUrl;
            this.video.setAttribute('muted', '');
            this.video.setAttribute('playsinline', '');
            this.video.setAttribute('webkit-playsinline', '');
            this.video.setAttribute('preload', 'auto');
            this.html.prepend(this.video);
            var screen = window.screen || {};
            var physical = Math.max(screen.width || window.innerWidth || 0, screen.height || window.innerHeight || 0) * (window.devicePixelRatio || 1);
            this.use4k = physical >= 2560 && !!this.video.canPlayType('video/mp4; codecs="hvc1"');
        }
        this.play(this.use4k && this.item.src.H2654k ? '4k' : '1080');
    };
    Panorama.prototype.play = function (quality) {
        if (this.closed || this.local) return;
        var self = this, generation = ++this.generation, video = this.video;
        this.quality = quality;
        this.lastTime = -1;
        this.lastProgress = Date.now();
        this.html.attr('data-aerial', this.item.id).attr('data-quality', quality).attr('data-mode', 'loading');
        video.onerror = function () { if (generation === self.generation) self.error(); };
        video.onplaying = function () {
            if (!self.closed && !self.local && generation === self.generation) self.html.attr('data-mode', 'aerial');
        };
        // No short timer or duration cap: select another country/place only at the real end.
        video.onended = function () {
            if (self.closed || self.local || generation !== self.generation) return;
            self.failures = 0;
            self.next();
        };
        video.src = root + 'aerial/' + encodeURIComponent(this.item.id) + '/' + quality + '.mov';
        try {
            video.load();
            var playing = video.play();
            if (playing && playing['catch']) playing['catch'](function () {
                if (generation === self.generation) self.error();
            });
        } catch (e) { if (generation === self.generation) this.error(); }
    };
    Panorama.prototype.error = function () {
        if (this.closed || this.local) return;
        if (this.quality === '4k') {
            this.use4k = false;
            return this.play('1080');
        }
        if (++this.failures >= 3) return this.fallback();
        this.next();
    };
    Panorama.prototype.tick = function () {
        if (this.closed || this.local) return;
        updateClock.call(this);
        if (!this.video) return;
        if (this.video.currentTime > 0 && this.lastTime !== this.video.currentTime) {
            this.lastTime = this.video.currentTime;
            this.lastProgress = Date.now();
            var points = this.item.pointsOfInterest || {}, selected = -1, text;
            for (var time in points) {
                var number = Number(time);
                if (number <= this.video.currentTime && number >= selected && typeof points[time] === 'string') { selected = number; text = points[time]; }
            }
            if (text) this.place.text(String(this.item.accessibilityLabel || '') + ' — ' + text.slice(0, 200));
        }
        if (this.video.error || Date.now() - this.lastProgress >= aerialLimit) this.error();
    };
    Panorama.prototype.release = function () {
        this.generation++;
        clearInterval(this.timer);
        if (this.request) {
            this.request.onload = this.request.onerror = this.request.ontimeout = null;
            try { this.request.abort(); } catch (e) {}
            this.request = null;
        }
        releaseVideo(this.video);
        this.video = null;
    };
    Panorama.prototype.fallback = function () {
        if (this.closed || this.local) return;
        this.release();
        this.html.empty().attr('data-mode', 'fallback');
        this.local = new Local();
        this.local.create();
        this.html.append(this.local.render());
    };
    Panorama.prototype.render = function () { return this.html; };
    Panorama.prototype.destroy = function () {
        this.closed = true;
        this.release();
        if (this.local) this.local.destroy();
        this.html.remove();
    };

    // Keep an explicit custom CUB choice, but never wait indefinitely for it.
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
                this.child.create();
                // A synchronous play failure may already have selected the fallback.
                if (this.local) return;
                this.html.append(this.child.render());
                // A cached v1 guard can already have selected its old gradient
                // fallback. Replace only this newly-created child, not an active saver.
                if (this.html.find('.lampac-idle').length) return this.fallback(false);
                this.timer = setInterval(function () {
                    if (self.html.find('.lampac-idle').length) return self.fallback(false);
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

    manager.class_list.lampac_footage = Local;
    manager.class_list.lampac_offline = Local;
    // Older profiles/explicit calls still resolve, but never play idle-v1.mp4.
    manager.class_list.lampac_local = Local;
    manager.class_list.aerial = Panorama;
    ['cub'].forEach(function (kind) {
        if (manager.class_list[kind]) manager.class_list[kind] = guarded(manager.class_list[kind], kind);
    });
    var selected = Lampa.Storage.get('screensaver_type', '');
    if (selected === 'lampac_local' || selected === 'lampac_footage' || selected === 'cub' &&
        Lampa.Storage.get('screensaver_fixed', false) && !Lampa.Storage.get('cub_screensaver', '')) {
        Lampa.Storage.set('screensaver_type', 'aerial');
    }
    var language = Lampa.Storage.get('language', 'ru');
    Lampa.Params.select('screensaver_type', {
        nature: '#{settings_param_screensaver_nature}', chrome: 'ChromeCast', cub: 'CUB', aerial: 'Aerial',
        lampac_offline: language === 'uk' ? 'Без інтернету (локальні відео)' : language === 'ru' ? 'Без интернета (локальные видео)' : 'Offline (local videos)'
    }, 'aerial');
    window.lampacScreensaver = { version: 3, catalogUrl: root ? root + 'aerial-catalog.json' : '', localUrl: localUrls[0] || '', localUrls: localUrls, posterUrl: posterUrl };
})();
