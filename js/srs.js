// Интервальное повторение: SM-2, нормализация слов, выбор слов на сессию.
// Модуль без DOM — тестируется напрямую.
import { DAY_MS, sanitizeTags, shuffle, toDayKey } from './util.js';
import { POS, GENDERS, formsFor } from './norsk.js';
import { nextState, gradeOf, intervalDays, urgency } from './fsrs.js';

// Через сколько повторить «Не помню».
export const AGAIN_DELAY_MS = 10 * 60 * 1000;

// «Пиявка» — слово, которое забывают снова и снова: 4 и больше «не помню»
// в истории. Пока его не вспомнили 3 раза подряд, интервал не больше 3 дней —
// слово показывается чаще, а в окне слова и после ошибки — запоминалка.
export const LEECH_LAPSES = 4;
export const LEECH_CURED_STREAK = 3;
export const LEECH_MAX_INTERVAL = 3;

// ---------------------------------------------------------------------------
// SM-2 (как в Anki). quality: 0 — «не помню», 2 — «помню».
// 1 — «помню, но с ошибкой» (в письме забыл æ ø å), кнопки для него нет.
// 3 — «легко»: кнопки больше нет, но значение осталось в старой истории.
// ---------------------------------------------------------------------------
export function levelFromInterval(days) {
    if (days >= 21) return 5;
    if (days >= 10) return 4;
    if (days >= 6) return 3;
    if (days >= 3) return 2;
    return 1;
}

// Ответ на слово уже был сегодня. Тогда это повтор внутри тренировки:
// слово доучивается, но расписание не двигается.
export function answeredOnDay(word, now = Date.now()) {
    const last = word.history?.[word.history.length - 1];
    return Boolean(last) && toDayKey(last.ts) === toDayKey(now);
}

// Разброс интервала, чтобы слова, выученные в один день, не приходили потом
// одной пачкой (как в Anki). До 3 дней — без разброса, дальше ±10 %, минимум ±1.
export function fuzzInterval(days, random = Math.random) {
    if (days < 3) return days;
    const spread = Math.max(1, Math.round(days * 0.1));
    return Math.max(1, days + Math.round((random() * 2 - 1) * spread));
}

// ---------------------------------------------------------------------------
// FSRS (js/fsrs.js) — с 13.12.2026 интервалы считает он, а не SM-2.
// У слова fsrsS (стабильность, дни) и fsrsD (трудность 1…10). Слова, отвеченные
// до перехода, получают их из истории при первом ответе (fsrsFromHistory),
// а все сразу — разовым пересчётом deploy/fsrs-migrate.js.
// ---------------------------------------------------------------------------
// Сколько календарных дней между двумя моментами (по местному времени):
// FSRS считает в днях, и ответ вечером и утром — это «через день».
export function dayGap(from, to) {
    const a = new Date(from); a.setHours(12, 0, 0, 0);
    const b = new Date(to); b.setHours(12, 0, 0, 0);
    return Math.max(0, Math.round((b - a) / DAY_MS));
}

export function fsrsState(word) {
    return word.fsrsS > 0 && word.fsrsD >= 1 ? { s: word.fsrsS, d: word.fsrsD } : null;
}

// Состояние FSRS по истории ответов: первый ответ дня — обычный шаг,
// «вспомнил после ошибки» в тот же день (r) — краткосрочный шаг (t = 0).
export function fsrsFromHistory(history = []) {
    let st = null;
    let prev = 0;
    for (const h of [...history].filter(x => x && Number.isFinite(x.ts)).sort((a, b) => a.ts - b.ts)) {
        if (h.r) { if (st) st = nextState(st, 0, 3); }
        else st = nextState(st, st ? dayGap(prev, h.ts) : 0, gradeOf(h.q, Boolean(h.e)), { neutralD: Boolean(h.e) && h.q > 0 });
        prev = h.ts;
    }
    return st;
}

function storeFsrs(word, st) {
    word.fsrsS = Math.round(st.s * 10000) / 10000;
    word.fsrsD = Math.round(st.d * 10000) / 10000;
}

