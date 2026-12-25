# Aerial: передача оригинального видео

`AerialProxy.cs` обслуживает только известные ролики из локального
`/screensaver/aerial-catalog.json`. Формат маршрута:
`/screensaver/aerial/{catalog-id}/{1080|4k}.mov`.
Клиент не задаёт upstream URL. Разрешены только HTTPS-файлы на
`sylvan.apple.com` с фиксированными каталогами и расширением MOV;
редиректы, пользовательские URL, query-параметры и multipart Range не принимаются.

Видео передаётся потоком, без перекодирования и записи целого ролика на диск.
Сохраняются HEAD, одиночный/suffix Range, If-Range, длина, ETag и Content-Range.
Допускаются GET/HEAD/OPTIONS, приём — только с локального socket peer
(доменный Caddy по-прежнему выполняет свою аутентификацию).
Одновременно не более восьми передач, ограничены ожидание и срок запроса.

## TLS

Сертификат `sylvan.apple.com` использует Apple Server Authentication CA,
цепочка которого заканчивается Apple Root CA. Эта CA отсутствует в обычном
хранилище Debian/Android. TLS **не отключён**: отдельный HttpClient проверяет
имя сервера, срок, цепочку, EKU serverAuth и отзыв сертификата.

Публичный корневой сертификат получен по обычному проверенному HTTPS:

- Apple PKI: https://www.apple.com/certificateauthority/
- DER: https://www.apple.com/appleca/AppleIncRootCertificate.cer
- В репозитории: `apple-root-ca.pem` (PEM-кодирование того же сертификата).
- SHA-256: `B0B1730ECBC7FF4505142C49F1295E6EDA6BCAED7E2C68C5BE91B5A11001F024`.

Проверяется именно этот fingerprint. CA добавлена только в CustomTrustStore
этого клиента, не в системное хранилище, браузеры или остальные подключения
Lampac. Нет callback, принимающего неверный сертификат. Смена цепочки Apple
должна проходить обычную проверку, а не автоматическое ослабление TLS.

## Каталог и права

Источник метаданных — тот же, что использует встроенный Aerial Lampa:
https://raw.githubusercontent.com/OrangeJedi/Aerial/master/videos.json .
Снимок содержит 71 cityscape/landscape с H.264 1080p и, где доступно, HEVC 4K;
сцены под водой и из космоса не включены. Полные оригиналы не обрезаются.
Права на видео принадлежат их правообладателям; это не CC0-ассеты локального
резервного режима. В Git находятся метаданные и ссылки, не копии роликов Apple.

Для длинных Aerial требуется интернет на сервере. Локальный резерв работает
без внешнего интернета. Проверка транспорта:

~~~sh
LAMPAC_TEST_LAN=http://127.0.0.1:9118 node edge/tests/aerial-proxy.integration.cjs
bash edge/tests/playback-report.test.sh
~~~

Проверки не загружают весь ролик: читаются небольшие диапазоны и заголовки.
