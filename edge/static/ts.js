(function () {
    'use strict';

    // В нативных приложениях сохраняем штатный адрес и авторизацию TorrServer.
    if (location.protocol !== 'http:' && location.protocol !== 'https:') return;

    var unic_id = Lampa.Storage.get('lampac_unic_id', '');
    if (!unic_id) {
        unic_id = Lampa.Utils.uid(8).toLowerCase();
        Lampa.Storage.set('lampac_unic_id', unic_id);
    }

    // Адрес берём из текущего origin — ничего не зашито, работает на любом домене.
    Lampa.Storage.set('torrserver_url', location.host + '/ts');

    // Собственную авторизацию TorrServer на клиенте НЕ включаем: Lampac подставляет
    // учётные данные сам. Если её включить, Lampa начнёт слать свой заголовок
    // Authorization на /ts/*, он затрёт пароль входа на сайт, прокси ответит 401 —
    // и браузер будет бесконечно спрашивать пароль.
    Lampa.Storage.set('torrserver_auth', false);
    Lampa.Storage.set('torrserver_login', '');
    Lampa.Storage.set('torrserver_password', '');
})();

/* ------------------------------------------------------------------
   Файлы торрента: плейлист для внешнего плеера, полное скачивание
   видео на устройство и просмотр в браузере. Меню открывается до
   штатной проверки Android, которая иначе предлагает установить APK.
   /openin выдаёт плейлист, /torrent-download — настоящий .torrent,
   /film-download — исходный файл потоком,
   без загрузки всего фильма в память браузера.
   ------------------------------------------------------------------ */
