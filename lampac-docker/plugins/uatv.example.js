(function () {
    'use strict';

    // install.sh copies this placeholder only if no generated playlist exists.
    // The real list is generated locally and is deliberately excluded from Git.
    function addMenu() {
        if (!window.Lampa || !window.$ || !$('.menu .menu__list').length) return false;
        ['Україна ТВ', 'Україна ТВ+'].forEach(function (title, index) {
            var action = 'uatv' + index;
            if ($('.menu .menu__list [data-action="' + action + '"]').length) return;
            var item = $('<li class="menu__item selector" data-action="' + action + '"><div class="menu__text"></div></li>');
            item.find('.menu__text').text(title);
            item.on('hover:enter', function () {
                Lampa.Noty.show('IPTV ещё не загружено. На сервере выполните: bash lampac-docker/refresh_uatv.sh');
            });
            $('.menu .menu__list').eq(0).append(item);
        });
        return true;
    }

    function start() {
        if (addMenu()) return;
        var attempts = 0;
        var timer = setInterval(function () {
            if (addMenu() || ++attempts >= 40) clearInterval(timer);
        }, 500);
    }

    if (window.appready) start();
    else if (window.Lampa && Lampa.Listener) {
        Lampa.Listener.follow('app', function (event) { if (event.type === 'ready') start(); });
    } else start();
})();
