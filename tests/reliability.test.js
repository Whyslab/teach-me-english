// Хвосты ревью 08.12: диктант без звука, диктант фразы в уроке, повтор
// запоминалки после сбоя ИИ.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const load = (name) => import(path.join(__dirname, '..', 'js', name));
const DAY = 24 * 60 * 60 * 1000;

// Слово с серией верных ответов n (история — по дню на ответ).
function wordWithStreak(n, extra = {}) {
    const now = Date.now();
    const history = Array.from({ length: n }, (_, i) => ({ ts: now - (n - i) * DAY, q: 2 }));
    return { id: 1, original: 'hus', translate: 'дом', example: 'Jeg bor i et stort hus.', exampleTranslate: 'Я живу в большом доме.',
        pos: 'noun', gender: 'n', forms: {}, sm2Reps: n, level: n, nextReview: now - 1000, history, tags: [], ...extra };
}

test('without sound a well-known word never gets a dictation as its main task', async () => {
    const { primaryMode } = await load('lesson.js');
    const w = wordWithStreak(4);
    const seen = new Set();
    for (const r of [0, 0.3, 0.6, 0.99]) seen.add(primaryMode(w, { random: () => r, audio: false }));
    assert.deepStrictEqual([...seen], ['write-ru-no']);
    const withSound = new Set([0, 0.99].map(r => primaryMode(w, { random: () => r })));
    assert.ok(withSound.has('dictation'), 'with sound dictation stays');
});

test('a muted lesson has no dictation at all', async () => {
    const { buildLesson } = await load('lesson.js');
    const words = Array.from({ length: 8 }, (_, i) => wordWithStreak(4, { id: i + 1, original: `ord${i}`, translate: `слово${i}` }));
    for (let k = 0; k < 20; k++) {
        const { items } = buildLesson(words, words, { audio: false });
        assert.ok(!items.some(it => it.mode === 'dictation'), 'no dictation when muted');
    }
});

test('phrase dictation follows up only on a well-known word', async () => {
    const { followUp } = await load('lesson.js');
    const fresh = wordWithStreak(1, { pos: 'other', gender: '' });
    const known = wordWithStreak(3, { pos: 'other', gender: '' });
    const modes = (w) => new Set(Array.from({ length: 60 }, () => followUp({ mode: 'cards', word: w })?.mode));
    assert.ok(!modes(fresh).has('phrase'), 'streak 1 — no phrase dictation');
    assert.ok(modes(known).has('phrase'), 'streak 3 — phrase dictation possible');
    assert.ok(!modes(known).has(undefined));
    const muted = new Set(Array.from({ length: 60 }, () => followUp({ mode: 'cards', word: known }, { audio: false })?.mode));
    assert.ok(!muted.has('phrase'), 'never without sound');
});

test('after a wrong phrase dictation the retry is the same sentence to assemble, not the same audio again', async () => {
    const { retryItem } = await load('lesson.js');
    const w = wordWithStreak(3);
    const again = retryItem({ mode: 'phrase', word: w, expected: w.example });
    assert.equal(again.mode, 'order');
    assert.equal(again.retry, true);
    assert.equal(again.answer.join(' ').toLowerCase(), w.example.toLowerCase().replace(/[.!?]$/, ''), 'same sentence');
    // Пример не годится для сборки (одно слово) — остаётся тот же диктант.
    const short = { ...w, example: 'Hei!' };
    assert.equal(retryItem({ mode: 'phrase', word: short, expected: 'Hei!' }).mode, 'phrase');
    // Основное задание — как раньше.
    assert.equal(retryItem({ mode: 'dictation', word: w, primary: true }).mode, 'quiz');
});

test('a leech mnemonic is asked again 10 minutes after the AI failed, not only after a reload', async () => {
    const { autoMnemonic, MNEMONIC_RETRY_MS } = await load('coach.js');
    // fetch с относительным адресом в Node падает — это и есть «ИИ не ответил».
    const w = { id: 4242, original: 'glemme', translate: 'забывать', example: '', forms: {} };
    const t0 = Date.now();
    assert.equal(autoMnemonic(w, () => {}, t0), true, 'first time asks');
    assert.equal(autoMnemonic(w, () => {}, t0 + 1000), false, 'request in flight — not twice');
    await new Promise(r => setTimeout(r, 50));   // отказ дошёл
    assert.equal(autoMnemonic(w, () => {}, Date.now() + 60_000), false, 'a minute later — still waiting');
    assert.equal(autoMnemonic(w, () => {}, Date.now() + MNEMONIC_RETRY_MS + 1), true, 'after 10 minutes — asks again');
    assert.equal(autoMnemonic({ ...w, id: 4243, mnemonic: 'есть' }, () => {}), false, 'a word with a mnemonic is never asked');
});
