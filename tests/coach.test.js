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
