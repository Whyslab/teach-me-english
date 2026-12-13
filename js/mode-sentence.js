// Режимы с целыми предложениями — то, чего не дают карточки отдельных слов:
// «Понимание на слух» (звучит пример, выбираешь перевод) и «Собери
// предложение» (порядок слов). Оба — практика, расписание SM-2 не трогают.
import { state } from './store.js';
import { escapeHtml, shuffle } from './util.js';
import { orderTokens, sameOrder } from './norsk.js';
import { phraseItem } from './lesson.js';
import { $ } from './ui.js';
import { tapHtml } from './reading-core.js';
import { t } from './session.js';

const SIZE = 20;
const MIN_TOKENS = 3;
const MAX_TOKENS = 9;   // клавиши 1–9

const withExample = () => state.words.filter(w => w.example && w.exampleTranslate);

// Сколько разных переводов примеров есть — для «угадай» нужно хотя бы 4.
export function listenAvailable() {
    return new Set(withExample().map(w => w.exampleTranslate)).size >= 4;
}

// ---------------------------------------------------------------------------
// Понимание на слух. Элемент очереди — само слово, вопрос — его пример.
// ---------------------------------------------------------------------------
export function listenQueue() {
    return shuffle(withExample()).slice(0, SIZE);
}

const optionButton = (i, html) =>
    `<button class="quiz-option" data-action="tr-choose" data-index="${i}"><span class="opt-key">${i + 1}</span>${html}</button>`;

export function renderListen(w) {
    // Вопрос — в заголовке, повтор звука — синяя кнопка под карточкой; сама
    // карточка появляется после ответа, с текстом предложения. Так четыре
    // варианта влезают в невысокое окно.
    $('tr-prompt').innerHTML = `
        <div class="prompt-sentence" id="listen-sentence" lang="nb" hidden>${tapHtml(w.example)}</div>`;
    const pool = [...new Set(withExample().filter(x => x.id !== w.id).map(x => x.exampleTranslate))]
        .filter(tr => tr !== w.exampleTranslate);
    t.options = shuffle([w.exampleTranslate, ...shuffle(pool).slice(0, 3)]);
    $('tr-options').className = 'tr-options grid-2';
    $('tr-options').innerHTML = t.options.map((o, i) => optionButton(i, escapeHtml(o))).join('');
}

export function revealListen() {
    // Элемент создаётся в renderListen, поэтому ищем внутри вопроса.
    const el = $('tr-prompt').querySelector('#listen-sentence');
    if (el) el.hidden = false;
}

// ---------------------------------------------------------------------------
// Собери предложение. Элемент очереди — { word, answer, pool, picked }:
// pool — перемешанные слова, picked — индексы в pool в порядке выбора.
// ---------------------------------------------------------------------------
export function orderQueue() {
    const items = [];
    for (const w of shuffle(state.words.filter(x => x.example))) {
        const answer = orderTokens(w.example);
        if (answer.length < MIN_TOKENS || answer.length > MAX_TOKENS) continue;
        let pool = shuffle(answer);
        // Перемешивание могло оставить правильный порядок — тогда ещё раз.
        for (let i = 0; i < 5 && sameOrder(pool, answer); i++) pool = shuffle(answer);
        if (sameOrder(pool, answer)) continue;   // все слова одинаковые
        items.push({ word: w, answer, pool, picked: [] });
        if (items.length >= SIZE) break;
    }
    return items;
}

