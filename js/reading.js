// Чтение: ИИ пишет короткий текст из слов, которые ты уже знаешь, и
// вплетает те, что пора повторить (POST /api/reading). Нажал на слово —
// перевод: из своего словаря, иначе подсказка (POST /api/word/suggest) и
// кнопка «Добавить в словарь». Перевод всего текста — по кнопке.
import { state, saveWords } from './store.js';
import { normalizeWord } from './srs.js';
import { displayWord } from './norsk.js';
import { dedupeKey } from './format.js';
import { escapeHtml } from './util.js';
import { focusWords, ownWord, readingHtml } from './reading-core.js';
import { $, openModal, showToast, speak } from './ui.js';
import { knownWords, post } from './coach.js';

const MIN_KNOWN = 10;
let text = null;          // { title, text, translation, focus }
let request = 0;
let lookup = 0;
let found = null;         // подсказка для «Добавить»: { original, translate, … }

let onAdded = () => {};
export function onReadingAdded(fn) { onAdded = fn; }

function setBody(html) { $('rd-body').innerHTML = html; }

function render() {
    $('rd-title').textContent = text.title || 'Чтение';
    const focus = text.focus?.length ? `<div class="rd-note">Повторяешь: ${text.focus.map(f => `<b lang="nb">${escapeHtml(f)}</b>`).join(', ')}. Подчёркнуты слова из твоего словаря — нажми на любое слово.</div>` : '<div class="rd-note">Нажми на любое слово — покажу перевод.</div>';
    setBody(`${focus}<div class="rd-text">${readingHtml(text.text, state.words)}</div>
        <div class="rd-translation" id="rd-translation" hidden>${escapeHtml(text.translation).replace(/\n+/g, '<br>')}</div>`);
    $('rd-translate-btn').hidden = !text.translation;
    $('rd-translate-btn').textContent = 'Перевод текста';
}

// fresh — «Другой текст»; просто открыть окно — прошлый текст, если он есть
// (лишний раз не звать ИИ: лимит запросов общий).
export async function openReading({ fresh = false } = {}) {
    const known = knownWords();
    lookup++;            // перевод слова из прошлого текста больше не всплывёт
    found = null;
    $('rd-panel').hidden = true;
    $('rd-translate-btn').hidden = true;
    openModal('reading-modal');
    if (text && !fresh) { render(); return; }
    if (known.length < MIN_KNOWN) {
        $('rd-title').textContent = 'Чтение';
        setBody(`<div class="rd-note">Для текста нужно хотя бы ${MIN_KNOWN} слов, которые ты уже вспоминал. Пока их ${known.length} — пройди пару уроков.</div>`);
        return;
    }
    const my = ++request;
    $('rd-title').textContent = 'Чтение';
    setBody('<div class="rd-note">Пишу текст из твоих слов… до минуты</div>');
    try {
        const data = await post('/api/reading', { known, focus: focusWords(state.words) }, 70000);
        if (my !== request) return;
        text = data;
        render();
    } catch (err) {
        if (my !== request) return;
        setBody(`<div class="rd-note rd-bad">Не получилось: ${escapeHtml(err.message)}. Нужна сеть и ИИ-шлюз.</div>`);
    }
}

// busy — промежуточное «ищу перевод…»: живая область его не зачитывает.
function panel(html, { busy = false } = {}) {
    const el = $('rd-panel');
    el.setAttribute('aria-busy', String(busy));
    el.innerHTML = html;
    el.hidden = false;
}

async function showWord(el) {
    const token = el.dataset.t;
    document.querySelectorAll('#rd-body .rd-w.on').forEach(b => b.classList.remove('on'));
    el.classList.add('on');
    speak(token);
    found = null;
    const own = ownWord(token, state.words);
    const my = ++lookup;
    if (own) {
        panel(`<b lang="nb">${escapeHtml(displayWord(own))}</b> — ${escapeHtml(own.translate)}
            <span class="rd-tag">в словаре</span>`);
        return;
    }
    panel(`<b lang="nb">${escapeHtml(token)}</b> — <span class="muted">ищу перевод…</span>`, { busy: true });
    try {
        const res = await fetch('/api/word/suggest', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ word: token.toLowerCase() }),
            signal: AbortSignal.timeout(30000),
        });
        if (!res.ok) throw new Error(`сервер ответил ${res.status}`);
        const d = await res.json();
        if (my !== lookup) return;
        if (!d.translate) {
            panel(`<b lang="nb">${escapeHtml(token)}</b> — <span class="muted">перевода не нашёл</span>`);
            return;
        }
        found = d;
        const exists = state.words.some(w => dedupeKey(w.original, w.pos) === dedupeKey(d.original, d.pos));
        panel(`<b lang="nb">${escapeHtml(displayWord(d))}</b> — ${escapeHtml(d.translate)}
            ${exists ? '<span class="rd-tag">в словаре</span>' : '<button class="btn btn-primary btn-sm" data-action="reading-add">Добавить в словарь</button>'}`);
    } catch (err) {
        if (my !== lookup) return;
        panel(`<b lang="nb">${escapeHtml(token)}</b> — <span class="muted">не получилось: ${escapeHtml(err.message)}</span>`);
    }
}

function addFound() {
    const d = found;
    if (!d) return;
    if (state.words.some(w => dedupeKey(w.original, w.pos) === dedupeKey(d.original, d.pos))) return;
    const now = Date.now();
    state.words.push(normalizeWord({ ...d, id: now, addedAt: now, nextReview: now, level: 0 }));
    saveWords();
    found = null;
    panel(`<b lang="nb">${escapeHtml(displayWord(d))}</b> — ${escapeHtml(d.translate)} <span class="rd-tag">добавлено</span>`);
    showToast(`«${d.original}» добавлено`, 'success', 1500);
    onAdded();
}

export const readingActions = {
    'start-reading'() { openReading(); },
    'reading-new'() { openReading({ fresh: true }); },
    'reading-word'(el) { showWord(el); },
    'reading-add'() { addFound(); },
    'reading-translate'() {
        const tr = $('rd-body').querySelector('#rd-translation');
        if (!tr) return;
        tr.hidden = !tr.hidden;
        $('rd-translate-btn').textContent = tr.hidden ? 'Перевод текста' : 'Скрыть перевод';
    },
};