// easy — ответ в лёгком задании урока (выбор из 4, пары, правда/ложь).
// Угадать из вариантов проще, чем вспомнить самому, поэтому верный ответ
// двигает слово вдвое меньше, чем «помню», и не трогает EF: иначе каждое
// угаданное слово становилось бы «тяжелее» и попадало в трудные. Ошибка —
// обычное «не помню». В истории такой ответ помечен e: 1.
export function sm2(word, quality, now = Date.now(), random = Math.random, { easy = false } = {}) {
    if (!word.sm2Interval) word.sm2Interval = 1;
    if (!word.sm2EF) word.sm2EF = 2.5;
    if (!word.sm2Reps) word.sm2Reps = 0;

    // В расписание идёт только первый ответ за день. Раньше каждый повтор
    // в тренировке считался отдельным днём: «не помню» и через 10 секунд
    // «помню» отправляли слово сразу на 6 дней, а шесть «не помню» подряд
    // за две минуты роняли EF до минимума.
    if (answeredOnDay(word, now)) {
        if (quality === 0) {
            word.nextReview = now + AGAIN_DELAY_MS;
        } else if (word.sm2Reps === 0) {
            // Вспомнил после ошибки — слово доучено сегодня, проверка завтра.
            // Это единственный повтор, который меняет состояние, поэтому он
            // пишется в историю (с пометкой r) — иначе пересчёт по истории
            // его бы не увидел.
            word.sm2Reps = 1;
            word.sm2Interval = 1;
            word.level = levelFromInterval(1);
            word.nextReview = now + DAY_MS;
            const st = fsrsState(word) || fsrsFromHistory(word.history);
            if (st) storeFsrs(word, nextState(st, 0, 3));
            pushHistory(word, { ts: now, q: quality, ef: Math.round(word.sm2EF * 100) / 100, r: 1 });
        } else {
            // Повтор уже отвеченного слова (игра, второе задание) срок не
            // сдвигает: он считается от ответа, который двигал расписание.
            const base = word.history?.[word.history.length - 1]?.ts ?? now;
            word.nextReview = base + word.sm2Interval * DAY_MS;
        }
        return word;
    }

    // FSRS: состояние до ответа (у старых слов — из истории) и после.
    const before = fsrsState(word) || fsrsFromHistory(word.history);
    const last = word.history?.[word.history.length - 1];
    const fsrs = nextState(before, before && last ? dayGap(last.ts, now) : 0, gradeOf(quality, easy), { neutralD: easy && quality > 0 });
    storeFsrs(word, fsrs);

    if (quality === 0) {
        // Забытое слово становится «тяжелее»: дальше его интервалы растут
        // медленнее. Как в Anki: −0,2. Новое слово при первом показе не
        // штрафуется — не знать его нормально.
        if (!isNew(word)) word.sm2EF = Math.max(1.3, word.sm2EF - 0.2);
        word.sm2Reps = 0;
        word.sm2Interval = 1;
        word.level = Math.max(0, (word.level || 0) - 1);
        word.nextReview = now + AGAIN_DELAY_MS;
        word.forgetStep = (word.forgetStep || 0) + 1;
    } else {
        // EF (лёгкость SM-2) больше не задаёт интервал, но остаётся мерой
        // трудности слова в статистике и в «трудных».
        const q = easy ? 2 : quality;
        if (!easy) word.sm2EF = Math.max(1.3, word.sm2EF + (0.1 - (3 - q) * (0.08 + (3 - q) * 0.02)));

        // Интервал — по FSRS: через сколько дней вероятность вспомнить упадёт
        // до 90 %. «Трудно» (опечатка в æøå, угадал из вариантов) FSRS сам
        // растит медленнее, чем «помню».
        word.sm2Interval = fuzzInterval(intervalDays(fsrs.s), random);
        // Пиявка: пока не вспомнили 3 раза подряд (с этим ответом), не дальше 3 дней.
        if (lapses(word) >= LEECH_LAPSES && recallStreak(word) + (easy ? 0 : 1) < LEECH_CURED_STREAK) {
            word.sm2Interval = Math.min(word.sm2Interval, LEECH_MAX_INTERVAL);
        }

        word.sm2Reps++;
        word.forgetStep = 0;
        word.nextReview = now + word.sm2Interval * DAY_MS;
        word.level = levelFromInterval(word.sm2Interval);
    }

    const entry = { ts: now, q: quality, ef: Math.round(word.sm2EF * 100) / 100 };
    if (easy && quality > 0) entry.e = 1;
    pushHistory(word, entry);
    return word;
}

// Сколько последних ответов подряд верные.
export function streak(word) {
    const h = word.history || [];
    let n = 0;
    for (let i = h.length - 1; i >= 0 && h[i].q > 0; i--) n++;
    return n;
}

