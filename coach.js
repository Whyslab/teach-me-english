// Помощь с трудными словами через ИИ-шлюз (ai.js):
//   POST /api/word/mnemonic — запоминалка (ассоциация) для слова-«пиявки»;
//   POST /api/word/example  — новый простой пример из уже знакомых слов.
// Ничего не сохраняет само: ответ показывает клиент, сохраняет пользователь
// (пример) или клиент в поле mnemonic.
const express = require('express');
const rateLimit = require('express-rate-limit');
const ai = require('./ai');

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

// Есть ли в предложении само слово (или его форма): слово без артикля/å,
// совпадение начала хотя бы в 3–4 буквы с каким-нибудь словом предложения.
function containsWord(sentence, original) {
    const base = String(original).toLowerCase().replace(/^(en|ei|et|å)\s+/, '').split(/\s+/)[0] || '';
    const stem = base.slice(0, Math.max(3, Math.min(4, base.length)));
    if (!stem) return false;
    return String(sentence).toLowerCase().split(/[^\p{L}]+/u).some(t => t.startsWith(stem));
}

const deps = {
    aiAvailable: ai.available,
    // Температура выше обычной: «другая ассоциация» и «новый пример» должны отличаться.
    ask: (content, check, maxTokens) => ai.ask(ai.config.textModels, content, check, { maxTokens, temperature: 0.8 }),
};

async function mnemonic(w) {
    const word = { original: str(w.original, 100), translate: str(w.translate, 200) };
    const { data, model } = await deps.ask(MNEMONIC_PROMPT + JSON.stringify(word),
        (d) => typeof d?.mnemonic === 'string' && d.mnemonic.trim().length >= 3, 300);
    return { mnemonic: unquote(str(data.mnemonic, 300)), model };
}

async function example(w, known) {
    const word = { original: str(w.original, 100), translate: str(w.translate, 200), oldExample: str(w.example, 300) };
    const list = (Array.isArray(known) ? known : []).map(k => str(k, 60)).filter(Boolean).slice(0, 300);
    const content = EXAMPLE_PROMPT + `Слово: ${JSON.stringify(word)}\nЗнакомые слова: ${JSON.stringify(list)}`;
    const ok = (d) => typeof d?.example === 'string' && typeof d?.exampleTranslate === 'string'
        && d.example.trim().split(/\s+/).length >= 2 && containsWord(d.example, word.original)
        && unquote(str(d.example, 300)).toLowerCase() !== word.oldExample.toLowerCase();
    const { data, model } = await deps.ask(content, ok, 400);
    return { example: unquote(str(data.example, 300)), exampleTranslate: unquote(str(data.exampleTranslate, 300)), model };
}

const router = express.Router();
const limiter = rateLimit({ windowMs: 60 * 1000, max: 20 });

function handler(fn) {
    return async (req, res) => {
        const w = req.body?.word;
        if (!w || typeof w !== 'object' || !str(w.original, 100) || !str(w.translate, 200)) {
            return res.status(400).json({ error: 'word: карточка с полями original и translate' });
        }
        if (!deps.aiAvailable()) return res.status(503).json({ error: 'ИИ недоступен' });
        try {
            res.json(await fn(w, req.body.known));
        } catch (err) {
            res.status(502).json({ error: err.message });
        }
    };
}

router.post('/api/word/mnemonic', limiter, handler((w) => mnemonic(w)));
router.post('/api/word/example', limiter, handler((w, known) => example(w, known)));

module.exports = { router, deps, mnemonic, example, containsWord };
