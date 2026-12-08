// Помощь с трудными словами (сервер — coach.js):
//   запоминалка — для «пиявок» сама после ошибки, для любого слова — кнопкой
//   в окне слова; сохраняется в word.mnemonic;
//   новый пример из знакомых слов — кнопкой в окне слова, с предпросмотром:
//   старый пример заменяется, только если пользователь нажал «Взять».
import { state, saveWords } from './store.js';
import { isNew } from './srs.js';
import { displayWord } from './norsk.js';

export async function post(url, body, timeoutMs = 60000) {
    const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 503) throw new Error('ИИ сейчас недоступен');
    if (!res.ok) {
        // 502 — модели не справились (ответ не прошёл проверку) или шлюз упал: текст от сервера.
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || `сервер ответил ${res.status}`);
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

// Автозапрос запоминалки для пиявки — один раз за загрузку страницы на слово.
const asked = new Set();
export function autoMnemonic(w, onReady) {
    if (w.mnemonic || asked.has(w.id)) return;
    asked.add(w.id);
    requestMnemonic(w).then(onReady, () => {});
}
