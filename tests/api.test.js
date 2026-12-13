const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Point the server at a throwaway database before importing it.
const DB = path.join(os.tmpdir(), `tme-test-${process.pid}.db`);
process.env.NODE_ENV = 'test';
process.env.DATABASE_PATH = DB;
process.env.LLM_DISABLED = '1';   // без настоящего ИИ-шлюза

// Озвучка: поддельный piper и временный каталог для кеша звука.
const TTS_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tme-tts-'));
const FAKE_MODEL = path.join(TTS_DIR, 'voice.onnx');
fs.writeFileSync(FAKE_MODEL, 'model');
process.env.PIPER_BIN = path.join(__dirname, 'fixtures', 'fake-piper.js');
process.env.PIPER_MODEL = FAKE_MODEL;
process.env.TTS_CACHE_DIR = path.join(TTS_DIR, 'cache');
process.env.FAKE_PIPER_LOG = path.join(TTS_DIR, 'calls.log');

const request = require('supertest');
const { app, db, validateWord, hostAllowed } = require('../server.js');

// Весь словарь целиком — как раньше делал удалённый POST /api/sync: удалить
// лишнее и записать переданное одним пакетом.
async function replaceDeck(words) {
  const ids = (await request(app).get('/api/words').expect(200)).body.map(w => w.id);
  return request(app).post('/api/words/batch')
    .send({ upserts: words, deletes: ids.filter(id => !words.some(w => w.id === id)) }).expect(200);
}

