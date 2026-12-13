// Помощь с трудными словами (сервер — coach.js):
//   запоминалка — для «пиявок» сама после ошибки, для любого слова — кнопкой
//   в окне слова; сохраняется в word.mnemonic;
//   новый пример из знакомых слов — кнопкой в окне слова, с предпросмотром:
//   старый пример заменяется, только если пользователь нажал «Взять».
import { state, saveWords } from './store.js';
import { isNew } from './srs.js';
import { displayWord } from './norsk.js';
import { clientLog } from './log.js';

// signal — отмена извне (закрыли окно); срок timeoutMs действует всё равно.
export async function post(url, body, timeoutMs = 60000, signal = null) {
    const timeout = AbortSignal.timeout(timeoutMs);
    let res;
    try {
        res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            // AbortSignal.any — Safari 17.4+; в старых браузерах — только отмена извне.
            signal: signal ? (AbortSignal.any ? AbortSignal.any([timeout, signal]) : signal) : timeout,
        });
    } catch (err) {
        if (!signal?.aborted) clientLog.warn('ai.request_offline', err, { ctx: { url } });
        throw err;
    }
    if (res.status === 503) {
        clientLog.info('ai.unavailable', 'ИИ недоступен', { rid: res.headers.get('X-Request-Id'), ctx: { url } });
        throw new Error('ИИ сейчас недоступен');
    }
    if (!res.ok) {
        // 502 — модели не справились (ответ не прошёл проверку) или шлюз упал: текст от сервера.
        const body = await res.json().catch(() => ({}));
        const err = new Error(body.error || `сервер ответил ${res.status}`);
        clientLog.warn('ai.request_failed', err, { rid: res.headers.get('X-Request-Id'), ctx: { url, status: res.status } });
        throw err;
    }
    return res.json();
}

// Формы — чтобы сервер узнал слово в примере и в неправильной форме (gå → gikk).
const card = (w) => ({ original: displayWord(w), translate: w.translate, example: w.example || '', forms: Object.values(w.forms || {}) });

// Запоминалка от ИИ → в слово и на сервер. Возвращает текст.
export async function requestMnemonic(w) {
    const { mnemonic } = await post('/api/word/mnemonic', { word: card(w) });
    if (!mnemonic) throw new Error('ИИ не придумал запоминалку');
    w.mnemonic = mnemonic;
    saveWords();
    return mnemonic;
}

// Слова, которые ученик уже знает (были верные ответы), — материал для примера.
export function knownWords(except) {
    return state.words
        .filter(x => x !== except && !isNew(x) && (x.history || []).some(h => h.q > 0))
        .map(x => x.original)
        .slice(-300);
}

// Новый пример — только предпросмотр { example, exampleTranslate }.
export async function requestExample(w) {
    const r = await post('/api/word/example', { word: card(w), known: knownWords(w) });
    if (!r.example) throw new Error('ИИ не составил пример');
    return { example: r.example, exampleTranslate: r.exampleTranslate || '' };
}

// Автозапрос запоминалки для пиявки — один на слово; если ИИ не ответил,
// новая попытка не раньше чем через RETRY_MS (раньше — только после
// перезагрузки страницы, а телефон держит её открытой днями).
export const MNEMONIC_RETRY_MS = 10 * 60 * 1000;
const asked = new Map();   // id → { at, failed }
export function autoMnemonic(w, onReady, now = Date.now()) {
    if (w.mnemonic) return false;
    const prev = asked.get(w.id);
    if (prev && (!prev.failed || now - prev.at < MNEMONIC_RETRY_MS)) return false;
    const mark = { at: now, failed: false };
    asked.set(w.id, mark);
    requestMnemonic(w).then(onReady, () => { mark.failed = true; mark.at = Date.now(); });
    return true;
}
