// FSRS-6 — алгоритм интервалов из нового Anki (Free Spaced Repetition Scheduler).
// Модуль без DOM — тестируется напрямую.
//
// Зачем вместо SM-2: SM-2 растит интервал умножением на «лёгкость» и не
// знает, насколько слово забылось к моменту ответа. FSRS держит у слова
// две величины — стабильность S (через сколько дней вероятность вспомнить
// упадёт до 90 %) и трудность D (1…10) — и пересчитывает их по тому, как
// долго слово не повторяли. Итог: при той же памяти (90 %) меньше
// повторений, а после перерыва — честная оценка, что уже забыто.
//
// Формулы и веса по умолчанию — дословно из эталонной реализации ts-fsrs 6.0.1
// (src/models/fsrs-6/algorithm.ts, FSRS6_DEFAULT_WEIGHTS), см.
// https://github.com/open-spaced-repetition/awesome-fsrs/wiki/The-Algorithm#fsrs-6
// Оценки FSRS: 1 — забыл, 2 — трудно, 3 — хорошо, 4 — легко.

export const W = Object.freeze([
    0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666,
    0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658,
    0.1542,
]);
export const S_MIN = 0.001;
export const S_MAX = 36500;
// Целевая вероятность вспомнить в день повторения (как по умолчанию в Anki).
export const RETENTION = 0.9;

const DECAY = -W[20];
const FACTOR = Math.exp(Math.log(0.9) / DECAY) - 1;
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const round8 = (x) => Math.round(x * 1e8) / 1e8;

// Вероятность вспомнить через t дней при стабильности S.
export function retrievability(t, s) {
    if (!(s > 0)) return 0;
    return round8(Math.pow(1 + FACTOR * Math.max(0, t) / s, DECAY));
}

// Интервал в днях, при котором вероятность упадёт до retention.
export function intervalDays(s, retention = RETENTION) {
    return Math.max(1, Math.round(s / FACTOR * (Math.pow(retention, 1 / DECAY) - 1)));
}

function initStability(g) { return clamp(W[g - 1], S_MIN, S_MAX); }
function initDifficulty(g) { return round8(W[4] - Math.exp((g - 1) * W[5]) + 1); }

function nextDifficulty(d, g) {
    const delta = -W[6] * (g - 3);
    const next = d + round8(delta * (10 - d) / 9);
    return clamp(round8(W[7] * initDifficulty(4) + (1 - W[7]) * next), 1, 10);
}

function recallStability(d, s, r, g) {
    const hard = g === 2 ? W[15] : 1;
    const easy = g === 4 ? W[16] : 1;
    return round8(clamp(s * (1 + Math.exp(W[8]) * (11 - d) * Math.pow(s, -W[9]) * (Math.exp((1 - r) * W[10]) - 1) * hard * easy), S_MIN, S_MAX));
}

function forgetStability(d, s, r) {
    return round8(clamp(W[11] * Math.pow(d, -W[12]) * (Math.pow(s + 1, W[13]) - 1) * Math.exp((1 - r) * W[14]), S_MIN, S_MAX));
}

function shortTermStability(s, g) {
    const sinc = Math.pow(s, -W[19]) * Math.exp(W[17] * (g - 3 + W[18]));
    return round8(clamp(s * (g >= 2 ? Math.max(sinc, 1) : sinc), S_MIN, S_MAX));
}

// Новое состояние { s, d } после ответа с оценкой g через t дней после
// прошлого ответа. state = null — первый ответ. t = 0 — повтор в тот же день.
// neutralD — трудность считать как при «хорошо» (g = 3), а стабильность — по g.
// Так тренажёр учитывает «угадал из вариантов»: прочность растёт медленнее,
// но слово от этого не становится «трудным» навсегда (иначе слова, которые
// учатся играми и выбором из 4, уползали бы к D = 10). Отступление от FSRS.
export function nextState(state, t, g, { neutralD = false } = {}) {
    if (!(g >= 1 && g <= 4)) throw new RangeError(`оценка FSRS ${g}`);
    const gd = neutralD && g > 1 ? 3 : g;
    if (!state || !(state.s > 0) || !(state.d >= 1)) {
        return { s: initStability(g), d: clamp(initDifficulty(gd), 1, 10) };
    }
    const { s, d } = state;
    const days = Math.max(0, t);
    let ns;
    if (days === 0) ns = shortTermStability(s, g);
    else if (g === 1) {
        const floor = round8(s / Math.exp(W[17] * W[18]));
        ns = clamp(floor, S_MIN, forgetStability(d, s, retrievability(days, s)));
    } else ns = recallStability(d, s, retrievability(days, s), g);
    return { s: ns, d: nextDifficulty(d, gd) };
}

// Ответ тренажёра → оценка FSRS. quality: 0 «не помню», 1 «помню с ошибкой»
// (забыл æ ø å), 2 «помню», 3 «легко» (старая история). easy — угадал из
// вариантов: это слабее, чем вспомнить самому, — «трудно».
export function gradeOf(quality, easy = false) {
    if (!(quality > 0)) return 1;
    if (easy) return 2;
    return quality === 1 ? 2 : quality >= 3 ? 4 : 3;
}

// Срочность для порядка повторений после перерыва: насколько упадёт
// вероятность вспомнить, если отложить слово ещё на сутки. Больше всего
// теряют слова с небольшой стабильностью, которые ещё помнятся; давно
// забытые (R уже около нуля) и прочные (S большая) терпят.
export function urgency(state, elapsedDays) {
    if (!state || !(state.s > 0)) return 0;
    return retrievability(elapsedDays, state.s) - retrievability(elapsedDays + 1, state.s);
}
