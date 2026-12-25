import argparse
import json
import os
from pathlib import Path
import re
import stat
import tempfile
from urllib.parse import urlsplit

AD_RE = re.compile(r'iptv\.org\.ua|tva\.in\.ua|tva\.org\.ua|mater\.com|fas-tv|ревиз|reviz|💰|👍|\*in-ua|\*org\*ua', re.I)

def parse(path, drop_radio=False, drop_ads=False):
    text = Path(path).read_text(encoding="utf-8-sig").replace("\r", "")
    if not re.match(r"#EXTM3U(?:\s|$)", text.lstrip()):
        raise ValueError(f"{path}: expected a nonempty EXT M3U playlist")
    lines = text.split("\n")
    out, cur = [], None
    for line in lines:
        line = line.strip()
        if line.startswith("#EXTINF"):
            if cur is not None or "," not in line or not re.match(r"#EXTINF:[+-]?\d+(?:\.\d+)?(?:\s|,)", line):
                raise ValueError(f"{path}: incomplete channel entry")
            name = line[line.rfind(",") + 1:].strip()
            if not name:
                raise ValueError(f"{path}: empty channel title")
            m = re.search(r'tvg-logo="([^"]*)"', line)
            logo = m.group(1) if m else ""
            g = re.search(r'group-title="([^"]*)"', line)
            group = g.group(1) if g else ""
            cur = {"title": name, "img": logo, "group": group}
        elif line and not line.startswith("#"):
            if cur is None:
                raise ValueError(f"{path}: stream URL without channel metadata")
            parsed = urlsplit(line)
            if parsed.scheme.lower() not in {"http", "https", "rtmp", "rtmps", "rtsp", "rtp", "udp"} or not parsed.netloc or re.search(r"\s", line):
                raise ValueError(f"{path}: invalid stream URL")
            cur["url"] = line
            bad = False
            if drop_ads and (AD_RE.search(cur["title"]) or AD_RE.search(cur.get("group", ""))):
                bad = True
            if drop_radio and cur.get("group", "").upper().find("РАДІО") >= 0:
                bad = True
            if cur["title"] and not bad:
                out.append(cur)
            cur = None
    if cur is not None:
        raise ValueError(f"{path}: final channel has no stream URL")
    # дедуп по title+url
    seen, uniq = set(), []
    for c in out:
        k = c["title"] + "|" + c["url"]
        if k in seen:
            continue
        seen.add(k)
        uniq.append(c)
    uniq.sort(key=lambda c: c["title"].lower())
    if not uniq:
        raise ValueError(f"{path}: no usable channels; keeping the previous plugin")
    return uniq

PLUGIN = r'''(function () {
    'use strict';

    var LISTS = __LISTS__;

    function playChannels(channels, index) {
        var playlist = channels.map(function (c) {
            return { title: c.title, url: c.url, img: c.img, need_check_live_stream: true, iptv: true };
        });
        try { Lampa.Player.runas(Lampa.Storage.field('player_iptv')); } catch (e) {}
        Lampa.Player.play(playlist[index]);
        Lampa.Player.playlist(playlist);
    }

    function open(list) {
        var channels = list.channels;
        var items = channels.map(function (c, i) {
            return { title: c.title, subtitle: c.group || '', idx: i };
        });
        Lampa.Select.show({
            title: list.name + ' (' + channels.length + ')',
            items: items,
            onBack: function () { Lampa.Controller.toggle('menu'); },
            onSelect: function (item) { playChannels(channels, item.idx); }
        });
    }

    function addMenu() {
        if (!window.$ || !$('.menu .menu__list').length) return false;
        var icon = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="2" y="4" width="20" height="13" rx="2" stroke="currentColor" stroke-width="2"/><path d="M8 20h8M12 17v3" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
        LISTS.forEach(function (list, li) {
            var action = 'uatv' + li;
            if ($('.menu .menu__list [data-action="' + action + '"]').length) return;
            var item = $('<li class="menu__item selector" data-action="' + action + '"><div class="menu__ico">' + icon + '</div><div class="menu__text">' + list.name + '</div></li>');
            item.on('hover:enter', function () { open(list); });
            $('.menu .menu__list').eq(0).append(item);
        });
        return true;
    }

    function start() {
        if (addMenu()) return;
        var tries = 0;
        var t = setInterval(function () {
            tries++;
            if (addMenu() || tries > 40) clearInterval(t);
        }, 500);
    }

    if (window.appready) start();
    else if (window.Lampa && Lampa.Listener) Lampa.Listener.follow('app', function (e) { if (e.type === 'ready') start(); });
    else start();
})();
'''

def main():
    parser = argparse.ArgumentParser(description="Publish UATV only after validating both playlists")
    parser.add_argument("--source", required=True)
    parser.add_argument("--extra-source", required=True)
    parser.add_argument("--output", type=Path, default=Path(__file__).resolve().parent / "plugins" / "uatv.js")
    args = parser.parse_args()

    list1 = parse(args.source)
    list2 = parse(args.extra_source, drop_radio=True, drop_ads=True)
    lists = [{"name": "Украïна ТВ", "channels": list1}, {"name": "Украïна ТВ+", "channels": list2}]
    plugin = PLUGIN.replace("__LISTS__", json.dumps(lists, ensure_ascii=False))

    # Same-directory rename is atomic: a reader sees either the complete old
    # plugin or the complete new one, never a truncated JavaScript response.
    output = args.output
    mode = stat.S_IMODE(output.stat().st_mode) if output.exists() else 0o644
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=output.parent, prefix=".uatv-", suffix=".tmp", delete=False) as stream:
            temporary = Path(stream.name)
            stream.write(plugin)
            stream.flush()
            os.fsync(stream.fileno())
            os.fchmod(stream.fileno(), mode)
        os.replace(temporary, output)
        temporary = None
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
    print("list1 (iptv-org):", len(list1), "| list2 (aggregator):", len(list2), "-> size:", len(plugin))


if __name__ == "__main__":
    main()
