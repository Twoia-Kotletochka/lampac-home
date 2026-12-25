'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../../lampac-docker/plugins/dlna-library.js'), 'utf8');

// Exercise the complete plugin's ready hooks, with the same delayed title-based
// ordering used by Lampa's Menu Editor (not a platform-specific CSS workaround).
function client({ saved, ready = true, observer = true, protocol = 'http:', platform = 'browser' } = {}) {
    const storage = {
        lampac_unic_id: 'existing-test-client', menu_sort: saved || [],
        menu_hide: ['Избранное'], history: { movie: 123, time: 87 },
        plugins: [{ url: 'keep-other-plugin.js' }], player: 'native'
    };
    const untouched = JSON.stringify(Object.fromEntries(Object.entries(storage).filter(([key]) => key !== 'menu_sort')));
    const writes = [], listeners = {}, observers = [], intervals = [], activities = [];
    let pending = false, mutations = 0;
    function node(name, action) { return { name, action, events: {}, parentNode: null }; }
    const list = {
        children: [],
        get firstChild() { return this.children[0] || null; },
        insertBefore(item, before) {
            assert.equal(before === null || this.children.includes(before), true);
            if (item === before) return item;
            if (item.parentNode) item.parentNode.children.splice(item.parentNode.children.indexOf(item), 1);
            const index = before ? this.children.indexOf(before) : this.children.length;
            this.children.splice(index, 0, item);
            item.parentNode = this;
            mutations++;
            pending = true;
            return item;
        }
    };
    ['Главная', 'Избранное', 'Фильмы', 'Сериалы', 'SISI'].forEach(name => list.insertBefore(node(name, name), null));
    const secondary = [node('Настройки', 'settings'), node('О программе', 'about')];
    const context = {
        console, location: { protocol }, navigator: { userAgent: platform }, appready: ready,
        document: {
            querySelector(selector) {
                if (selector === '.menu .menu__list') return list;
                if (selector === '.menu .menu__list [data-action="lampac_dlna"]') {
                    return list.children.find(item => item.action === 'lampac_dlna') || null;
                }
                throw new Error('Unexpected selector: ' + selector);
            }
        },
        setInterval: (callback, delay) => { intervals.push({ callback, delay }); },
        Lampa: {
            Storage: {
                get: (key, fallback) => key in storage ? JSON.parse(JSON.stringify(storage[key])) : JSON.parse(fallback || 'null'),
                set: (key, value) => { writes.push(key); storage[key] = JSON.parse(JSON.stringify(value)); }
            },
            Template: { add() {}, get: () => '<style></style>' }, Component: { add() {} },
            Player: {}, Manifest: { app_digital: 0 },
            Listener: { follow: (name, callback) => { (listeners[name] ||= []).push(callback); } },
            Activity: { push: activity => activities.push(activity) }
        },
        $(html) {
            if (html === 'body') return { append() {} };
            assert.ok(html.startsWith('<li '));
            const item = node('DLNA', html.match(/data-action="([^"]+)"/)[1]);
            return {
                0: item,
                attr(name, value) { assert.equal(name, 'data-action'); item.action = value; return this; },
                on(name, callback) { item.events[name] = callback; return this; }
            };
        }
    };
    if (observer) context.MutationObserver = class {
        constructor(callback) { this.callback = callback; observers.push(this); }
        observe(target, options) { assert.equal(target, list); assert.equal(options.childList, true); }
    };
    context.window = context;
    vm.createContext(context);
    vm.runInContext(source, context);
    function emitReady() { context.appready = true; (listeners.app || []).forEach(callback => callback({ type: 'ready' })); }
    function flush() {
        let cycles = 0;
        while (pending && observer) {
            assert.ok(++cycles < 10, 'Pinning must settle without a mutation loop');
            pending = false;
            observers.forEach(item => item.callback([]));
        }
    }
    function editorUpdate() {
        // Editor.observe first adds newly discovered names to saved menu_sort.
        const order = storage.menu_sort.slice();
        list.children.forEach(item => { if (!order.includes(item.name)) order.push(item.name); });
        context.Lampa.Storage.set('menu_sort', order);
        // Editor.order then appends every matching entry in saved order.
        order.forEach(name => list.children.filter(item => item.name.includes(name)).forEach(item => list.insertBefore(item, null)));
        flush();
    }
    function checkUntouched() {
        assert.equal(JSON.stringify(Object.fromEntries(Object.entries(storage).filter(([key]) => key !== 'menu_sort'))), untouched);
        assert.deepEqual([...new Set(writes)], ['menu_sort']);
        assert.deepEqual(secondary.map(item => item.name), ['Настройки', 'О программе']);
    }
    return {
        context, list, storage, writes, activities, observers, intervals, emitReady, flush, editorUpdate, checkUntouched,
        names: () => list.children.map(item => item.name),
        prepend(name) { list.insertBefore(node(name, name), list.firstChild); },
        mutationCount: () => mutations
    };
}