export function renderOrder() {
    const q = t.current;
    const checked = t.checked !== null;
    const wrong = t.checked === 'wrong';
    // После ошибки в строке — ответ ученика: слово на своём месте зелёное,
    // не на своём — красное и зачёркнутое (не только цветом). Правильное
    // предложение — в нижней панели после «Правильно:».
    const mark = (tok, pos) => !wrong ? ''
        : String(tok).toLowerCase() === String(q.answer[pos]).toLowerCase() ? ' right' : ' wrong';
    const picked = q.picked.map((idx, pos) =>
        `<button class="order-token placed${mark(q.pool[idx], pos)}" data-action="tr-unpick" data-index="${pos}" lang="nb"${checked ? ' disabled' : ''}>${escapeHtml(q.pool[idx])}</button>`).join('');
    const rest = q.pool.map((tok, idx) => q.picked.includes(idx) ? '' :
        `<button class="order-token" data-action="tr-pick" data-index="${idx}" lang="nb"><span class="opt-key">${idx + 1}</span>${escapeHtml(tok)}</button>`).join('');
    $('tr-prompt').innerHTML = `
        ${q.word.exampleTranslate ? `<div class="prompt-sub">${escapeHtml(q.word.exampleTranslate)}</div>` : ''}
        ${wrong ? '<div class="order-caption">Твой ответ</div>' : ''}
        <div class="order-line${wrong ? ' is-wrong' : ''}" aria-live="polite">${picked || '<span class="order-empty">нажимай слова по порядку</span>'}</div>
        <div class="order-pool">${rest}</div>
        ${t.checked === 'correct' ? `<div class="prompt-sentence order-answer" lang="nb">${escapeHtml(q.word.example)}</div>` : ''}`;
}

export function pickToken(idx) {
    const q = t.current;
    if (t.checked !== null || !q.pool[idx] || q.picked.includes(idx)) return false;
    q.picked.push(idx);
    return true;
}

export function unpickToken(pos) {
    const q = t.current;
    if (t.checked !== null || pos < 0 || pos >= q.picked.length) return false;
    q.picked.splice(pos, 1);
    return true;
}

export function orderComplete() {
    return t.current.picked.length === t.current.pool.length;
}

export function orderCorrect() {
    const q = t.current;
    return sameOrder(q.picked.map(i => q.pool[i]), q.answer);
}

// ---------------------------------------------------------------------------
// Диктант фразы. Звучит пример слова — пишешь его целиком. Проверка по словам
// (diffSentence): видно, какое слово пропущено, лишнее или написано иначе.
// Элемент очереди — { word, expected }.
// ---------------------------------------------------------------------------
export function phraseQueue() {
    return shuffle(state.words).map(phraseItem).filter(Boolean).slice(0, SIZE).map(({ word, expected }) => ({ word, expected }));
}

export function renderPhrase() {
    $('tr-prompt').innerHTML = `
        <div class="prompt-label kbd-hint">Tab — прослушать ещё раз</div>
        <div id="phrase-result" hidden></div>`;
}

const PART_CLASS = { ok: 'p-ok', letters: 'p-near', typo: 'p-near', wrong: 'p-bad', missing: 'p-miss', extra: 'p-extra' };
const PART_TITLE = { letters: 'проверь æ ø å', typo: 'опечатка', wrong: 'нужно другое слово', missing: 'пропущено', extra: 'лишнее' };

// После проверки: ответ по словам и перевод. Зачёркнуто — написанное не так,
// рядом — как надо; пунктирная рамка — пропущенное слово.
export function revealPhrase(diff) {
    const q = t.current;
    const html = diff.parts.map(p => {
        const cls = PART_CLASS[p.kind];
        const title = PART_TITLE[p.kind] ? ` title="${PART_TITLE[p.kind]}"` : '';
        // «Почти» — тоже с образцом: на телефоне подсказки title не видно.
        if (p.kind === 'wrong' || p.kind === 'letters' || p.kind === 'typo') return `<span class="${cls}"${title}><s>${escapeHtml(p.given)}</s> <b>${escapeHtml(p.expected)}</b></span>`;
        if (p.kind === 'extra') return `<span class="${cls}"${title}><s>${escapeHtml(p.given)}</s></span>`;
        if (p.kind === 'missing') return `<span class="${cls}"${title}>${escapeHtml(p.expected)}</span>`;
        return `<span class="${cls}"${title}>${escapeHtml(p.kind === 'ok' ? p.expected : p.given)}</span>`;
    }).join(' ');
    const el = $('tr-prompt').querySelector('#phrase-result');
    if (!el) return;
    el.innerHTML = `
        <div class="prompt-label">Твой ответ по словам</div>
        <div class="phrase-diff" lang="nb">${html}</div>
        ${q.word.exampleTranslate ? `<div class="prompt-sub">${escapeHtml(q.word.exampleTranslate)}</div>` : ''}`;
    el.hidden = false;
    const label = $('tr-prompt').querySelector('.prompt-label');
    if (label && !label.closest('#phrase-result')) label.hidden = true;
}
