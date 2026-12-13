// FSRS вместо SM-2: интервалы, состояние из истории, порядок после перерыва,
// план долга, разовый пересчёт базы.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const load = (name) => import(path.join(__dirname, '..', 'js', name));
const DAY = 24 * 60 * 60 * 1000;
const NO_FUZZ = () => 0.5;
const T0 = new Date(2026, 10, 1, 12).getTime();

function fresh(extra = {}) {
    return { id: 1, original: 'hus', translate: 'дом', level: 0, nextReview: 0, sm2EF: 2.5, sm2Interval: 1, sm2Reps: 0, history: [], tags: [], ...extra };
}

test('fsrs: retrievability is 90% exactly at the interval, and the interval grows with stability', async () => {
    const { retrievability, intervalDays, nextState } = await load('fsrs.js');
    for (const s of [1, 5, 30, 200]) {
        assert.ok(Math.abs(retrievability(intervalDays(s), s) - 0.9) < 0.02, `S=${s}`);
    }
    const good = nextState(null, 0, 3);
    const again = nextState(null, 0, 1);
    assert.ok(good.s > again.s && good.d < again.d, 'good start is stronger and easier');
    const later = nextState(good, intervalDays(good.s), 3);
    assert.ok(later.s > good.s * 2, 'a remembered review multiplies stability');
    const forgot = nextState(later, 10, 1);
    assert.ok(forgot.s < later.s, 'forgetting lowers stability');
    assert.ok(forgot.d > later.d, 'and raises difficulty');
    assert.throws(() => nextState(good, 1, 0));
    assert.throws(() => nextState(good, 1, 5));
});

test('fsrs: grades — easy guess and typo are «hard», forget is «again»', async () => {
    const { gradeOf } = await load('fsrs.js');
    assert.equal(gradeOf(0), 1);
    assert.equal(gradeOf(2), 3);
    assert.equal(gradeOf(2, true), 2);
    assert.equal(gradeOf(1), 2);
    assert.equal(gradeOf(3), 4);
});

test('sm2 now schedules by FSRS: «remember» days grow, «easy» from options grows slower, state is stored', async () => {
    const { sm2 } = await load('srs.js');
    const a = fresh();
    sm2(a, 2, T0, NO_FUZZ);
    assert.ok(a.fsrsS > 0 && a.fsrsD >= 1);
    const first = a.sm2Interval;
    sm2(a, 2, a.nextReview, NO_FUZZ);
    assert.ok(a.sm2Interval > first, `${first} → ${a.sm2Interval}`);
    assert.equal(a.nextReview - a.history[1].ts, a.sm2Interval * DAY);

    const b = fresh(); sm2(b, 2, T0, NO_FUZZ); sm2(b, 2, b.nextReview, NO_FUZZ, { easy: true });
    assert.ok(b.sm2Interval < a.sm2Interval, 'a guess from options counts less');
    assert.equal(b.history[1].e, 1);
});

test('sm2: forgetting brings the word back in 10 minutes; the same day does not move FSRS twice', async () => {
    const { sm2, AGAIN_DELAY_MS } = await load('srs.js');
    const w = fresh();
    sm2(w, 2, T0, NO_FUZZ);
    sm2(w, 2, w.nextReview, NO_FUZZ);
    const t = w.nextReview;
    const s = w.fsrsS;
    sm2(w, 0, t, NO_FUZZ);
    assert.equal(w.nextReview, t + AGAIN_DELAY_MS);
    assert.ok(w.fsrsS < s);
    const afterForget = w.fsrsS;
    sm2(w, 0, t + 60_000, NO_FUZZ);   // ещё раз «не помню» в тот же день
    assert.equal(w.fsrsS, afterForget, 'a repeat inside the day changes nothing');
    sm2(w, 2, t + 120_000, NO_FUZZ);   // вспомнил после ошибки — короткий шаг, завтра
    assert.equal(w.nextReview, t + 120_000 + DAY);
    assert.equal(w.history[w.history.length - 1].r, 1);
});

test('an old word without FSRS state gets it from its history on the next answer — same as replaying', async () => {
    const { sm2, fsrsFromHistory } = await load('srs.js');
    const w = fresh();
    sm2(w, 2, T0, NO_FUZZ);
    sm2(w, 0, T0 + 3 * DAY, NO_FUZZ);
    sm2(w, 2, T0 + 4 * DAY, NO_FUZZ);
    const st = fsrsFromHistory(w.history);
    assert.ok(Math.abs(st.s - w.fsrsS) < 1e-3 && Math.abs(st.d - w.fsrsD) < 1e-3);
    // Забыл и вспомнил в тот же день (r) — краткосрочный шаг входит и в пересчёт.
    sm2(w, 0, T0 + 30 * DAY, NO_FUZZ);
    sm2(w, 2, T0 + 30 * DAY + 60_000, NO_FUZZ);
    assert.equal(w.history[w.history.length - 1].r, 1);
    const st2 = fsrsFromHistory(w.history);
    assert.ok(Math.abs(st2.s - w.fsrsS) < 1e-3 && Math.abs(st2.d - w.fsrsD) < 1e-3, `${st2.s} vs ${w.fsrsS}`);
    const legacy = { ...w, fsrsS: 0, fsrsD: 0 };
    const both = [w, legacy].map(x => sm2(structuredClone(x), 2, T0 + 40 * DAY, NO_FUZZ));
    assert.equal(both[0].sm2Interval, both[1].sm2Interval);
    assert.ok(Math.abs(both[0].fsrsS - both[1].fsrsS) < 1e-3);
});

