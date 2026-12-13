// Помощь через ИИ-шлюз (ai.js):
//   POST /api/word/mnemonic — запоминалка (ассоциация) для слова-«пиявки»;
//   POST /api/word/example  — новый простой пример из уже знакомых слов;
//   POST /api/reading       — короткий текст для чтения из знакомых слов.
// Ничего не сохраняет само: ответ показывает клиент, сохраняет пользователь
// (пример) или клиент в поле mnemonic.
const express = require('express');
const rateLimit = require('express-rate-limit');
const ai = require('./ai');
const { log } = require('./log');

const str = (v, max) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '');
const unquote = (s) => s.replace(/^["“”„«'’‘]+|["“”»'’‘]+$/g, '').trim();

const MNEMONIC_PROMPT = `Ты помогаешь русскоязычному ученику запомнить норвежское слово, которое он забывает снова и снова.
Придумай одну короткую запоминалку по-русски (до 20 слов): созвучие норвежского слова с русским словом или яркую смешную сценку, которая связывает звучание и значение. Само норвежское слово можно вставить. Без объяснений и кавычек.
Ответь только JSON: {"mnemonic":"…"}
Слово: `;

const EXAMPLE_PROMPT = `Ты — учебник норвежского (букмол) для русскоязычного ученика уровня A1–A2.
Составь одно новое короткое предложение (4–9 слов) с данным словом (можно в нужной форме). Остальные слова бери по возможности из списка слов, которые ученик уже знает; служебные слова (jeg, er, i, på, og, en, et…) можно любые. Предложение должно быть естественным и отличаться от старого примера.
Дай перевод на русский.
Ответь только JSON: {"example":"…","exampleTranslate":"…"}
`;

const READING_PROMPT = `Ты пишешь тексты для чтения ученику норвежского (букмол) уровня A1–A2; родной язык — русский.
Напиши связный простой текст на бытовую тему: 60–110 слов, 5–9 коротких предложений, настоящее время чаще всего.
Используй как можно больше слов из списка «знает» и обязательно все слова из списка «повторить» (в любой нужной форме). Других слов — как можно меньше, только самые частые.
Пиши грамотно: прилагательное согласуй с родом и числом (et stort hus, huset er stort, store hus), артикли и формы — как в учебнике.
Дай короткий заголовок по-норвежски, текст и точный перевод текста на русский.
Текст — несколькими абзацами по 2–4 предложения, абзацы раздели \\n.
Ответь только JSON: {"title":"…","text":"…","translation":"…"}
`;

// Есть ли в предложении само слово или его форма: точное совпадение со
// словом без артикля/å или с одной из известных форм (gikk, bøker); для слов
// от 3 букв — ещё и начало (boka, glemmer). Короткие (gå, i) — только точно,
// иначе «i» нашлось бы в «ikke».
function containsWord(sentence, original, forms = []) {
    const base = String(original).toLowerCase().replace(/^(en|ei|et|å)\s+/, '').split(/\s+/)[0] || '';
    if (!base) return false;
    const exact = new Set([base, ...(Array.isArray(forms) ? forms : []).map(f => String(f).toLowerCase().trim()).filter(Boolean)]);
    const stem = base.length >= 3 ? base.slice(0, Math.min(4, base.length)) : null;
    return String(sentence).toLowerCase().split(/[^\p{L}]+/u).some(t => exact.has(t) || (stem && t.startsWith(stem)));
}

const deps = {
    aiAvailable: ai.available,
    // Температура выше обычной: «другая ассоциация» и «новый пример» должны отличаться.
    ask: (content, check, maxTokens, op) => ai.ask(ai.config.textModels, content, check, { maxTokens, temperature: 0.8, op }),
};

async function mnemonic(w) {
    const word = { original: str(w.original, 100), translate: str(w.translate, 200) };
    const { data, model } = await deps.ask(MNEMONIC_PROMPT + JSON.stringify(word),
        (d) => typeof d?.mnemonic === 'string' && d.mnemonic.trim().length >= 3, 300, 'mnemonic');
    return { mnemonic: unquote(str(data.mnemonic, 300)), model };
}

async function example(w, known) {
    const word = { original: str(w.original, 100), translate: str(w.translate, 200), oldExample: str(w.example, 300) };
    const forms = (Array.isArray(w.forms) ? w.forms : []).map(f => str(f, 60)).filter(Boolean).slice(0, 8);
    const list = (Array.isArray(known) ? known : []).map(k => str(k, 60)).filter(Boolean).slice(0, 300);
    const content = EXAMPLE_PROMPT + `Слово: ${JSON.stringify(word)}\nЗнакомые слова: ${JSON.stringify(list)}`;
    const ok = (d) => typeof d?.example === 'string' && typeof d?.exampleTranslate === 'string'
        && d.example.trim().split(/\s+/).length >= 2 && containsWord(d.example, word.original, forms)
        && unquote(str(d.example, 300)).toLowerCase() !== word.oldExample.toLowerCase();
    const { data, model } = await deps.ask(content, ok, 400, 'example');
    return { example: unquote(str(data.example, 300)), exampleTranslate: unquote(str(data.exampleTranslate, 300)), model };
}

// Текст для чтения из знакомых слов; focus — слова, которые пора повторить:
// хотя бы половина из них должна попасть в текст.
async function reading(known, focus) {
    const clean = (a, n) => (Array.isArray(a) ? a : []).map(k => str(k, 60)).filter(Boolean).slice(0, n);
    const knownList = clean(known, 300);
    // focus — строки или { original, forms }: с формами слово узнаётся и как gikk/bøker.
    const focusList = (Array.isArray(focus) ? focus : []).map(f => (typeof f === 'string'
        ? { original: str(f, 60), forms: [] }
        : { original: str(f?.original, 60), forms: clean(f?.forms, 8) })).filter(f => f.original).slice(0, 8);
    const content = READING_PROMPT + `Знает: ${JSON.stringify(knownList)}\nПовторить: ${JSON.stringify(focusList.map(f => f.original))}`;
    // Абзацы: модель иногда присылает «\n» буквами, а не переводом строки.
    const lines = (s) => String(s).replace(/\\n/g, '\n');
    const has = (t, f) => containsWord(t, f.original, f.forms);
    const ok = (d) => {
        if (typeof d?.text !== 'string' || typeof d?.translation !== 'string') return false;
        const n = d.text.trim().split(/\s+/).length;
        const hit = focusList.filter(f => has(d.text, f)).length;
        return n >= 30 && n <= 250 && hit >= Math.ceil(focusList.length / 2);
    };
    const { data, model } = await deps.ask(content, ok, 1500, 'reading');
    const keep = (s, max) => (typeof s === 'string' ? lines(s).trim().slice(0, max) : '');
    return {
        title: unquote(str(data.title, 100)),
        text: keep(data.text, 2500),
        translation: keep(data.translation, 3000),
        focus: focusList.filter(f => has(data.text, f)).map(f => f.original),
        model,
    };
}

const router = express.Router();
const limiter = rateLimit({ windowMs: 60 * 1000, max: 20 });

function handler(op, fn) {
    return async (req, res) => {
        const w = req.body?.word;
        if (!w || typeof w !== 'object' || !str(w.original, 100) || !str(w.translate, 200)) {
            return res.status(400).json({ error: 'word: карточка с полями original и translate' });
        }
        if (!deps.aiAvailable()) return res.status(503).json({ error: 'ИИ недоступен' });
        try {
            const out = await fn(w, req.body.known);
            log.info(`coach.${op}`, { rid: req.rid, word: w.original, model: out.model });
            res.json(out);
        } catch (err) {
            log.warn(`coach.${op}_failed`, { rid: req.rid, word: w.original, err });
            res.status(502).json({ error: err.message });
        }
    };
}

router.post('/api/word/mnemonic', limiter, handler('mnemonic', (w) => mnemonic(w)));
router.post('/api/word/example', limiter, handler('example', (w, known) => example(w, known)));
router.post('/api/reading', limiter, async (req, res) => {
    const known = req.body?.known;
    if (!Array.isArray(known) || known.length < 10) return res.status(400).json({ error: 'known: хотя бы 10 знакомых слов' });
    if (!deps.aiAvailable()) return res.status(503).json({ error: 'ИИ недоступен' });
    try {
        const out = await reading(known, req.body.focus);
        log.info('coach.reading', { rid: req.rid, known: known.length, focus: Array.isArray(req.body.focus) ? req.body.focus.length : 0,
            hit: out.focus.length, model: out.model });
        res.json(out);
    } catch (err) {
        log.warn('coach.reading_failed', { rid: req.rid, err });
        res.status(502).json({ error: err.message });
    }
});

module.exports = { router, deps, mnemonic, example, reading, containsWord };
