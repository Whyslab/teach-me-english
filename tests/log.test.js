// Журнал сервера (log.js), наблюдение (monitor.js), чистка кеша озвучки
// и журнал браузера (js/log.js, js/logview-core.js).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DB = path.join(os.tmpdir(), `tme-test-log-${process.pid}.db`);
const LOG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tme-log-'));
const TTS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tme-tts-log-'));
process.env.NODE_ENV = 'test';
process.env.DATABASE_PATH = DB;
process.env.LLM_DISABLED = '1';
process.env.LOG_DIR = LOG_DIR;
process.env.TTS_CACHE_DIR = TTS_DIR;
process.env.PIPER_BIN = path.join(TTS_DIR, 'no-piper');
process.env.BACKUP_DIR = path.join(TTS_DIR, 'no-backups');

const request = require('supertest');
const logm = require('../log.js');
const { log, mark, persisted, recent, health, config, format } = logm;
const monitor = require('../monitor.js');
const { app, whyInvalid } = require('../server.js');
const tts = require('../tts.js');
const ai = require('../ai.js');

const load = (name) => import(path.join(__dirname, '..', 'js', name));

test.after(() => {
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(DB + suffix, { force: true });
    fs.rmSync(LOG_DIR, { recursive: true, force: true });
    fs.rmSync(TTS_DIR, { recursive: true, force: true });
});
test.beforeEach(() => {
    logm._reset();
    monitor.resetHealthCache();
    for (const f of fs.readdirSync(LOG_DIR)) fs.rmSync(path.join(LOG_DIR, f));
});

// ---------------------------------------------------------------------------
// log.js
// ---------------------------------------------------------------------------
test('logging never throws: circular fields, BigInt, junk event — the entry is still written', () => {
    const circ = { a: 1 };
    circ.self = circ;
    const e = log.warn('x.circular', { circ, big: 10n, nothing: undefined, fn: () => 1 });
    assert.ok(e, 'entry returned');
    assert.equal(e.fields.big, '10');
    assert.ok(!('nothing' in e.fields), 'undefined fields are dropped');
    assert.doesNotThrow(() => log.info(undefined, null));
    assert.doesNotThrow(() => log.error({}, 'not an object'));
    assert.equal(logm.counters.writeErrors, 0);
});

test('secrets are never written: key, token, authorization, password', () => {
    const e = log.warn('x.secret', { key: 'sk-123', Authorization: 'Bearer abc', token: 't', password: 'p', word: 'hus' });
    for (const k of ['key', 'Authorization', 'token', 'password']) assert.equal(e.fields[k], '***', k);
    assert.equal(e.fields.word, 'hus');
    assert.doesNotMatch(fs.readFileSync(path.join(LOG_DIR, 'events.jsonl'), 'utf8'), /sk-123|Bearer abc/);
});

test('fields are one line and clipped; an Error gives its message and, for code errors, a short stack', () => {
    const e = log.error('x.long', { text: 'a\nb\tc', huge: 'x'.repeat(5000), err: new TypeError('boom') });
    assert.equal(e.fields.text, 'a b c');
    assert.ok(e.fields.huge.length <= 501);
    assert.equal(e.fields.err, 'boom');
    assert.match(e.fields.stack, /log\.test\.js/);
    const net = Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' });
    assert.ok(!('stack' in log.warn('x.net', { err: net }).fields), 'network errors carry no stack');
    assert.match(format(e), /^x\.long text="a b c" /);
});

test('only warnings and errors are saved to the file; info lives in memory only', () => {
    log.info('x.info', { n: 1 });
    log.debug('x.debug');
    log.warn('x.warn', { n: 2 });
    log.error('x.error', { n: 3 });
    assert.deepStrictEqual(persisted().map(e => e.event), ['x.error', 'x.warn'], 'newest first, warn+ only');
    assert.deepStrictEqual(recent().map(e => e.event), ['x.error', 'x.warn', 'x.info'], 'debug is not kept');
    assert.deepStrictEqual(recent({ minLevel: 'warn' }).map(e => e.event), ['x.error', 'x.warn']);
});