// Сколько раз слово забыли: «не помню» в истории после первого верного ответа
// (не знать новое слово при знакомстве — не забыть). Повторы в тот же день не
// в счёт: в историю пишется только первый ответ дня.
export function lapses(word) {
    let known = false, n = 0;
    for (const h of word.history || []) {
        if (h.q > 0) known = true;
        else if (known && !h.r) n++;
    }
    return n;
}

// Серия «вспомнил сам» для лечения пиявки: угадывание из 4 (e) и «вспомнил
// после ошибки» в тот же день (r) не в счёт, но и не прерывают серию.
export function recallStreak(word) {
    const h = word.history || [];
    let n = 0;
    for (let i = h.length - 1; i >= 0 && h[i].q > 0; i--) if (!h[i].r && !h[i].e) n++;
    return n;
}

export function isLeech(word) {
    return lapses(word) >= LEECH_LAPSES && recallStreak(word) < LEECH_CURED_STREAK;
}

function pushHistory(word, entry) {
    if (!Array.isArray(word.history)) word.history = [];
    word.history.push(entry);
    if (word.history.length > 30) word.history = word.history.slice(-30);
}

// Последний ответ, который двигал расписание (не повтор в тот же день).
export function lastReview(word) {
    const h = word.history || [];
    for (let i = h.length - 1; i >= 0; i--) if (!h[i].r) return h[i];
    return undefined;
}

// Пересчёт расписания слова по его истории — по нынешним правилам: из ответов
// за один день в расписание идёт первый, остальные — повторы. mapQuality
// переводит старые оценки в нынешние (например, «Сложно» → «не помню»).
// Разброс интервала при пересчёте не нужен — история уже прошла.
export function replayHistory(word, mapQuality = (q) => q) {
    const out = {
        ...word, level: 0, nextReview: 0, forgetStep: 0,
        sm2EF: 2.5, sm2Interval: 1, sm2Reps: 0, history: [], fsrsS: 0, fsrsD: 0,
    };
    const entries = [...(word.history || [])].sort((a, b) => a.ts - b.ts);
    for (const h of entries) sm2(out, mapQuality(h.q), h.ts, () => 0.5, { easy: Boolean(h.e) });
    return out;
}

// ---------------------------------------------------------------------------
// Нормализация
//
// Приводит слово к форме, которую ждут интерфейс и сервер. Заодно выбрасывает
// поля старой английской версии — видеофрагменты и фото (фото лежали в base64
// и раздували localStorage).
// ---------------------------------------------------------------------------
function normalizeForms(pos, forms) {
    const out = {};
    if (!forms || typeof forms !== 'object') return out;
    for (const [key] of formsFor(pos)) {
        const v = String(forms[key] ?? '').trim().slice(0, 60);
        if (v) out[key] = v;
    }
    return out;
}

export function normalizeWord(word) {
    const id = Number(word.id);
    const pos = POS[word.pos] ? word.pos : '';
    return {
        id: Number.isFinite(id) ? id : Date.now() + Math.random(),
        original: String(word.original ?? '').trim().slice(0, 100),
        translate: String(word.translate ?? '').trim().slice(0, 500),
        example: String(word.example || ''),
        exampleTranslate: String(word.exampleTranslate || ''),
        level: Math.min(5, Math.max(0, Number(word.level) || 0)),
        nextReview: Number(word.nextReview) || 0,
        forgetStep: Number(word.forgetStep) || 0,
        tags: sanitizeTags(word.tags || []),
        sm2EF: Number(word.sm2EF) || 2.5,
        sm2Interval: Number(word.sm2Interval) || 1,
        sm2Reps: Number(word.sm2Reps) || 0,
        // Из бэкапа или с сервера может прийти что угодно, а история идёт в
        // разметку (stats.js): q и ef — только числа.
        history: Array.isArray(word.history)
            ? word.history.filter(h => h && typeof h === 'object' && Number.isFinite(Number(h.ts))).slice(-30)
                .map(h => ({ ...h, ts: Number(h.ts), q: Math.min(3, Math.max(0, Math.trunc(Number(h.q)) || 0)), ef: Number(h.ef) || 2.5 }))
            : [],
        addedAt: Number(word.addedAt) || 0,
        pos,
        gender: pos === 'noun' && GENDERS[word.gender] ? word.gender : '',
        forms: normalizeForms(pos, word.forms),
        mnemonic: typeof word.mnemonic === 'string' ? word.mnemonic.trim().slice(0, 300) : '',
        // Мусор вместо чисел — как будто состояния нет: оно восстановится из истории.
        fsrsS: Number(word.fsrsS) > 0 && Number(word.fsrsS) <= 36500 ? Number(word.fsrsS) : 0,
        fsrsD: Number(word.fsrsD) >= 1 && Number(word.fsrsD) <= 10 ? Number(word.fsrsD) : 0,
    };
}