test('normalizeWord keeps valid FSRS numbers and drops junk', async () => {
    const { normalizeWord } = await load('srs.js');
    assert.deepStrictEqual([normalizeWord(fresh({ fsrsS: 3.5, fsrsD: 5 }))].map(w => [w.fsrsS, w.fsrsD])[0], [3.5, 5]);
    for (const [s, d] of [[-1, 5], ['x', 'y'], [1e9, 0.5], [null, 11]]) {
        const w = normalizeWord(fresh({ fsrsS: s, fsrsD: d }));
        assert.ok(w.fsrsS === 0 || w.fsrsS === 3.5);
        assert.ok([0].includes(w.fsrsS) || s === 3.5);
        assert.ok(w.fsrsD === 0 || (w.fsrsD >= 1 && w.fsrsD <= 10));
    }
});

test('after a break the most urgent words come first: fragile recent ones before solid or long-forgotten', async () => {
    const { byUrgency } = await load('srs.js');
    const now = T0 + 60 * DAY;
    const fragile = fresh({ id: 1, fsrsS: 2, fsrsD: 5, history: [{ ts: now - 3 * DAY, q: 2 }] });
    const solid = fresh({ id: 2, fsrsS: 120, fsrsD: 5, history: [{ ts: now - 3 * DAY, q: 2 }] });
    const lost = fresh({ id: 3, fsrsS: 1, fsrsD: 8, history: [{ ts: now - 59 * DAY, q: 2 }] });
    for (let i = 0; i < 10; i++) {
        assert.deepStrictEqual(byUrgency([solid, lost, fragile], now).map(w => w.id), [1, 3, 2]);
    }
});

test('backlog plan: none for a normal day; after a break a third a day, at least 40', async () => {
    const { backlogPlan } = await load('srs.js');
    assert.equal(backlogPlan(15), null);
    assert.deepStrictEqual(backlogPlan(143), { total: 143, today: 48, done: 0, left: 48, days: 3 });
    assert.deepStrictEqual(backlogPlan(100, 48), { total: 148, today: 50, done: 48, left: 2, days: 3 });
    assert.equal(backlogPlan(45).today, 40);
    assert.equal(backlogPlan(0, 60).left, 0);
});

test('migration plan: the date follows FSRS from the last answer; a forgotten word keeps its date', async () => {
    const { plan } = require('../deploy/fsrs-migrate.js');
    const srs = await load('srs.js');
    const fsrs = await load('fsrs.js');
    const hist = [{ ts: T0, q: 2 }, { ts: T0 + 3 * DAY, q: 2 }];
    const p = plan({ id: 1, history: JSON.stringify(hist), nextReview: 5, sm2Interval: 6, level: 3 }, srs, fsrs, Date.now(), NO_FUZZ);
    assert.equal(p.nextReview, T0 + 3 * DAY + p.sm2Interval * DAY);
    assert.equal(p.sm2Interval, fsrs.intervalDays(srs.fsrsFromHistory(hist).s));
    const forgot = plan({ id: 2, history: JSON.stringify([...hist, { ts: T0 + 9 * DAY, q: 0 }]), nextReview: 777, sm2Interval: 1, level: 0 }, srs, fsrs);
    assert.equal(forgot.nextReview, 777);
    assert.ok(forgot.fsrsS > 0);
    assert.equal(plan({ id: 3, history: '[]', nextReview: 1 }, srs, fsrs), null);
    assert.equal(plan({ id: 4, history: '{broken', nextReview: 1 }, srs, fsrs), null);
});

test('guesses from options do not make a word «hard» forever; they only grow it slower', async () => {
    const { sm2 } = await load('srs.js');
    const guess = fresh(), know = fresh();
    let tg = T0, tk = T0;
    for (let i = 0; i < 6; i++) {
        sm2(guess, 2, tg, NO_FUZZ, { easy: true }); tg = guess.nextReview;
        sm2(know, 2, tk, NO_FUZZ); tk = know.nextReview;
    }
    assert.ok(Math.abs(guess.fsrsD - know.fsrsD) < 1e-6, `D ${guess.fsrsD} vs ${know.fsrsD}`);
    assert.ok(guess.fsrsD < 6, 'not drifting towards 10');
    assert.ok(guess.fsrsS < know.fsrsS);
});

test('a repeat later the same day does not move the due date', async () => {
    const { sm2 } = await load('srs.js');
    const w = fresh();
    sm2(w, 2, T0, NO_FUZZ);
    sm2(w, 2, w.nextReview, NO_FUZZ);
    const due = w.nextReview;
    sm2(w, 2, w.history.at(-1).ts + 5 * 60 * 60 * 1000, NO_FUZZ);   // игра через 5 часов
    assert.equal(w.nextReview, due);
});
