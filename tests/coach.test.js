// Запоминалка и новый пример (coach.js): ответ модели проверяется до показа.
const test = require('node:test');
const assert = require('node:assert');
process.env.LLM_DISABLED = '1';
const coach = require('../coach.js');

// Подмена шлюза: модель «отвечает» по очереди вариантами из списка, как ask()
// перебирает модели, — первый, прошедший проверку, и возвращается.
function models(...answers) {
    coach.deps.ask = async (content, check) => {
        coach.deps.lastPrompt = content;
        for (const data of answers) if (check(data)) return { data, model: 'm' };
        throw new Error('ни одна модель не ответила по форме');
    };
}

test('containsWord finds the word or its form, without the article', () => {
    assert.ok(coach.containsWord('Boka ligger på bordet.', 'ei bok'));
    assert.ok(coach.containsWord('Jeg glemmer alltid nøkkelen.', 'å glemme'));
    assert.ok(coach.containsWord('Huset er stort.', 'et hus'));
    assert.ok(!coach.containsWord('Katten sover.', 'et hus'));
    assert.ok(!coach.containsWord('', 'et hus'));
});

test('a new example must contain the word and differ from the old one; quotes are stripped', async () => {
    models(
        { example: 'Katten sover.', exampleTranslate: 'Кот спит.' },            // нет слова
        { example: 'Huset er stort.', exampleTranslate: 'Дом большой.' },        // как старый
        { example: '«Vi har et nytt hus.»', exampleTranslate: '"У нас новый дом."' },
    );
    const r = await coach.example({ original: 'et hus', translate: 'дом', example: 'Huset er stort.' }, ['ny', 'vi', 'ha', 42]);
    assert.deepStrictEqual({ example: r.example, exampleTranslate: r.exampleTranslate }, { example: 'Vi har et nytt hus.', exampleTranslate: 'У нас новый дом.' });
    assert.match(coach.deps.lastPrompt, /"ny","vi","ha"\]/, 'known words go into the prompt, junk is dropped');
});

test('a mnemonic must be a real text, at most 300 characters', async () => {
    models({ mnemonic: '' }, { mnemonic: 'ok' }, { mnemonic: `"${'Глемме — глаз. '.repeat(40)}"` });
    const r = await coach.mnemonic({ original: 'å glemme', translate: 'забывать' });
    assert.ok(r.mnemonic.length <= 300 && r.mnemonic.startsWith('Глемме'));
    models({ mnemonic: 12 });
    await assert.rejects(coach.mnemonic({ original: 'x', translate: 'y' }));
});

test('a reading text must cover at least half of the words to review and be of sane length', async () => {
    const long = 'Jeg bor i et hus. '.repeat(10);
    models(
        { title: 'T', text: 'Kort tekst.', translation: 'x' },                          // короткий
        { title: 'T', text: long, translation: 'x' },                                   // нет слов «повторить»
        { title: '«Huset»', text: `${long} Katten sover på boka.`, translation: 'Перевод' },
    );
    const r = await coach.reading(Array.from({ length: 12 }, (_, i) => `ord${i}`), ['en katt', 'ei bok', 'å glemme', 'et vindu']);
    assert.equal(r.title, 'Huset');
    assert.match(r.text, /Katten sover/);
    assert.deepStrictEqual(r.focus, ['en katt', 'ei bok'], 'which review words made it into the text');
});

test('reading: review words count in their irregular forms; a literal \\n splits paragraphs', async () => {
    const text = 'Han gikk til skolen i går. Han liker bøker. '.repeat(4);
    models({ title: 'T', text: text + '\\nDet er fint.', translation: 'Он ходил.\\nХорошо.' });
    const r = await coach.reading(Array.from({ length: 12 }, (_, i) => `ord${i}`),
        [{ original: 'å gå', forms: ['går', 'gikk', 'gått'] }, { original: 'ei bok', forms: ['boka', 'bøker'] }, 'et øye']);
    assert.deepStrictEqual(r.focus, ['å gå', 'ei bok']);
    assert.ok(r.text.includes('\nDet er fint.') && !r.text.includes('\\n'), JSON.stringify(r.text.slice(-20)));
    assert.ok(r.translation.includes('\nХорошо.'));
});

test('containsWord: short words only exactly, irregular forms via the known forms', () => {
    assert.ok(!coach.containsWord('Jeg har ikke tid.', 'i'), '«i» is not found in «ikke»');
    assert.ok(coach.containsWord('Vi bor i Oslo.', 'i'));
    assert.ok(!coach.containsWord('Han gikk hjem.', 'å gå'));
    assert.ok(coach.containsWord('Han gikk hjem.', 'å gå', ['går', 'gikk', 'gått']));
    assert.ok(coach.containsWord('Hun har mange bøker.', 'ei bok', ['boka', 'bøker', 'bøkene']));
});