// ---------------------------------------------------------------------------
// Выбор слов на сессию
// ---------------------------------------------------------------------------

// Новое слово — ни разу не отвеченное.
export function isNew(word) {
    return !(word.history && word.history.length) && !word.sm2Reps;
}

export function isDue(word, now = Date.now()) {
    return !word.nextReview || word.nextReview <= now;
}

// Трудное слово: низкий EF или последний ответ — «Не помню».
export function isHard(word) {
    if (isNew(word)) return false;
    return (word.sm2EF || 2.5) < 2.2 || lastReview(word)?.q === 0 || (word.forgetStep || 0) > 0;
}

// Слова для практики (письмо, диктант, «угадай», трудные — всё, кроме основной
// тренировки). Практика доступна всегда и расписание не трогает, поэтому
// берёт любые слова: сначала те, что пора повторять, потом самые трудные
// (низкий EF), потом остальные. Новые — только если изученных мало.
export function practiceQueue(words, { now = Date.now(), size = 20, only = null } = {}) {
    let pool = only ? words.filter(only) : words;
    const studied = pool.filter(w => !isNew(w));
    if (!only && studied.length >= Math.min(size, 4)) pool = studied;
    const rank = (w) => (isDue(w, now) ? 0 : 1);
    return shuffle(pool)
        .sort((a, b) => rank(a) - rank(b) || (a.sm2EF || 2.5) - (b.sm2EF || 2.5))
        .slice(0, size);
}

// Слова для обычной тренировки. Повторения — все просроченные; новые —
// не больше дневного лимита (как в Anki). Без лимита импорт колоды A1 из
// 300 слов через неделю превращался бы в завал из сотен повторений в день.
//
// Защита от завала: если повторений накопилось pauseNewAt и больше, новые
// слова не даются вовсе, пока долг не уменьшится (0 — без паузы). Каждое
// новое слово в ближайшие дни вернётся ещё несколько раз, так что новые
// поверх большого долга только раздувают его.
//
// Возвращает { reviews, fresh, queue, paused }: queue — перемешанные
// повторения, после них новые слова в порядке добавления.
// Порядок повторений: сначала самые срочные (js/fsrs.js urgency — сколько
// вероятности вспомнить слово потеряет за следующие сутки). Раньше порядок был
// случайным: после перерыва в 5 дней урок из 8 слов брал любые 8 из 179, и
// хрупкие недавние слова ждали своей очереди днями. Равные — вперемешку.
export function byUrgency(reviews, now = Date.now()) {
    const score = new Map(reviews.map(w => {
        const st = fsrsState(w) || fsrsFromHistory(w.history);
        const last = lastReview(w);
        return [w, st && last ? urgency(st, dayGap(last.ts, now)) : 1];
    }));
    return shuffle(reviews).sort((a, b) => score.get(b) - score.get(a));
}

// Долг (обычно после перерыва): сколько разобрать сегодня, чтобы долг ушёл за пару
// дней и урок не казался бесконечным. Меньше BACKLOG_MIN — не долг.
// done — сколько слов уже повторено сегодня.
export const BACKLOG_MIN = 40;
export function backlogPlan(due, done = 0) {
    if (due + done < BACKLOG_MIN) return null;
    const total = due + done;
    const today = Math.min(total, Math.max(BACKLOG_MIN, Math.ceil(total / 3)));
    return { total, today, done, left: Math.max(0, today - done), days: Math.ceil(total / today) };
}

export function selectSession(words, { now = Date.now(), newLimit = 15, introducedToday = 0, ignoreLimit = false, pauseNewAt = 0 } = {}) {
    const reviews = words.filter(w => !isNew(w) && isDue(w, now));
    const allNew = words
        .filter(w => isNew(w))
        .sort((a, b) => (a.addedAt || 0) - (b.addedAt || 0) || a.id - b.id);
    const paused = !ignoreLimit && pauseNewAt > 0 && reviews.length >= pauseNewAt;
    const room = ignoreLimit ? allNew.length : paused ? 0 : Math.max(0, newLimit - introducedToday);
    const fresh = allNew.slice(0, room);
    return { reviews, fresh, queue: [...byUrgency(reviews, now), ...fresh], paused };
}
