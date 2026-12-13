// Чтение без интерфейса: слова для повторения, поиск слова текста в своём
// словаре, разметка текста. Отдельно от reading.js — тестируется в node.
import { isNew, isHard, isLeech, isDue } from './srs.js';
import { stripParticle } from './norsk.js';
import { escapeHtml, escapeAttr, shuffle } from './util.js';

// Слова, которые пора повторить: сначала пиявки и трудные, потом к повторению.
export function focusWords(words, n = 8) {
    const studied = words.filter(w => !isNew(w));
    const ranked = [
        ...shuffle(studied.filter(isLeech)),
        ...shuffle(studied.filter(w => isHard(w) && !isLeech(w))),
        ...shuffle(studied.filter(w => isDue(w) && !isHard(w))),
        ...shuffle(studied),
    ];
    // С формами: сервер узнаёт слово в тексте и в неправильной форме (gå → gikk).
    return [...new Set(ranked)].slice(0, n).map(w => ({ original: w.original, forms: formList(w) }));
}

// Формы слова строками; у перфекта без «har» (har gått → gått).
export function formList(w) {
    return Object.values(w.forms || {}).map(f => String(f).toLowerCase().replace(/^har\s+/, '').trim()).filter(Boolean);
}

// Частые окончания по части речи, если форм у слова нет: liker ← like,
// huset ← hus, stort ← stor. Без «-e»: иначе «huske» (помнить) стало бы «hus».
// Часть речи не известна — только самые надёжные.
const ENDINGS = {
    noun: ['en', 'et', 'a', 'er', 'ene'],
    verb: ['r', 'te', 'de', 'et'],
    adj: ['t', 'ere', 'est'],
    '': ['r', 'en', 'et'],
};

// Слово текста → карточка своего словаря: по написанию без артикля, по форме,
// потом по частому окончанию (основа от 3 букв, у слова нет записанных форм).
// Для текста — карта «написание → слово» одним проходом (lookupMap).
export function lookupMap(words) {
    const exact = new Map(), byForm = new Map(), stems = new Map();
    for (const w of words) {
        const base = stripParticle(w.original).toLowerCase();
        if (!exact.has(base)) exact.set(base, w);
        const forms = formList(w);
        for (const f of forms) if (!byForm.has(f)) byForm.set(f, w);
        if (!forms.length && base.length >= 3 && !base.includes(' ')) {
            for (const e of ENDINGS[w.pos] || ENDINGS['']) if (!stems.has(base + e)) stems.set(base + e, w);
        }
    }
    return (token) => {
        const t = token.toLowerCase();
        return exact.get(t) || byForm.get(t) || stems.get(t) || null;
    };
}

export function ownWord(token, words) {
    return lookupMap(words)(token);
}

// Предложение в тренировке → разметка «нажми на слово — услышишь»: каждое
// слово — кнопка (без табуляции: Tab в тренировке занят, а всё предложение
// и так озвучивает кнопка рядом), знаки — как есть.
const WORD_RE = /([\p{L}\p{M}]+(?:[-'’][\p{L}\p{M}]+)*)/u;
export function tapHtml(text) {
    return String(text ?? '').split(WORD_RE).map((part, i) => i % 2 === 0
        ? escapeHtml(part)
        : `<button type="button" class="tw" tabindex="-1" data-action="tap-word" data-t="${escapeAttr(part)}">${escapeHtml(part)}</button>`).join('');
}

// Подпись внизу после нажатия: «et hus — дом».
export function tapLine(token, found) {
    if (!found) return `${token} — перевода не нашёл`;
    return `${found.original || token} — ${found.translate}`;
}

// Текст → разметка: каждое слово — кнопка; свои слова подчёркнуты.
export function readingHtml(body, words) {
    const find = lookupMap(words);
    return String(body).split(/\n+/).filter(p => p.trim()).map(p => `<p lang="nb">${
        p.split(/([\p{L}\p{M}]+(?:[-'’][\p{L}\p{M}]+)*)/u).map((part, i) => {
            if (i % 2 === 0) return escapeHtml(part);
            const own = find(part);
            return `<button type="button" class="rd-w${own ? ' rd-own' : ''}" data-action="reading-word" data-t="${escapeAttr(part)}">${escapeHtml(part)}</button>`;
        }).join('')}</p>`).join('');
}