(function () {
    'use strict';

    var PARAM = 'open_in_external';
    var playingInBrowser = false;

    if (!window.Lampa || !Lampa.Player || !Lampa.Player.listener || window.lampacTorrentActions) return;

    try {
        Lampa.SettingsApi.addParam({
            component: 'player',
            param: { name: PARAM, type: 'trigger', 'default': true },
            field: {
                name: 'Действия с файлами торрента',
                description: 'Плейлист для VLC, торрент-файл, скачивание видео или просмотр в браузере'
            }
        });
    } catch (e) {}

    function enabled() {
        try {
            var v = Lampa.Storage.field(PARAM);
            return !(v === false || v === 'false');
        } catch (e) { return true; }
    }

    function stream(data) {
        try {
            var url = new URL(data.url, location.href);
            if (url.origin !== location.origin || !/^\/ts\/stream\//.test(url.pathname)) return null;
            var hash = url.searchParams.get('link');
            var index = url.searchParams.get('index');
            if (!/^[a-f0-9]{40}$/i.test(hash || '') || !/^[1-9][0-9]*$/.test(index || '')) return null;
            url.searchParams.delete('preload');
            url.searchParams.delete('stat');
            url.searchParams.delete('m3u');
            url.searchParams.set('play', '');
            var filename = String(data.path || decodeURIComponent(url.pathname.split('/').pop()) || 'video.mkv')
                .split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f]/g, '').slice(0, 180);
            return { url: url.href, hash: hash, index: index, filename: filename || 'video.mkv' };
        } catch (e) { return null; }
    }

    function save(url, filename) {
        var a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        setTimeout(function () { try { a.remove(); } catch (e) {} }, 5000);
    }

    function openExternal(data) {
        var file = stream(data);
        if (!file) return;
        var title = String(data.title || file.filename).replace(/[\r\n]+/g, ' ').slice(0, 120);
        save('/openin?u=' + encodeURIComponent(file.url) + '&title=' + encodeURIComponent(title), 'lampa.m3u');
        var ios = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
            (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
        Lampa.Noty.show(ios ? 'Сохраните плейлист в «Файлы», затем откройте через «Поделиться» → VLC' :
            'Откройте скачанный lampa.m3u в VLC или другом внешнем плеере', { time: 10000 });
    }

    function download(data) {
        var file = stream(data);
        if (!file) return;
        save('/film-download/' + encodeURIComponent(file.filename) + '?hash=' + file.hash + '&index=' + file.index, file.filename);
        Lampa.Noty.show('Скачивание видео передано браузеру. Дождитесь завершения в разделе загрузок', { time: 10000 });
    }

    function downloadTorrent(data) {
        var file = stream(data);
        if (!file) return;
        var filename = file.filename.replace(/\.[^.]+$/, '') + '.torrent';
        var url = '/torrent-download/' + encodeURIComponent(filename) + '?hash=' + file.hash;
        Lampa.Noty.show('Подготавливаем .torrent для скачивания', { time: 3000 });
        fetch(url, { credentials: 'same-origin' }).then(function (response) {
            if (!response.ok || !/application\/x-bittorrent/i.test(response.headers.get('Content-Type') || '')) {
                throw new Error('Torrent metadata unavailable');
            }
            return response.blob();
        }).then(function (blob) {
            var downloadUrl = URL.createObjectURL(blob);
            save(downloadUrl, filename);
            setTimeout(function () { URL.revokeObjectURL(downloadUrl); }, 60000);
            Lampa.Noty.show('Откройте .torrent в торрент-клиенте для полной загрузки. Файл содержит всю раздачу', { time: 10000 });
        }).catch(function () {
            Lampa.Noty.show('Не удалось получить .torrent. Откройте список файлов раздачи и повторите попытку', { time: 10000 });
        });
    }

    function playInBrowser(data) {
        var file = stream(data);
        if (!file) return;
        var playable = {};
        Object.keys(data).forEach(function (key) { playable[key] = data[key]; });
        playable.url = file.url;
        playingInBrowser = true;
        try {
            Lampa.Player.runas('lampa');
            Lampa.Player.play(playable);
            if (data.playlist) Lampa.Player.playlist(data.playlist);
            Lampa.Player.callback(function () { Lampa.Controller.toggle('modal'); });
        } finally { playingInBrowser = false; }
    }

    function showActions(data) {
        if (!stream(data)) return;
        var controller = Lampa.Controller.enabled().name;
        Lampa.Select.show({
            title: 'Файл торрента',
            items: [
                { title: 'Скачать плейлист для VLC (.m3u)', subtitle: 'Windows, Android, iPhone и iPad', action: 'playlist' },
                { title: 'Скачать фильм целиком', subtitle: 'Исходный .mkv/.mp4 на устройство. Нужно место под весь файл', action: 'download' },
                { title: 'Скачать .torrent', subtitle: 'Вся раздача для полной загрузки в торрент-клиенте', action: 'torrent' },
                { title: 'Смотреть в браузере', subtitle: 'Поддержка звука и видео зависит от браузера', action: 'browser' }
            ],
            onBack: function () { Lampa.Controller.toggle(controller); },
            onSelect: function (item) {
                Lampa.Controller.toggle(controller);
                if (item.action === 'playlist') openExternal(data);
                else if (item.action === 'download') download(data);
                else if (item.action === 'torrent') downloadTorrent(data);
                else if (item.action === 'browser') playInBrowser(data);
            }
        });
    }

    // API используется также проверками и не содержит токен доступа к потоку.
    window.lampacTorrentActions = { stream: stream, show: showActions, download: download, torrent: downloadTorrent, playlist: openExternal };

    Lampa.Listener.follow('torrent_file', function (e) {
        if (!e || e.type !== 'render' || !e.item || !e.element || !stream(e.element)) return;
        e.item.off('hover:enter').on('hover:enter', function () {
            if (e.params && e.params.movie && e.params.movie.id) Lampa.Favorite.add('history', e.params.movie, 100);
            if (enabled()) showActions(e.element);
            else playInBrowser(e.element);
        });
    });

    // Резерв для расширений, запускающих Player напрямую, минуя список файлов.
    Lampa.Player.listener.follow('create', function (e) {
        try {
            if (playingInBrowser || !enabled()) return;
            if (!e || !e.data || !stream(e.data)) return;
            e.abort();
            setTimeout(function () { showActions(e.data); }, 0);
        } catch (err) {}
    });
})();

/* ------------------------------------------------------------------
   Заставка при простое в браузере.

   По умолчанию Lampa ставит тип Aerial — ролики Apple с sylvan.apple.com.
   В браузере они не работают НИКОГДА, по двум независимым причинам:
     1) Lampa строит адрес как .replace('https:', 'http:') — на https-странице
        браузер блокирует это как смешанный контент, запрос даже не уходит;
     2) сами файлы — настоящий QuickTime (ftyp 'qt  '), а не MP4. Chromium
        такой контейнер не проигрывает: <video> отдаёт ошибку 4
        (MEDIA_ERR_SRC_NOT_SUPPORTED) даже по https.
   На телевизоре ни то, ни другое не мешает, поэтому там заставка работает.

   Переводим на тип CUB: это обычный mp4 (ftyp isom, 1920x1080), проверено —
   проигрывается. Делается ОДИН раз: если потом выбрать Aerial вручную
   в Прочее -> Скринсейвер -> Тип заставки, выбор сохранится.
   ------------------------------------------------------------------ */
(function () {
    'use strict';
    try {
        if (location.protocol !== 'https:') return;            // телевизор не трогаем
        if (Lampa.Storage.get('screensaver_fixed', '')) return; // уже переключали
        Lampa.Storage.set('screensaver_fixed', '1');
        if (Lampa.Storage.get('screensaver_type', 'aerial') === 'aerial') {
            Lampa.Storage.set('screensaver_type', 'cub');
        }
    } catch (e) {}
})();