test('the file rotates past its limit and both halves are still read', (t) => {
    const saved = config.fileMax;
    config.fileMax = 2000;
    t.after(() => { config.fileMax = saved; });
    // Разные имена событий: одно имя упёрлось бы в лимит 20 строк в минуту.
    for (let i = 0; i < 60; i++) log.warn(`x.rot${i % 4}`, { i, pad: 'p'.repeat(50) });
    const files = fs.readdirSync(LOG_DIR).sort();
    assert.deepStrictEqual(files, ['events.1.jsonl', 'events.jsonl']);
    for (const f of files) assert.ok(fs.statSync(path.join(LOG_DIR, f)).size < 2000 + 400, `${f} stays near the limit`);
    const got = persisted({ limit: 1000 });
    assert.equal(got[0].fields.i, '59', 'newest first');
    assert.ok(got.length > 10 && got.length < 60, 'older part beyond one rotation is gone');
    assert.deepStrictEqual(persisted({ since: Date.now() + 1000 }), []);
});

test('under systemd a line starts with the syslog priority journald understands', (t) => {
    const saved = { level: config.level, journald: config.journald };
    const out = [];
    const write = process.stderr.write;
    process.stderr.write = (s) => { out.push(String(s)); return true; };
    t.after(() => { Object.assign(config, saved); process.stderr.write = write; });
    Object.assign(config, { level: 'info', journald: true });
    log.warn('x.prio', { a: 1 });
    log.error('x.prio', { a: 2 });
    process.stderr.write = write;
    assert.deepStrictEqual(out, ['<4>x.prio a=1\n', '<3>x.prio a=2\n']);
});

test('mark keeps the last success and failure of a subsystem', () => {
    mark('ai', true, { ms: 10 });
    mark('ai', false, { err: new Error('HTTP 429') });
    assert.equal(health.ai.ok, 1);
    assert.equal(health.ai.fail, 1);
    assert.equal(health.ai.lastError, 'HTTP 429');
    assert.ok(health.ai.lastFail >= health.ai.lastOk);
});

