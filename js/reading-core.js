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
    return [...new Set(ranked)].slice(0, n).map(w => w.original);
}

// Частые окончания, если форм у слова нет: liker ← like, huset ← hus,
// stort ← stor. Без «-e»: иначе «huske» (помнить) стало бы «hus».
const ENDINGS = ['r', 't', 'a', 'en', 'et', 'er', 'ene', 'ere', 'est'];

// Слово текста → карточка своего словаря: по написанию без артикля, по форме,
// потом по частому окончанию (основа от 3 букв).
export function ownWord(token, words) {
    const t = token.toLowerCase();
    const base = (w) => stripParticle(w.original).toLowerCase();
    return words.find(w => base(w) === t)
        || words.find(w => Object.values(w.forms || {}).some(f => String(f).toLowerCase() === t))
        || words.find(w => base(w).length >= 3 && !base(w).includes(' ') && ENDINGS.some(e => t === base(w) + e))
        || null;
}

// Текст → разметка: каждое слово — кнопка; свои слова подчёркнуты.
export function readingHtml(body, words) {
    return String(body).split(/\n+/).filter(p => p.trim()).map(p => `<p lang="nb">${
        p.split(/([\p{L}\p{M}]+(?:[-'’][\p{L}\p{M}]+)*)/u).map((part, i) => {
            if (i % 2 === 0) return escapeHtml(part);
            const own = ownWord(part, words);
            return `<button type="button" class="rd-w${own ? ' rd-own' : ''}" data-action="reading-word" data-t="${escapeAttr(part)}">${escapeHtml(part)}</button>`;
        }).join('')}</p>`).join('');
}