for (const [platform, protocol] of [
    ['Windows Chrome', 'http:'], ['Windows Edge', 'https:'], ['iPad Safari', 'https:'],
    ['macOS Safari', 'http:'], ['Tizen TV', 'file:'], ['webOS TV', 'file:'], ['Android TV', 'file:']
]) {
    for (const ready of [true, false]) {
        for (const saved of [
            [], ['Сериалы', 'Главная', 'DLNA', 'SISI', 'Фильмы', 'Избранное'],
            ['Сериалы', 'Главная', 'SISI', 'Фильмы', 'Избранное', 'DLNA'],
            ['Сериалы', 'Главная', 'SISI', 'Фильмы', 'Избранное'],
            ['Missing extension', 'Сериалы', 'DLNA', 'Главная', 'DLNA', 'SISI', 'Фильмы', 'Избранное']
        ]) {
            const c = client({ saved, ready, platform, protocol });
            if (!ready) assert.ok(!c.names().includes('DLNA'), 'Wait for app readiness');
            c.emitReady(); c.flush(); c.editorUpdate();
            assert.equal(c.names()[0], 'DLNA', platform + ': DLNA first after delayed editor sort');
            assert.deepEqual(c.storage.menu_sort.filter(name => name !== 'DLNA').slice(0, saved.filter(name => name !== 'DLNA').length),
                saved.filter(name => name !== 'DLNA'), 'Retain all other saved entries, including missing plugins');
            const orderBefore = c.names().filter(name => name !== 'DLNA');
            c.prepend('Late extension'); c.flush(); c.editorUpdate();
            assert.equal(c.names()[0], 'DLNA', 'Late plugins cannot displace DLNA');
            assert.deepEqual(c.names().filter(name => name !== 'DLNA' && name !== 'Late extension'), orderBefore);
            // A legacy profile restored later is also repaired without resetting it.
            c.storage.menu_sort = ['Сериалы', 'DLNA', 'Главная', 'SISI', 'Фильмы', 'Избранное', 'Late extension'];
            c.editorUpdate();
            assert.equal(c.names()[0], 'DLNA');
            assert.deepEqual(c.storage.menu_sort, ['DLNA', 'Сериалы', 'Главная', 'SISI', 'Фильмы', 'Избранное', 'Late extension']);
            const changes = c.mutationCount();
            c.flush();
            assert.equal(c.mutationCount(), changes, 'Stable menu produces no further DOM work');
            c.emitReady(); vm.runInContext(source, c.context); c.flush();
            assert.equal(c.names().filter(name => name === 'DLNA').length, 1, 'Repeated ready and script loads are idempotent');
            assert.equal(c.observers.length, 1);
            const dlna = c.list.children[0];
            assert.equal(dlna.action, 'lampac_dlna', 'Do not collide with the SISI action');
            dlna.events['hover:enter']();
            assert.equal(c.activities.at(-1).component, 'lampac_dnla', 'Retain the DLNA navigation action');
            c.checkUntouched();
        }
    }
}

const oldTv = client({ observer: false, protocol: 'file:', saved: ['Сериалы', 'DLNA', 'Главная'] });
oldTv.prepend('Late TV extension');
assert.equal(oldTv.intervals.length, 1);
oldTv.intervals[0].callback();
assert.equal(oldTv.names()[0], 'DLNA', 'Old TV engine fallback does not need MutationObserver');
oldTv.checkUntouched();

console.log('PASS: DLNA first across browser/TV/file profiles, old saved orders, delayed editor sorting, late plugins, idempotent startup, old-TV fallback and unrelated settings/history isolation');