// ---------------------------------------------------------------------------
// monitor.js: запросы, ошибки браузера, состояние
// ---------------------------------------------------------------------------
test('every response carries a request id; API calls are logged with code, time and device', async () => {
    const res = await request(app).get('/api/words').set('User-Agent', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1').expect(200);
    assert.match(res.headers['x-request-id'], /^[0-9a-f]{8}$/);
    // Удачный запрос идёт только в journald (в кольце «Журнала» он был бы шумом).
    assert.ok(!recent().some(x => x.event === 'http' && x.fields.path === '/api/words'), 'not in the page ring');
    const saved = config.level;
    config.level = 'debug';
    const out = [];
    const write = process.stdout.write;
    process.stdout.write = (s) => { out.push(String(s)); return true; };
    let res2;
    try {
        res2 = await request(app).get('/api/words').set('User-Agent', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1').expect(200);
    } finally { process.stdout.write = write; config.level = saved; }
    const line = out.find(l => / http /.test(l) && l.includes('/api/words'));
    assert.ok(line, 'logged to journald');
    assert.ok(line.includes(`rid=${res2.headers['x-request-id']}`) && line.includes('st=200') && line.includes('dev=iPhone'), line);
});

test('request id: an error response is in the page ring with its id', async () => {
    const res = await request(app).post('/api/words/batch').send({ upserts: [{ id: 'x' }] });
    assert.ok(res.status >= 400);
    const e = recent().find(x => x.event === 'http' && x.fields.path === '/api/words/batch');
    assert.ok(e, 'logged');
    assert.equal(e.fields.rid, res.headers['x-request-id']);
    assert.equal(e.level, 'warn');
});

test('a 4xx is a warning with the server error text; a 404 of a static file is not noise', async () => {
    await request(app).post('/api/word/suggest').send({ word: '' }).expect(400);
    const e = persisted().find(x => x.event === 'http');
    assert.equal(e.level, 'warn');
    assert.match(e.fields.err, /слово/);
    await request(app).get('/nope.png').expect(404);
    assert.ok(!recent({ minLevel: 'debug' }).some(x => x.fields.path === '/nope.png'));
});

test('a foreign Host is refused and written down as a security event', async () => {
    await request(app).get('/api/words').set('Host', 'evil.example').expect(421);
    const e = persisted().find(x => x.event === 'security.unknown_host');
    assert.equal(e.fields.host, 'evil.example');
});

test('a rejected sync says which field of which word and keeps it for the Journal page', async () => {
    const bad = { id: 77, original: 'hus', translate: 'дом', tags: [5] };
    const res = await request(app).post('/api/words/batch').send({ upserts: [bad] }).expect(400);
    assert.equal(res.body.field, 'tags');
    assert.equal(res.body.id, 77);
    const e = persisted().find(x => x.event === 'sync.rejected');
    assert.equal(e.fields.why, 'tags');
    assert.equal(e.fields.word, 'hus');
    assert.ok(health.sync.lastFail > 0);
    assert.equal(whyInvalid({ id: 1, original: 'a', translate: 'b' }), '');
    assert.equal(whyInvalid({ id: 'x', original: 'a', translate: 'b' }), 'id');
    assert.equal(whyInvalid(null), 'не объект');
});

test('a successful sync is logged with counts and the ids of deleted words', async () => {
    await request(app).post('/api/words/batch').send({ upserts: [{ id: 5, original: 'bil', translate: 'машина' }] }).expect(200);
    await request(app).post('/api/words/batch').send({ deletes: [5] }).expect(200);
    const e = recent().find(x => x.event === 'sync.batch' && x.fields.deletes === '1');
    assert.equal(e.fields.deleted, '[5]');
});

test('browser errors arrive in the server log as client.* with the device', async () => {
    const entry = { level: 'error', event: 'sync.push_failed', message: 'HTTP 500', stack: 's'.repeat(5000), rid: 'abcdef12', count: 3, ts: Date.now(), ctx: { upserts: 2 } };
    await request(app).post('/api/client-log').set('User-Agent', 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0')
        .send({ entries: [entry] }).expect(200);
    const e = persisted().find(x => x.event === 'client.sync.push_failed');
    assert.equal(e.level, 'error');
    assert.equal(e.fields.dev, 'Firefox-Linux');
    assert.equal(e.fields.msg, 'HTTP 500');
    assert.equal(e.fields.count, '3');
    assert.ok(e.fields.stack.length <= 501, 'stack is clipped');
    assert.equal(e.fields.ctx, '{"upserts":2}');
    assert.ok(health.client.lastFail > 0);
});

test('sendBeacon text/plain body is accepted too', async () => {
    await request(app).post('/api/client-log').set('Content-Type', 'text/plain')
        .send(JSON.stringify({ entries: [{ level: 'warn', event: 'tts.play_failed', message: 'x' }] })).expect(200);
    assert.ok(persisted().some(x => x.event === 'client.tts.play_failed'));
});

test('junk from a browser is refused whole and nothing is logged as client.*', async () => {
    const ok = { level: 'warn', event: 'a.b', message: 'm' };
    for (const body of [
        {}, { entries: [] }, { entries: 'x' },
        { entries: Array(21).fill(ok) },
        { entries: [ok, { ...ok, level: 'fatal' }] },
        { entries: [{ ...ok, event: 'Bad Event!' }] },
        { entries: [{ ...ok, event: 'x'.repeat(41) }] },
        { entries: [null] },
    ]) {
        await request(app).post('/api/client-log').send(body).expect(400);
    }
    await request(app).post('/api/client-log').set('Content-Type', 'text/plain').send('{oops').expect(400);
    assert.ok(!persisted().some(x => x.event.startsWith('client.')));
});

test('deviceOf names the device shortly', () => {
    assert.equal(monitor.deviceOf('Mozilla/5.0 (Linux; Android 15) Chrome/140 Mobile'), 'Android');
    assert.equal(monitor.deviceOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140 Safari/537.36 Edg/140'), 'Edge-Windows');
    assert.equal(monitor.deviceOf('curl/8.10'), 'curl');
    assert.equal(monitor.deviceOf(''), '');
});

test('/api/health tells words, problems of the last day and what needs attention', async () => {
    log.error('x.recent_error');
    mark('ai', false, { err: 'all models failed' });
    const h = (await request(app).get('/api/health').expect(200)).body;
    assert.equal(h.ok, true);
    assert.equal(typeof h.words, 'number');
    assert.equal(h.errors24h, 1);
    assert.ok(h.attention.some(a => /ИИ: последний вызов не удался — all models failed/.test(a)));
    assert.ok(h.attention.some(a => /Бэкапов базы нет|Бэкап/.test(a)) || h.backups === null);
    assert.ok(h.attention.some(a => /Piper/.test(a)), 'no piper in this test');
    assert.equal(h.subsystems.ai.fail, 1);
});

test('/api/logs gives saved problems and recent events, newest first', async () => {
    log.info('x.one');
    log.warn('x.two');
    const body = (await request(app).get('/api/logs?limit=5').expect(200)).body;
    assert.equal(body.problems[0].event, 'x.two');
    assert.ok(body.recent.length <= 5);
    assert.equal(body.recent[0].event, 'x.two');
});

test('AI: each failing model is a warning, success names model and try, total failure is marked', async (t) => {
    const keyFile = path.join(TTS_DIR, 'key');
    fs.writeFileSync(keyFile, 'k');
    const saved = { keyFile: ai.config.keyFile, fetch: ai.deps.fetch };
    t.after(() => { ai.config.keyFile = saved.keyFile; ai.deps.fetch = saved.fetch; process.env.LLM_DISABLED = '1'; });
    delete process.env.LLM_DISABLED;
    ai.config.keyFile = keyFile;
    ai.deps.fetch = async (url, opts) => {
        const model = JSON.parse(opts.body).model;
        if (model === 'bad') return { ok: false, status: 429 };
        return { ok: true, headers: { get: () => null }, json: async () => ({ choices: [{ message: { content: '{"x":1}' } }] }) };
    };
    await ai.ask(['bad', 'good'], 'q', () => true, { op: 'test' });
    const failed = persisted().find(e => e.event === 'ai.model_failed');
    assert.equal(failed.fields.model, 'bad');
    assert.match(failed.fields.err, /429/);
    const ok = recent().find(e => e.event === 'ai.ok');
    assert.equal(ok.fields.model, 'good');
    assert.equal(ok.fields.tries, '2');
    assert.equal(ok.fields.op, 'test');
    await assert.rejects(ai.ask(['bad'], 'q', () => true, { op: 'test2' }));
    assert.ok(persisted().some(e => e.event === 'ai.failed' && e.fields.op === 'test2'));
    assert.match(health.ai.lastError, /test2/);
});

// ---------------------------------------------------------------------------
// Кеш озвучки
// ---------------------------------------------------------------------------
test('the TTS cache is trimmed oldest-first to 80% of the limit; other files are left alone', () => {
    const dir = fs.mkdtempSync(path.join(TTS_DIR, 'cache-'));
    const now = Date.now();
    const kb = Buffer.alloc(1024);
    for (let i = 0; i < 10; i++) {
        const f = path.join(dir, `w${i}.wav`);
        fs.writeFileSync(f, kb);
        const t = new Date(now - (10 - i) * 60_000);   // w0 — самый старый
        fs.utimesSync(f, t, t);
    }
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'keep');
    const oldTmp = path.join(dir, 'x.wav.1.tmp');
    const freshTmp = path.join(dir, 'y.wav.1.tmp');
    fs.writeFileSync(oldTmp, 'x');
    fs.writeFileSync(freshTmp, 'y');
    const hourAgo = new Date(now - 2 * 3600_000);
    fs.utimesSync(oldTmp, hourAgo, hourAgo);

    const r = tts.pruneCache(dir, 5 * 1024, now);
    const left = fs.readdirSync(dir).sort();
    assert.ok(r.bytes <= 5 * 1024 * 0.8, `left ${r.bytes} bytes`);
    assert.deepStrictEqual(left.filter(f => f.endsWith('.wav')), ['w6.wav', 'w7.wav', 'w8.wav', 'w9.wav'], 'newest kept');
    assert.ok(left.includes('notes.txt'));
    assert.ok(left.includes('y.wav.1.tmp'), 'a synthesis in progress is not touched');
    assert.ok(!left.includes('x.wav.1.tmp'), 'stale temp file removed');

    const again = tts.pruneCache(dir, 5 * 1024, now);
    assert.equal(again.removed, 0, 'under the limit nothing is removed');
    assert.deepStrictEqual(tts.pruneCache(path.join(dir, 'missing')), { removed: 0, bytes: 0, kept: 0 });
});

// ---------------------------------------------------------------------------
// js/log.js — журнал браузера
// ---------------------------------------------------------------------------
function memStorage() {
    const m = new Map();
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), map: m };
}

test('client log: the same failure repeated is one entry with a count', async () => {
    const { createLogger } = await load('log.js');
    const L = createLogger({ send: async () => 200, storage: memStorage(), console: null });
    for (let i = 0; i < 5; i++) L.warn('sync.push_failed_offline', new TypeError('Failed to fetch'));
    L.error('sync.push_failed', new Error('HTTP 500'));
    assert.equal(L.pending(), 2);
    const body = JSON.parse(L.beaconBody());
    assert.equal(body.entries[0].count, 5);
    assert.equal(body.entries[0].message, 'TypeError: Failed to fetch');
    assert.equal(L.recent().length, 6, 'the local list keeps every report');
});

test('client log: the queue is capped, survives a reload and is sent in batches', async () => {
    const { createLogger, MAX_QUEUE, BATCH } = await load('log.js');
    const storage = memStorage();
    const L = createLogger({ send: async () => 200, storage, console: null });
    for (let i = 0; i < MAX_QUEUE + 10; i++) L.warn('x.n', `m${i}`);
    assert.equal(L.pending(), MAX_QUEUE);
    const sent = [];
    const L2 = createLogger({ send: async (b) => { sent.push(JSON.parse(b).entries.length); return 200; }, storage, console: null });
    assert.equal(L2.pending(), MAX_QUEUE, 'restored from storage');
    assert.equal(JSON.parse(L2.beaconBody()).entries[0].message, 'm10', 'oldest were dropped');
    while (L2.pending()) await L2.flush();
    assert.deepStrictEqual(sent, [BATCH, BATCH, MAX_QUEUE - 2 * BATCH]);
    assert.equal(JSON.parse(storage.getItem('pendingLogs')).length, 0);
});

test('client log: a failed send keeps the entries and waits before trying again', async () => {
    const { createLogger } = await load('log.js');
    let now = 1_000_000;
    let status = 503;
    let calls = 0;
    const L = createLogger({ send: async () => { calls++; if (status === 0) throw new TypeError('offline'); return status; }, storage: memStorage(), now: () => now, console: null });
    L.error('x.a', 'boom');
    assert.equal(await L.flush(), false);
    assert.equal(L.pending(), 1);
    assert.equal(await L.flush(), false, 'still waiting');
    assert.equal(calls, 1, 'no resend before the pause ends');
    now += 31_000;
    status = 0;
    assert.equal(await L.flush(), false, 'network error keeps it too');
    assert.equal(calls, 2);
    now += 31_000;
    assert.equal(await L.flush(), false, 'pause doubled to 60 s');
    assert.equal(calls, 2);
    status = 200;
    assert.equal(await L.flush({ force: true }), true, 'force ignores the pause');
    assert.equal(L.pending(), 0);
});

test('client log: entries the server refuses (400) are dropped, not retried forever', async () => {
    const { createLogger } = await load('log.js');
    const L = createLogger({ send: async () => 400, storage: memStorage(), console: null });
    L.warn('x.a', 'm');
    assert.equal(await L.flush(), true);
    assert.equal(L.pending(), 0);
});

test('client log: never throws on odd input, bad event names become "unknown"', async () => {
    const { createLogger } = await load('log.js');
    const storage = { getItem: () => '{broken', setItem: () => { throw new Error('QuotaExceededError'); } };
    const L = createLogger({ send: async () => 200, storage, console: null });
    assert.doesNotThrow(() => L.report('fatal', 'Bad Event!', undefined));
    assert.doesNotThrow(() => L.error('x.y', { message: 'obj' }, { ctx: { a: 1 } }));
    const e = JSON.parse(L.beaconBody()).entries;
    assert.equal(e[0].event, 'unknown');
    assert.equal(e[0].level, 'warn');
    assert.equal(e[1].message, 'obj');
    L.dropBeaconed();
    assert.equal(L.pending(), 0);
});

test('client log entries pass the server validation as they are built', async () => {
    const { createLogger } = await load('log.js');
    const L = createLogger({ send: async () => 200, storage: memStorage(), console: null });
    L.error('page.error', new RangeError('x'.repeat(2000)), { rid: 'deadbeef', ctx: { at: 'main.js:1:2' } });
    L.info('lesson.done', '8 слов, 7 верно');
    for (const e of JSON.parse(L.beaconBody()).entries) assert.ok(monitor.cleanClientEntry(e), JSON.stringify(e).slice(0, 80));
});

// ---------------------------------------------------------------------------
// js/logview-core.js — текст для страницы «Журнал»
// ---------------------------------------------------------------------------
test('journal page titles: known events in words, unknown as name and fields', async () => {
    const { titleOf, timeLabel, ago, asText } = await load('logview-core.js');
    assert.equal(titleOf({ event: 'sync.rejected', fields: { word: 'hus', why: 'tags' } }), 'Сервер не принял слово «hus»: поле tags');
    assert.equal(titleOf({ event: 'ai.failed', fields: { op: 'mnemonic', err: 'HTTP 429' } }), 'ИИ: ни одна модель не справилась (mnemonic) — HTTP 429');
    assert.equal(titleOf({ event: 'client.tts.play_failed', fields: { dev: 'iPhone', msg: 'NotSupportedError', count: '3' } }), 'tts.play_failed (iPhone): NotSupportedError ×3');
    assert.equal(titleOf({ event: 'weird', fields: { a: '1', stack: 's', rid: 'r' } }), 'weird · a=1');
    assert.equal(titleOf({ event: 'weird', fields: {} }), 'weird');
    const now = new Date(2026, 11, 13, 20, 0).getTime();
    assert.equal(timeLabel(new Date(2026, 11, 13, 9, 5).getTime(), now), '09:05');
    assert.equal(timeLabel(new Date(2026, 11, 12, 9, 5).getTime(), now), '12.12 09:05');
    assert.equal(ago(0, now), 'никогда');
    assert.equal(ago(now - 3 * 3600_000, now), '3 ч назад');
    const text = asText({ health: { version: 'abc1234', attention: ['Бэкап базы старше двух дней'], errors24h: 1 }, problems: [{ ts: now, level: 'error', event: 'crash', fields: { err: 'x' } }] }, now);
    assert.match(text, /! Бэкап базы старше двух дней/);
    assert.match(text, /ERROR crash/);
});

// ---------------------------------------------------------------------------
// После ревью 13.12: спам не вытесняет журнал, чужие страницы не пишут в него
// ---------------------------------------------------------------------------
test('one event repeated in a loop is written to the file at most 20 times a minute, the rest is counted', () => {
    for (let i = 0; i < 100; i++) log.warn('x.loop', { i });
    log.warn('x.other');
    const saved = persisted({ limit: 1000 });
    assert.equal(saved.filter(e => e.event === 'x.loop').length, 20);
    assert.ok(saved.some(e => e.event === 'x.other'), 'another event still gets through');
    assert.equal(logm.counters.warn, 101, 'all are counted');
});

test('a foreign Host gives one line, not two', async () => {
    await request(app).get('/api/words').set('Host', 'evil.example').expect(421);
    assert.deepStrictEqual(persisted().map(e => e.event), ['security.unknown_host']);
});

test('a page on another site cannot write into the log (Sec-Fetch-Site: cross-site)', async () => {
    const body = JSON.stringify({ entries: [{ level: 'error', event: 'fake', message: 'x' }] });
    await request(app).post('/api/client-log').set('Content-Type', 'text/plain').set('Sec-Fetch-Site', 'cross-site').send(body).expect(403);
    assert.ok(!persisted().some(e => e.event === 'client.fake'));
    await request(app).post('/api/client-log').set('Content-Type', 'text/plain').set('Sec-Fetch-Site', 'same-origin').send(body).expect(200);
});

test('a timestamp that is not a date does not crash the endpoint', async () => {
    await request(app).post('/api/client-log').send({ entries: [{ level: 'warn', event: 'x.ts', message: 'm', ts: 1e20 }] }).expect(200);
});

test('stack paths are shortened to file names', () => {
    assert.equal(logm.shortPaths('at f (/home/bogdan/Projects/x/server.js:12:3)'), 'at f (server.js:12:3)');
    const s = log.error('x.paths', { stack: 'Error: x | at g (/home/bogdan/Projects/x/ai.js:5:1)' });
    assert.equal(s.fields.stack, 'Error: x | at g (ai.js:5:1)', 'a stack given as text too');
    const e = log.error('x.paths', { err: new TypeError('boom') });
    assert.doesNotMatch(e.fields.stack, /\/home\/|\/tmp\//);
});

test('client log: a circular or huge context does not jam the queue; 413 drops the batch', async () => {
    const { createLogger, isNetworkError } = await load('log.js');
    let calls = 0;
    let status = 200;
    const L = createLogger({ send: async () => { calls++; return status; }, storage: memStorage(), console: null });
    const circ = {}; circ.self = circ;
    L.error('x.circ', 'boom', { ctx: circ });
    L.error('x.big', 'boom', { ctx: { s: 'y'.repeat(5000) } });
    assert.equal(await L.flush(), true);
    assert.equal(calls, 1);
    L.warn('x.a', 'm');
    status = 413;
    assert.equal(await L.flush(), true, '413 — not retried');
    assert.equal(isNetworkError(new TypeError('Failed to fetch')), true);
    assert.equal(isNetworkError(new TypeError("Cannot read properties of undefined (reading 'length')")), false);
});

test('/api/health is cached for a few seconds', async () => {
    const a = (await request(app).get('/api/health').expect(200)).body;
    log.error('x.after');
    const b = (await request(app).get('/api/health').expect(200)).body;
    assert.equal(a.errors24h, b.errors24h);
});