test.after(() => {
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(DB + suffix, { force: true });
  }
  fs.rmSync(TTS_DIR, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Service worker: версия и список кеша подставляются сервером
// ---------------------------------------------------------------------------
test('GET /sw.js precaches every frontend module and carries a content hash', async () => {
  const res = await request(app).get('/sw.js').expect(200);
  assert.doesNotMatch(res.text, /__ASSET_VERSION__|__PRECACHE__/, 'placeholders must be filled');
  assert.match(res.text, /const VERSION\s*=\s*'norsk-[0-9a-f]{12}'/);
  for (const f of fs.readdirSync(path.join(__dirname, '..', 'js')).filter(f => f.endsWith('.js'))) {
    assert.ok(res.text.includes(`"/js/${f}"`), `sw.js does not precache js/${f}`);
  }
  for (const needed of ['"/"', '"/css/app.css"', '"/decks/a1.txt"', '"/manifest.json"']) {
    assert.ok(res.text.includes(needed), `sw.js does not precache ${needed}`);
  }
  assert.ok(!res.text.includes('package.json'), 'js/package.json is not a public file');
  new Function(res.text.replace(/self\.addEventListener/g, '(()=>{})'));  // синтаксис валиден
});

test('every file the service worker precaches is actually served', async () => {
  // Установка SW падает целиком, если хоть один адрес не 200 — тогда новая
  // версия не встанет, и приложение молча останется старым.
  const res = await request(app).get('/sw.js').expect(200);
  const list = JSON.parse(res.text.match(/const STATIC_ASSETS = (\[[\s\S]*?\]);/)[1]);
  assert.ok(list.length > 10);
  for (const url of list) await request(app).get(url).expect(200);
});

test('a foreign Host (DNS rebinding) is refused; own names pass', async () => {
  await request(app).get('/api/words').set('Host', 'evil.example').expect(421);
  await request(app).post('/api/words/batch').set('Host', 'evil.example:3000').send({ deletes: [1] }).expect(421);
  await request(app).get('/api/words').set('Host', 'arch-laptop.tailf50474.ts.net:5443').expect(200);
  for (const h of ['localhost:3000', '127.0.0.1', '[::1]:3000', 'arch-laptop.tailf50474.ts.net']) assert.ok(hostAllowed(h), h);
  for (const h of ['ts.net.evil.example', 'evil-ts.net', '', 'localhost.evil.example']) assert.ok(!hostAllowed(h), h);
});

test('GET /sw.js version is stable between requests', async () => {
  const a = (await request(app).get('/sw.js')).text.match(/norsk-([0-9a-f]{12})/)[1];
  const b = (await request(app).get('/sw.js')).text.match(/norsk-([0-9a-f]{12})/)[1];
  assert.equal(a, b);
});

// ---------------------------------------------------------------------------
// Инкрементальная синхронизация
// ---------------------------------------------------------------------------
test('POST /api/words/batch inserts, updates and deletes individual words', async () => {
  await replaceDeck([
    { id: 501, original: 'hus', translate: 'дом' },
    { id: 502, original: 'bok', translate: 'книга' },
    { id: 503, original: 'katt', translate: 'кот' },
  ]);

  const res = await request(app).post('/api/words/batch').send({
    upserts: [
      { id: 502, original: 'bok', translate: 'книга', level: 3, sm2Reps: 2, history: [{ ts: 1, q: 2, ef: 2.5 }] },
      { id: 504, original: 'hund', translate: 'собака', pos: 'noun', gender: 'm' },
    ],
    deletes: [503],
  }).expect(200);
  assert.deepStrictEqual(res.body, { status: 'success', upserted: 2, deleted: 1 });

  const words = (await request(app).get('/api/words').expect(200)).body;
  const byId = Object.fromEntries(words.map(w => [w.id, w]));
  assert.deepStrictEqual(Object.keys(byId).map(Number).sort(), [501, 502, 504]);
  assert.equal(byId[501].translate, 'дом', 'untouched word stays');
  assert.equal(byId[502].level, 3);
  assert.equal(byId[502].history.length, 1);
  assert.equal(byId[504].gender, 'm');
});

test('broken JSON and an over-large body answer JSON, not an HTML stack trace', async () => {
  const bad = await request(app).post('/api/words/batch').set('Content-Type', 'application/json').send('{bad').expect(400);
  assert.match(bad.headers['content-type'], /application\/json/);
  assert.doesNotMatch(bad.text, /at JSON\.parse|<pre>/);
  const big = await request(app).post('/api/words/batch').set('Content-Type', 'application/json')
    .send(JSON.stringify({ upserts: [{ id: 1, original: 'x', translate: 'y', example: 'a'.repeat(6 * 1024 * 1024) }] })).expect(413);
  assert.match(big.headers['content-type'], /application\/json/);
});

test('junk inside a word is cleaned on write and does not break /api/today', async () => {
  await request(app).post('/api/words/batch').send({
    upserts: [{ id: 601, original: 'sol', translate: 'солнце', example: { a: 1 }, history: [null, 5, { ts: 1000, q: 2 }] }],
  }).expect(200);
  const w = (await request(app).get('/api/words').expect(200)).body.find(x => x.id === 601);
  assert.equal(w.example, '', 'an object is not stored as "[object Object]"');
  assert.deepStrictEqual(w.history.map(h => h.ts), [1000]);
  const today = await request(app).get('/api/today').expect(200);
  assert.equal(typeof today.body.due, 'number');
  // Строка, записанная мусором до чистки на записи, тоже не ломает чтение.
  await new Promise((ok, fail) => db.run(`UPDATE words SET history = '[null, 7, {"ts": 5, "q": 1}]' WHERE id = 601`, e => e ? fail(e) : ok()));
  const old = (await request(app).get('/api/words').expect(200)).body.find(x => x.id === 601);
  assert.deepStrictEqual(old.history.map(h => h.ts), [5]);
  await request(app).get('/api/today').expect(200);
  await request(app).post('/api/words/batch').send({ deletes: [601] }).expect(200);
});

test('POST /api/words/batch is idempotent', async () => {
  const batch = { upserts: [{ id: 601, original: 'sol', translate: 'солнце' }], deletes: [602] };
  await request(app).post('/api/words/batch').send(batch).expect(200);
  await request(app).post('/api/words/batch').send(batch).expect(200);
  const words = (await request(app).get('/api/words').expect(200)).body;
  assert.equal(words.filter(w => w.id === 601).length, 1);
});

test('POST /api/words/batch validates its input', async () => {
  await request(app).post('/api/words/batch').send({ upserts: 'x' }).expect(400);
  await request(app).post('/api/words/batch').send({ upserts: [{ id: 'x', original: 'a', translate: 'b' }] }).expect(400);
  await request(app).post('/api/words/batch').send({ deletes: ['1'] }).expect(400);
  await request(app).post('/api/words/batch').send({}).expect(200);
});

test('POST /api/words/batch accepts a sendBeacon-style request', async () => {
  // sendBeacon шлёт Blob с type application/json — тело то же, что у fetch.
  await request(app).post('/api/words/batch')
    .set('Content-Type', 'application/json')
    .send(JSON.stringify({ upserts: [{ id: 701, original: 'tog', translate: 'поезд' }] }))
    .expect(200);
});

test('a failing batch leaves the database unchanged', async () => {
  const before = (await request(app).get('/api/words').expect(200)).body.length;
  // Невалидное второе слово отклоняет весь пакет — первое тоже не записывается.
  await request(app).post('/api/words/batch')
    .send({ upserts: [{ id: 801, original: 'a', translate: 'b' }, { id: 802, original: 'x'.repeat(101), translate: 'b' }] })
    .expect(400);
  const after = (await request(app).get('/api/words').expect(200)).body.length;
  assert.equal(after, before);
});

// ---------------------------------------------------------------------------
// Озвучка через Piper
// ---------------------------------------------------------------------------
const piperCalls = () => {
  try { return fs.readFileSync(process.env.FAKE_PIPER_LOG, 'utf8').trim().split('\n').filter(Boolean); }
  catch { return []; }
};

test('GET /api/tts/status reports the voice as available', async () => {
  const res = await request(app).get('/api/tts/status').expect(200);
  assert.equal(res.body.available, true);
  assert.equal(res.body.voice, 'voice');
});

test('GET /api/tts synthesizes a wav and caches it', async () => {
  const first = await request(app).get('/api/tts?text=' + encodeURIComponent('et hus')).expect(200);
  assert.match(first.headers['content-type'], /audio\/wav/);
  assert.match(first.headers['cache-control'], /immutable/);
  assert.ok(first.body.toString().includes('FAKE-AUDIO:et hus'));
  const calls = piperCalls().length;

  // Тот же текст с другим регистром и пробелами — из кеша, без нового синтеза.
  await request(app).get('/api/tts?text=' + encodeURIComponent('  Et   hus ')).expect(200);
  assert.equal(piperCalls().length, calls);
});

test('GET /api/tts synthesizes a word only once under concurrent requests', async () => {
  const before = piperCalls().length;
  const url = '/api/tts?text=' + encodeURIComponent('å reise');
  const results = await Promise.all([1, 2, 3, 4].map(() => request(app).get(url)));
  results.forEach(r => assert.equal(r.status, 200));
  assert.equal(piperCalls().length, before + 1);
});

test('GET /api/tts keeps Norwegian letters intact', async () => {
  const res = await request(app).get('/api/tts?text=' + encodeURIComponent('kjøkken, blåbær')).expect(200);
  assert.ok(res.body.toString().includes('kjøkken, blåbær'));
});

test('GET /api/tts rejects empty and over-long text', async () => {
  await request(app).get('/api/tts?text=').expect(400);
  await request(app).get('/api/tts?text=%20%20').expect(400);
  await request(app).get('/api/tts?text=' + 'a'.repeat(201)).expect(400);
});

test('GET /api/tts reports a synthesis failure and caches nothing', async () => {
  await request(app).get('/api/tts?text=FAIL').expect(500);
  const cached = fs.readdirSync(process.env.TTS_CACHE_DIR);
  assert.ok(cached.every(f => f.endsWith('.wav')), 'no temporary files left behind');
  assert.equal(cached.length, 3);
});

test('GET /api/tts answers 503 when Piper is not installed', async () => {
  const saved = process.env.PIPER_BIN;
  process.env.PIPER_BIN = path.join(TTS_DIR, 'no-such-piper');
  try {
    const status = await request(app).get('/api/tts/status').expect(200);
    assert.equal(status.body.available, false);
    assert.deepStrictEqual(status.body.missing, ['piper']);
    const res = await request(app).get('/api/tts?text=hei').expect(503);
    assert.equal(res.body.error, 'tts-unavailable');
  } finally {
    process.env.PIPER_BIN = saved;
  }
});

const word = (over = {}) => ({
  id: 1,
  original: 'katt',
  translate: 'кот',
  ...over,
});

test('validateWord: tags are optional', () => {
  // Regression: the old implementation ended with `w.tags?.every(...)`, which
  // is undefined when tags is absent, so a word with no tags was rejected —
  // and /api/sync validates with .every(), so one such word failed the lot.
  assert.strictEqual(validateWord(word()), true);
});

test('validateWord: an empty tag array is fine', () => {
  assert.strictEqual(validateWord(word({ tags: [] })), true);
});

test('validateWord: string tags are fine', () => {
  assert.strictEqual(validateWord(word({ tags: ['animals', 'a1'] })), true);
});

test('validateWord: non-string tags are rejected', () => {
  assert.strictEqual(validateWord(word({ tags: [42] })), false);
});

test('validateWord: an over-long tag is rejected', () => {
  assert.strictEqual(validateWord(word({ tags: ['x'.repeat(51)] })), false);
});

test('validateWord: tags must be an array', () => {
  assert.strictEqual(validateWord(word({ tags: 'animals' })), false);
});

test('validateWord: a non-numeric id is rejected', () => {
  assert.strictEqual(validateWord(word({ id: '1' })), false);
});

test('validateWord: an over-long original is rejected', () => {
  assert.strictEqual(validateWord(word({ original: 'x'.repeat(101) })), false);
});

test('validateWord: a missing translation is rejected', () => {
  const w = word();
  delete w.translate;
  assert.strictEqual(validateWord(w), false);
});

test('GET /api/words returns an array', async () => {
  const res = await request(app).get('/api/words').expect(200);
  assert.ok(Array.isArray(res.body));
});

test('POST /api/sync is gone: an empty list there can no longer wipe the deck', async () => {
  await replaceDeck([{ id: 1, original: 'katt', translate: 'кот' }]);
  await request(app).post('/api/sync').send([]).expect(404);
  const words = (await request(app).get('/api/words').expect(200)).body;
  assert.deepStrictEqual(words.map(w => w.id), [1]);
});

test('POST /api/words/batch accepts words without tags and rejects a malformed one', async () => {
  // The end-to-end form of the regression above.
  await request(app).post('/api/words/batch').send({ upserts: [{ id: 1, original: 'katt', translate: 'кот' }] }).expect(200);
  await request(app).post('/api/words/batch').send({ upserts: [{ id: 'not-a-number', original: 'katt', translate: 'кот' }] }).expect(400);
});

test('a word round-trips a word', async () => {
  const deck = [
    { id: 10, original: 'rev', translate: 'лиса', level: 2, tags: ['animals'] },
  ];
  await replaceDeck(deck);

  const res = await request(app).get('/api/words').expect(200);
  const saved = res.body.find(w => w.id === 10);
  assert.ok(saved, 'the synced word should come back');
  assert.strictEqual(saved.original, 'rev');
  assert.strictEqual(saved.level, 2);
  assert.deepStrictEqual(saved.tags, ['animals']);
});

test('GET /api/words normalises tags into an array', async () => {
  await replaceDeck([{ id: 11, original: 'ugle', translate: 'сова' }]);

  const res = await request(app).get('/api/words').expect(200);
  const saved = res.body.find(w => w.id === 11);
  assert.deepStrictEqual(saved.tags, [], 'a word with no tags reads back as []');
});

test('GET / serves the app shell', async () => {
  await request(app).get('/').expect(200).expect('Content-Type', /html/);
});

test('GET /sw.js is served as JavaScript and never cached', async () => {
  const res = await request(app).get('/sw.js').expect(200);
  assert.match(res.headers['content-type'], /javascript/);
  assert.match(res.headers['cache-control'], /no-cache|no-store/);
});

test('GET /manifest.json is valid JSON with icons', async () => {
  const res = await request(app).get('/manifest.json').expect(200);
  const manifest = JSON.parse(res.text);
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length > 0);
});

test('GET /favicon.ico returns a real image', async () => {
  // It used to 404: the code asked for favicon.ico while the file on disk was
  // Favicon.ico, and zero bytes at that.
  const res = await request(app).get('/favicon.ico').expect(200);
  assert.match(res.headers['content-type'], /image/);
  assert.ok(res.body.length > 0, 'favicon must not be empty');
});

// ---------------------------------------------------------------------------
// Раздача статики
//
// express.static раздавал весь каталог проекта — включая базу со словарём.
// ---------------------------------------------------------------------------
for (const file of ['vocab.db', 'server.js', 'package.json', 'deploy/install.sh', '.env', 'README.md']) {
    test(`GET /${file} is not served`, async () => {
        const res = await request(app).get('/' + file);
        assert.equal(res.status, 404);
    });
}

test('frontend modules, styles and decks are served', async () => {
    const js = await request(app).get('/js/main.js').expect(200);
    assert.match(js.headers['content-type'], /javascript/);
    const css = await request(app).get('/css/app.css').expect(200);
    assert.match(css.headers['content-type'], /css/);
    const deck = await request(app).get('/decks/a1.txt').expect(200);
    assert.match(deck.headers['content-type'], /text\/plain.*utf-8/i);
    assert.match(deck.text, /hus\|дом/);
});

for (const p of ['/js/package.json', '/js/../server.js', '/js/%2e%2e/server.js', '/decks/../vocab.db', '/js/nope.js', '/app.js']) {
    test(`GET ${p} is not served`, async () => {
        const res = await request(app).get(p);
        assert.equal(res.status, 404);
    });
}

test('the timer and register endpoints are gone', async () => {
    await request(app).get('/api/timer').expect(404);
    await request(app).post('/api/register').expect(404);
});

test('a word round-trips gender and forms', async () => {
    await replaceDeck([
        { id: 30, original: 'bok', translate: 'книга', pos: 'noun', gender: 'f',
          forms: { defSg: 'boka', indefPl: 'bøker', defPl: 'bøkene', junk: 'x' } },
        { id: 31, original: 'å gå', translate: 'идти', pos: 'verb', gender: 'n',
          forms: { present: 'går', past: 'gikk', perfect: 'har gått' } },
    ]);
    const res = await request(app).get('/api/words').expect(200);
    const bok = res.body.find(w => w.id === 30);
    assert.equal(bok.pos, 'noun');
    assert.equal(bok.gender, 'f');
    assert.deepStrictEqual(bok.forms, { defSg: 'boka', indefPl: 'bøker', defPl: 'bøkene' }, 'unknown form keys dropped');
    const gaa = res.body.find(w => w.id === 31);
    assert.equal(gaa.gender, '', 'a verb has no gender');
    assert.equal(gaa.forms.past, 'gikk');
});

test('validateWord rejects an unknown part of speech or gender', () => {
    assert.strictEqual(validateWord(word({ pos: 'adverb' })), false);
    assert.strictEqual(validateWord(word({ pos: 'noun', gender: 'x' })), false);
    assert.strictEqual(validateWord(word({ forms: ['a'] })), false);
    assert.strictEqual(validateWord(word({ pos: 'noun', gender: 'n', forms: {} })), true);
});

test('the photo endpoint is gone', async () => {
    const res = await request(app).get('/api/word-image?word=hus');
    assert.equal(res.status, 404);
});

// ---------------------------------------------------------------------------
// Состояние SM-2
//
// /api/sync не сохранял sm2EF/sm2Interval/sm2Reps/history, и при следующей
// загрузке интервалы всех слов откатывались к началу.
// ---------------------------------------------------------------------------
test('a word round-trips the SM-2 state and answer history', async () => {
    const history = [{ ts: 1700000000000, q: 2, ef: 2.5 }, { ts: 1700000500000, q: 3, ef: 2.6 }];
    await replaceDeck([{
        id: 20, original: 'hus', translate: 'дом', level: 3,
        sm2EF: 2.36, sm2Interval: 15, sm2Reps: 4, history, addedAt: 1690000000000
    }]);

    const res = await request(app).get('/api/words').expect(200);
    const saved = res.body.find(w => w.id === 20);
    assert.ok(saved);
    assert.equal(saved.sm2EF, 2.36);
    assert.equal(saved.sm2Interval, 15);
    assert.equal(saved.sm2Reps, 4);
    assert.equal(saved.addedAt, 1690000000000);
    assert.deepStrictEqual(saved.history, history);
});

test('GET /api/words does not leak legacy video/photo columns', async () => {
    const res = await request(app).get('/api/words').expect(200);
    for (const w of res.body) {
        for (const legacy of ['imageUrl', 'videoId', 'startTime', 'endTime', 'subtitleText']) {
            assert.ok(!(legacy in w), `${legacy} should not be returned`);
        }
    }
});

test('concurrent batches do not collide on the transaction', async () => {
    await replaceDeck([]);
    const results = await Promise.all([1, 2, 3, 4].map(n => request(app).post('/api/words/batch')
        .send({ upserts: [{ id: 100 + n, original: `ord${n}`, translate: `слово${n}` }] })));
    for (const r of results) assert.equal(r.status, 200);
    const res = await request(app).get('/api/words').expect(200);
    assert.deepStrictEqual(res.body.map(w => w.id).sort(), [101, 102, 103, 104]);
});

test('validateWord: null and non-objects are rejected, not thrown on', () => {
    assert.strictEqual(validateWord(null), false);
    assert.strictEqual(validateWord('hus'), false);
});

test('validateWord: a non-finite id is rejected', () => {
    assert.strictEqual(validateWord(word({ id: NaN })), false);
    assert.strictEqual(validateWord(word({ id: Infinity })), false);
});

test('GET /api/tatoeba rejects an empty word', async () => {
    await request(app).get('/api/tatoeba?word=').expect(400);
});

test('GET /api/tatoeba rejects an over-long word', async () => {
    await request(app).get('/api/tatoeba?word=' + 'a'.repeat(150)).expect(400);
});

// ---------------------------------------------------------------------------
// /api/state: настройки и активность, общие для телефона и компьютера
// ---------------------------------------------------------------------------
test('POST /api/state merges activity by the maximum per day', async () => {
    await request(app).post('/api/state').send({ activity: { '2026-10-01': 12, '2026-10-02': 3 } }).expect(200);
    const res = await request(app).post('/api/state').send({ activity: { '2026-10-02': 7, '2026-10-03': 1 } }).expect(200);
    assert.deepStrictEqual(res.body.activity, { '2026-10-01': 12, '2026-10-02': 7, '2026-10-03': 1 });
    const again = await request(app).post('/api/state').send({ activity: { '2026-10-02': 7 } }).expect(200);
    assert.equal(again.body.activity['2026-10-02'], 7, 'sending the same day twice does not double it');
});

test('POST /api/state: a newer activityEpoch resets the counts, an older one cannot bring them back', async () => {
    const res = await request(app).post('/api/state').send({ activity: {}, activityEpoch: 5000 }).expect(200);
    assert.deepStrictEqual(res.body.activity, {});
    assert.equal(res.body.activityEpoch, 5000);
    // Устройство, не знающее о сбросе, присылает старые дни.
    const stale = await request(app).post('/api/state').send({ activity: { '2026-10-01': 12 }, activityEpoch: 0 }).expect(200);
    assert.deepStrictEqual(stale.body.activity, {}, 'old days are ignored');
    assert.equal(stale.body.activityEpoch, 5000, 'and the device learns about the reset');
    const fresh = await request(app).post('/api/state').send({ activity: { '2026-10-08': 3 }, activityEpoch: 5000 }).expect(200);
    assert.deepStrictEqual(fresh.body.activity, { '2026-10-08': 3 });
    await request(app).post('/api/state').send({ activity: {}, activityEpoch: -1 }).expect(400);
});

test('POST /api/state keeps the newer settings', async () => {
    const first = await request(app).post('/api/state').send({ settings: { dailyGoal: 10 } }).expect(200);
    assert.equal(first.body.settings.dailyGoal, 10, 'an empty server takes any settings');
    await request(app).post('/api/state').send({ settings: { dailyGoal: 20, updatedAt: 2000 } }).expect(200);
    const stale = await request(app).post('/api/state').send({ settings: { dailyGoal: 5, updatedAt: 1000 } }).expect(200);
    assert.equal(stale.body.settings.dailyGoal, 20, 'older settings do not overwrite newer ones');
});

test('POST /api/state rejects malformed input', async () => {
    await request(app).post('/api/state').send({ activity: { 'вчера': 3 } }).expect(400);
    await request(app).post('/api/state').send({ activity: { '2026-10-01': -1 } }).expect(400);
    await request(app).post('/api/state').send({ activity: [] }).expect(400);
    await request(app).post('/api/state').send({ settings: 'x' }).expect(400);
});

// ---------------------------------------------------------------------------
// Ordbøkene: разбор на сохранённых ответах словаря, без сети
// ---------------------------------------------------------------------------
const ordbok = require('../ordbok.js');
const FIX = path.join(__dirname, 'fixtures', 'ordbok');
const offline = async (p) => {
    const search = p.match(/\/api\/articles\?w=([^&]+)/);
    if (search) return JSON.parse(fs.readFileSync(path.join(FIX, `search-${decodeURIComponent(search[1])}.json`), 'utf8'));
    const id = p.match(/article\/(\d+)\.json/)[1];
    return JSON.parse(fs.readFileSync(path.join(FIX, `article-${id}.json`), 'utf8'));
};

test('ordbok: the article decides noun or verb for a word that is both', async () => {
    const noun = await ordbok.lookup('en uttale', offline);
    assert.deepStrictEqual([noun.pos, noun.gender, noun.forms.defPl], ['noun', 'm', 'uttalene']);
    const verb = await ordbok.lookup('å uttale', offline);
    assert.deepStrictEqual([verb.pos, verb.original, verb.forms.past], ['verb', 'å uttale', 'uttalte']);
});

test('ordbok: the main bokmål forms win over the radical -a forms', async () => {
    assert.deepStrictEqual((await ordbok.lookup('å snakke', offline)).forms,
        { present: 'snakker', past: 'snakket', perfect: 'har snakket' });
    assert.deepStrictEqual((await ordbok.lookup('hus', offline)).forms,
        { defSg: 'huset', indefPl: 'hus', defPl: 'husene' });
});

test('ordbok: irregular forms come from the dictionary, the article picks the gender', async () => {
    const bok = await ordbok.lookup('bok', offline);
    assert.deepStrictEqual([bok.gender, bok.forms.defSg, bok.forms.indefPl], ['f', 'boka', 'bøker']);
    const enBok = await ordbok.lookup('en bok', offline);
    assert.deepStrictEqual([enBok.gender, enBok.forms.defSg], ['m', 'boken']);
    assert.deepStrictEqual((await ordbok.lookup('gå', offline)).forms, { present: 'går', past: 'gikk', perfect: 'har gått' });
    assert.deepStrictEqual((await ordbok.lookup('stor', offline)).forms, { neuter: 'stort', plural: 'store' });
});

test('GET /api/ordbok rejects an empty word', async () => {
    await request(app).get('/api/ordbok?w=').expect(400);
});

// ---------------------------------------------------------------------------
// Импорт со скриншота (Lingu)
// ---------------------------------------------------------------------------
const lingu = require('../lingu.js');
const { execFileSync } = require('node:child_process');

// Ровно то, что tesseract выдал на настоящем скриншоте Lingu: две колонки
// прочитаны вперемешку, в жирном дубле потерян пробел, у примера лишняя кавычка.
const LINGU_OCR = `Substantiv

en konsonant
en konsonant

en bokstav man ikke kan synge
"Bokstaven B er en konsonant."

Verb

å høre

å høre

å lytte

"Jeg hører på musikk."

å si

å si

å uttrykke

"'Jeg sier det til ham."

en uttale
enuttale
en måte å si noe på
"Jeg øver på uttale."

å snakke
å snakke

å prate
"Han snakker norsk."

•`;

test('parseCards reads every card of a real Lingu screenshot', () => {
    assert.deepStrictEqual(lingu.parseCards(LINGU_OCR), [
        { original: 'en konsonant', definition: 'en bokstav man ikke kan synge', example: 'Bokstaven B er en konsonant.' },
        { original: 'å høre', definition: 'å lytte', example: 'Jeg hører på musikk.' },
        { original: 'å si', definition: 'å uttrykke', example: 'Jeg sier det til ham.' },
        { original: 'en uttale', definition: 'en måte å si noe på', example: 'Jeg øver på uttale.' },
        { original: 'å snakke', definition: 'å prate', example: 'Han snakker norsk.' },
    ]);
});

test('parseCards keeps a wrapped example whole and does not lose the next card', () => {
    const wrapped = lingu.parseCards('en uttale\nen uttale\nen måte\n"Jeg øver på uttale hver\ndag med læreren min."\net hus\net hus\nen bygning\n"Huset er stort."');
    assert.deepStrictEqual(wrapped.map(c => [c.original, c.example]), [
        ['en uttale', 'Jeg øver på uttale hver dag med læreren min.'],
        ['et hus', 'Huset er stort.'],
    ]);
    const unquoted = lingu.parseCards('en uttale\nen uttale\nen måte å si noe på\nJeg øver på uttale.\net hus\net hus\nen bygning\n"Huset er stort."');
    assert.deepStrictEqual(unquoted.map(c => [c.original, c.definition, c.example]), [
        ['en uttale', 'en måte å si noe på', 'Jeg øver på uttale.'],
        ['et hus', 'en bygning', 'Huset er stort.'],
    ]);
    const noExample = lingu.parseCards('å si\nå si\nå uttrykke\nå snakke\nå snakke\nå prate\n"Han snakker norsk."');
    assert.deepStrictEqual(noExample.map(c => [c.original, c.definition, c.example]), [
        ['å si', 'å uttrykke', ''],
        ['å snakke', 'å prate', 'Han snakker norsk.'],
    ], 'a card without an example ends where the next word starts');
});

test('parseCards skips noise and repeated words', () => {
    assert.deepStrictEqual(lingu.parseCards(''), []);
    assert.deepStrictEqual(lingu.parseCards('Substantiv\n12:45\n•'), [], 'no card without a definition or example');
    const twice = lingu.parseCards('et hus\net hus\net bygg\n"Huset er stort."\net hus\nen bolig\n"Jeg har et hus."');
    assert.equal(twice.length, 1);
});

test('enrich adds grammar from the dictionary and translations, and works without the dictionary', async () => {
    const card = { original: 'en uttale', definition: 'en måte å si noe på', example: 'Jeg øver på uttale.' };
    const tr = async (s) => ({ 'en uttale': 'произношение', 'Jeg øver på uttale.': 'Я практикую произношение.' })[s] || '';
    const withDict = await lingu.enrich(card, {
        lookup: async () => ({ original: 'uttale', pos: 'noun', gender: 'm', forms: { defSg: 'uttalen' } }), tr,
    });
    assert.deepStrictEqual(
        [withDict.original, withDict.pos, withDict.gender, withDict.forms.defSg, withDict.translate, withDict.exampleTranslate],
        ['uttale', 'noun', 'm', 'uttalen', 'произношение', 'Я практикую произношение.']);
    const offline = await lingu.enrich({ original: 'ei bok', definition: '', example: '' }, {
        lookup: async () => { throw new Error('offline'); }, tr: async () => '',
    });
    assert.deepStrictEqual([offline.original, offline.pos, offline.gender, offline.inDictionary], ['bok', 'noun', 'f', false],
        'the article still gives part of speech and gender');
});

test('POST /api/import/screenshot rejects anything that is not an image', async () => {
    await request(app).post('/api/import/screenshot').set('Content-Type', 'text/plain').send('hei').expect(415);
});

test('POST /api/import/screenshot reports an OCR failure', async () => {
    process.env.TESSERACT_BIN = path.join(__dirname, 'fixtures', 'fake-tesseract.js');
    process.env.FAKE_OCR_FAIL = '1';
    try {
        const res = await request(app).post('/api/import/screenshot')
            .set('Content-Type', 'image/png').send(Buffer.from('not really a png')).expect(500);
        assert.match(res.body.error, /распознать/);
    } finally {
        delete process.env.TESSERACT_BIN;
        delete process.env.FAKE_OCR_FAIL;
    }
});

test('POST /api/import/screenshot returns no items for a picture without cards', async () => {
    process.env.TESSERACT_BIN = path.join(__dirname, 'fixtures', 'fake-tesseract.js');
    process.env.FAKE_OCR_TEXT = 'Substantiv\n12:45';
    try {
        const res = await request(app).post('/api/import/screenshot')
            .set('Content-Type', 'image/png').send(Buffer.from('png')).expect(200);
        assert.deepStrictEqual(res.body.items, []);
    } finally {
        delete process.env.TESSERACT_BIN;
        delete process.env.FAKE_OCR_TEXT;
    }
});

// Настоящий tesseract с норвежской моделью — на нарисованной карточке.
// В CI он ставится в workflow (tesseract-ocr-nor).
test('real OCR reads a Lingu-like card image', async () => {
    const langs = execFileSync('tesseract', ['--list-langs'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.match(langs, /\bnor\b/, 'the Norwegian tesseract model must be installed');
    const text = await lingu.ocr(fs.readFileSync(path.join(__dirname, 'fixtures', 'lingu-sample.png')));
    assert.deepStrictEqual(lingu.parseCards(text).map(c => [c.original, c.example]), [
        ['et hus', 'Huset er stort.'],
        ['ei bok', 'Boka er spennende.'],
        ['å lese', 'Jeg leser en bok.'],
    ]);
});

test('pickTranslation skips junk from the translation memory', () => {
    // Настоящий ответ MyMemory на «å høre»: основной перевод — чужая цитата.
    const junk = {
        responseStatus: 200,
        responseData: { translatedText: 'Воистину, ты не заставишь слышать мертвецов и не заставишь глухих услышать призыв, когда они обращаются вспять. [[О Мухаммад!' },
        matches: [
            { segment: 'Du kan ikke få døde til å høre!', translation: 'Воистину, ты не заставишь…', match: 0.37 },
            { segment: 'å høre', translation: 'слышать', match: 0.85 },
        ],
    };
    assert.equal(lingu.pickTranslation(junk, 'å høre'), 'слышать');
    assert.equal(lingu.pickTranslation({ responseStatus: 200, responseData: { translatedText: 'hus' } }, 'hus'), '',
        'an echo of the source is not a translation');
    assert.equal(lingu.pickTranslation({ responseStatus: 429 }, 'hus'), '');
    assert.equal(lingu.pickTranslation({ responseStatus: 200, responseData: { translatedText: 'Я практикую произношение.' } },
        'Jeg øver på uttale.'), 'Я практикую произношение.');
});

test('POST /api/import/screenshot: known words skip the dictionary and the translator', async () => {
    process.env.TESSERACT_BIN = path.join(__dirname, 'fixtures', 'fake-tesseract.js');
    process.env.FAKE_OCR_TEXT = LINGU_OCR;
    const saved = { ...lingu.deps };
    const asked = [];
    lingu.deps.lookup = async (w) => { asked.push(w); return null; };
    lingu.deps.tr = async (s) => (s === 'en konsonant' ? 'согласный' : '');
    lingu.deps.knownWords = async () => new Set(['å høre', 'å si', 'uttale', 'å snakke']);
    try {
        const res = await request(app).post('/api/import/screenshot')
            .set('Content-Type', 'image/png').send(Buffer.from('png')).expect(200);
        assert.deepStrictEqual(res.body.items.map(i => [i.original, Boolean(i.known)]), [
            ['konsonant', false], ['å høre', true], ['å si', true], ['uttale', true], ['å snakke', true],
        ]);
        assert.deepStrictEqual(asked, ['en konsonant'], 'only the new word goes to the dictionary');
        assert.equal(res.body.items[0].translate, 'согласный');
    } finally {
        Object.assign(lingu.deps, saved);
        delete process.env.TESSERACT_BIN;
        delete process.env.FAKE_OCR_TEXT;
    }
});

test('wordKey keeps å apart from the noun and drops the article', () => {
    assert.equal(lingu.wordKey('en  Uttale'), 'uttale');
    assert.equal(lingu.wordKey('å uttale'), 'å uttale');
});

test('GET /api/today counts what waits today, like the main button', async () => {
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  // Чистый лист: убираем слова прошлых тестов.
  const existing = (await request(app).get('/api/words')).body.map(w => w.id);
  await request(app).post('/api/words/batch').send({ upserts: [], deletes: existing }).expect(200);
  const upserts = [
    { id: 7001, original: 'hus', translate: 'дом', level: 1, nextReview: now - 1000, sm2Reps: 1, history: [{ ts: now - 2 * day, q: 2 }] },
    { id: 7002, original: 'bil', translate: 'машина', level: 2, nextReview: now + 3 * day, sm2Reps: 2, history: [{ ts: now - 3 * day, q: 2 }] },
    ...Array.from({ length: 20 }, (_, i) => ({ id: 7100 + i, original: `ny${i}`, translate: `новое${i}`, level: 0, nextReview: 0, history: [] })),
  ].map(w => ({ tags: [], ...w }));
  await request(app).post('/api/words/batch').send({ upserts }).expect(200);
  await request(app).post('/api/state').send({ settings: { newPerDay: 5, updatedAt: now } }).expect(200);

  const res = await request(app).get('/api/today').expect(200);
  assert.equal(res.body.reviews, 1, 'only the overdue word');
  assert.equal(res.body.fresh, 5, 'new words within the daily limit');
  assert.equal(res.body.due, 6);
  assert.ok(res.body.minutes >= 1);
  assert.equal(typeof res.body.answeredToday, 'number');
});

test('grammar mistakes are stored for the tutor and validated', async () => {
  await request(app).post('/api/grammar-mistakes')
    .send({ id: 1, original: 'hus', kind: 'gender', given: 'en', expected: 'et' }).expect(200);
  await request(app).post('/api/grammar-mistakes')
    .send({ id: 2, original: 'bil', kind: 'forms', key: 'defSg', given: 'bila', expected: 'bilen' }).expect(200);
  await request(app).post('/api/grammar-mistakes').send({ id: 'x', original: 'hus', kind: 'gender' }).expect(400);
  await request(app).post('/api/grammar-mistakes').send({ id: 3, original: 'hus', kind: 'spelling' }).expect(400);
  const list = (await request(app).get('/api/grammar-mistakes?days=14').expect(200)).body;
  assert.deepStrictEqual(list.slice(-2).map(m => [m.original, m.kind, m.expected]), [['hus', 'gender', 'et'], ['bil', 'forms', 'bilen']]);
  assert.ok(list.every(m => typeof m.ts === 'number'));
});

// Запоминалка пиявки хранится на сервере: иначе после загрузки слово
// отличалось бы от серверного и отправлялось снова и снова.
test('a mnemonic is stored and read back; a non-string one is rejected', async () => {
  await replaceDeck([word({ id: 901, original: 'å glemme', translate: 'забывать', mnemonic: 'Глем — «глаз»: забыл, где глаза' })]);
  let got = (await request(app).get('/api/words').expect(200)).body.find(w => w.id === 901);
  assert.equal(got.mnemonic, 'Глем — «глаз»: забыл, где глаза');
  await replaceDeck([word({ id: 902, original: 'hus', translate: 'дом' })]);
  got = (await request(app).get('/api/words').expect(200)).body.find(w => w.id === 902);
  assert.equal(got.mnemonic, '', 'an old word without a mnemonic reads as an empty string');
  assert.equal(validateWord(word({ mnemonic: 42 })), false);
  assert.equal(validateWord(word({ mnemonic: 'x'.repeat(5000) })), true, 'long text is cut on write, not rejected');
  await replaceDeck([word({ id: 903, original: 'bok', translate: 'книга', mnemonic: 'x'.repeat(5000) })]);
  got = (await request(app).get('/api/words').expect(200)).body.find(w => w.id === 903);
  assert.equal(got.mnemonic.length, 300);
});

// Помощь с трудными словами: без ИИ — честный отказ, кривые запросы — 400.
test('coach endpoints: 400 on a bad card, 503 without AI', async () => {
  await request(app).post('/api/word/mnemonic').send({}).expect(400);
  await request(app).post('/api/word/example').send({ word: { original: 'hus' } }).expect(400);
  await request(app).post('/api/word/mnemonic').send({ word: { original: 'hus', translate: 'дом' } }).expect(503);
});

test('reading: 400 with fewer than 10 known words, 503 without AI', async () => {
  await request(app).post('/api/reading').send({ known: ['a', 'b'] }).expect(400);
  await request(app).post('/api/reading').send({}).expect(400);
  await request(app).post('/api/reading').send({ known: Array.from({ length: 10 }, (_, i) => `w${i}`) }).expect(503);
});

// Клиент старше этой версии (закешированный service worker) шлёт слово без
// поля mnemonic — запоминалка на сервере не должна стираться.
test('a word sent without the mnemonic field keeps the stored one; an empty string clears it', async () => {
  await replaceDeck([word({ id: 950, original: 'et vindu', translate: 'окно', mnemonic: 'Винду — окно' })]);
  await request(app).post('/api/words/batch').send({ upserts: [word({ id: 950, original: 'et vindu', translate: 'окно, окошко' })], deletes: [] }).expect(200);
  let got = (await request(app).get('/api/words').expect(200)).body.find(w => w.id === 950);
  assert.equal(got.translate, 'окно, окошко');
  assert.equal(got.mnemonic, 'Винду — окно');
  await request(app).post('/api/words/batch').send({ upserts: [word({ id: 950, original: 'et vindu', translate: 'окно', mnemonic: '' })], deletes: [] }).expect(200);
  got = (await request(app).get('/api/words').expect(200)).body.find(w => w.id === 950);
  assert.equal(got.mnemonic, '');
  // Новое слово без поля — пустая строка, не null.
  await request(app).post('/api/words/batch').send({ upserts: [word({ id: 951, original: 'en stol', translate: 'стул' })], deletes: [] }).expect(200);
  got = (await request(app).get('/api/words').expect(200)).body.find(w => w.id === 951);
  assert.equal(got.mnemonic, '');
});

// FSRS: старый клиент (страница из кеша) не шлёт fsrsS/fsrsD. Его ответ мог
// изменить историю — прежнее состояние сервера тогда неверно, его надо сбросить
// (клиент восстановит из истории), а не оставить (ревью 13.12).
test('FSRS state: kept when sent, reset to 0 when an old client omits it, junk refused', async () => {
  const w = { id: 7001, original: 'fsrs', translate: 'тест', level: 1, nextReview: 0, tags: [], history: [{ ts: 1, q: 2 }], fsrsS: 3.5, fsrsD: 5 };
  await request(app).post('/api/words/batch').send({ upserts: [w] }).expect(200);
  let got = (await request(app).get('/api/words').expect(200)).body.find(x => x.id === 7001);
  assert.deepStrictEqual([got.fsrsS, got.fsrsD], [3.5, 5]);
  const { fsrsS, fsrsD, ...old } = w;
  await request(app).post('/api/words/batch').send({ upserts: [{ ...old, history: [...w.history, { ts: 2, q: 0 }] }] }).expect(200);
  got = (await request(app).get('/api/words').expect(200)).body.find(x => x.id === 7001);
  assert.deepStrictEqual([got.fsrsS, got.fsrsD], [0, 0]);
  const bad = await request(app).post('/api/words/batch').send({ upserts: [{ ...w, fsrsD: 42 }] }).expect(400);
  assert.equal(bad.body.field, 'fsrs');
  await request(app).post('/api/words/batch').send({ deletes: [7001] }).expect(200);
});
