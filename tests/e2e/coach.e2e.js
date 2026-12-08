// Пиявки: запоминалка после ошибки (сама, от ИИ), окно слова, новый пример.
// Шлюз ИИ подменяется через page.route — настоящий не трогаем.
const test = require('node:test');
const assert = require('node:assert');
const { createServer, launch, openApp, waitSynced, goView } = require('./helpers');

let server, browser;
test.before(async () => { server = await createServer(); browser = await launch(); });
test.after(async () => { await browser?.close(); await server?.cleanup(); });

const DAY = 86400000;
const leech = (id, original, translate, example) => ({
    id, original, translate, example, exampleTranslate: '', level: 1, nextReview: Date.now() - DAY,
    sm2EF: 1.7, sm2Interval: 1, sm2Reps: 0, addedAt: id, mnemonic: '',
    history: [2, 0, 2, 0, 2, 0, 2, 0].map((q, i) => ({ ts: Date.now() - (20 - i) * DAY, q, ef: 2 })),
});

test('a leech gets a mnemonic after a mistake; the word window shows it and offers a new example', async () => {
    const { page, context, errors } = await openApp(browser, server, { practiceOpen: true });
    const words = [leech(1, 'et hus', 'дом', 'Huset er stort.'), leech(2, 'en katt', 'кот', 'Katten sover.'),
        leech(3, 'ei bok', 'книга', 'Boka er ny.'), leech(4, 'å spise', 'есть', 'Vi spiser nå.')];
    await page.evaluate((ws) => {
        localStorage.setItem('myWords', JSON.stringify(ws));
        localStorage.setItem('pendingSync', JSON.stringify({ ids: ws.map(w => w.id), deleted: [] }));
    }, words);
    await page.reload();
    await waitSynced(page);
    const asked = [];
    await page.route('**/api/word/mnemonic', async (route) => {
        const { word } = route.request().postDataJSON();
        asked.push(word.original);
        await route.fulfill({ json: { mnemonic: `Запоминалка для ${word.original}`, model: 'test' } });
    });
    await page.route('**/api/word/example', (route) => route.fulfill({ json: { example: 'Vi har et nytt hus.', exampleTranslate: 'У нас новый дом.' } }));

    // Ошибка в «Угадай из 4» → запоминалка под ответом.
    await page.click('[data-action="start-quiz"]');
    let shown = false;
    for (let i = 0; i < 12 && !shown; i++) {
        await page.waitForSelector('#tr-options .quiz-option:not([disabled])');
        const prompt = await page.textContent('#tr-prompt');
        const right = words.find(w => prompt.includes(w.original.split(' ').pop()));
        const options = await page.$$eval('#tr-options .quiz-option', bs => bs.map(b => b.textContent.slice(1).trim()));
        const wrong = options.findIndex(o => o !== right.translate);
        await page.keyboard.press(String(wrong + 1));
        await page.waitForSelector('#tr-mnemonic:not([hidden])', { timeout: 3000 }).then(() => { shown = true; }, () => {});
        if (!shown) await page.keyboard.press('Enter');
    }
    assert.ok(shown, 'the mnemonic appears under the wrong answer');
    assert.match(await page.textContent('#tr-mnemonic'), /^💡 Запоминалка для /);
    assert.equal(asked.length, 1, 'asked once');
    await page.keyboard.press('Escape');
    if (await page.isVisible('#results-modal.open')) await page.click('[data-action="close-results"]');
    await waitSynced(page);
    const stored = (await (await page.request.get(`${server.url}/api/words`)).json()).filter(w => w.mnemonic);
    assert.equal(stored.length, 1, 'the mnemonic reached the server');

    // Окно слова: пометка пиявки, «Другая запоминалка», новый пример с предпросмотром.
    await goView(page, 'words');
    await page.click(`[data-action="card"][data-id="1"]`);
    await page.waitForSelector('#word-modal.open');
    assert.match(await page.textContent('#word-modal .wd-leech'), /Пиявка: забыто 4 раза/);
    await page.click('#word-modal [data-action="word-mnemonic"]');
    await page.waitForFunction(() => document.querySelector('#wd-mnemonic')?.textContent.includes('Запоминалка для et hus'));
    await page.click('#word-modal [data-action="word-example"]');
    await page.waitForSelector('#wd-example-new:not([hidden]) [data-action="word-example-apply"]');
    assert.match(await page.textContent('#word-modal .wd-example'), /Huset er stort/, 'the old example stays until «Взять»');
    await page.click('[data-action="word-example-apply"]');
    await page.waitForFunction(() => document.querySelector('#word-modal .wd-example')?.textContent.includes('Vi har et nytt hus.'));
    const w1 = await page.evaluate(() => JSON.parse(localStorage.getItem('myWords')).find(w => w.id === 1));
    assert.equal(w1.example, 'Vi har et nytt hus.');
    assert.equal(w1.exampleTranslate, 'У нас новый дом.');
    assert.equal(w1.mnemonic, 'Запоминалка для et hus');
    assert.ok(await page.isVisible('[data-action="card"][data-id="1"] .leech-mark'), 'the list marks the leech');
    assert.deepStrictEqual(errors, []);
    await context.close();
});

test('without AI the word window says so and keeps the card unchanged', async () => {
    const { page, context } = await openApp(browser, server);
    await goView(page, 'words');
    await page.click('[data-action="card"][data-id="2"]');
    await page.waitForSelector('#word-modal.open');
    await page.click('#word-modal [data-action="word-example"]');
    await page.waitForFunction(() => /недоступен/.test(document.getElementById('toast-container')?.textContent || ''));
    assert.equal(await page.isVisible('#wd-example-new'), false);
    await context.close();
});

test('reading: a text from known words; a word click shows the translation, an unknown word can be added', async () => {
    const { page, context, errors } = await openApp(browser, server, { practiceOpen: true });
    const studied = (id, original, translate, extra = {}) => ({ ...leech(id, original, translate, ''), history: [{ ts: Date.now() - 3 * DAY, q: 2, ef: 2.5 }], sm2Reps: 1, ...extra });
    const extra = [['å bo', 'жить'], ['stor', 'большой'], ['en by', 'город'], ['ny', 'новый'], ['å like', 'любить'], ['god', 'хороший'], ['en dag', 'день'], ['å gå', 'идти'], ['en venn', 'друг'], ['kald', 'холодный']]
        .map(([o, t], i) => studied(20 + i, o, t, o === 'en by' ? { pos: 'noun', gender: 'm', forms: { defSg: 'byen' } } : {}));
    await page.evaluate((ws) => {
        const all = [...JSON.parse(localStorage.getItem('myWords')), ...ws];
        localStorage.setItem('myWords', JSON.stringify(all));
        localStorage.setItem('pendingSync', JSON.stringify({ ids: ws.map(w => w.id), deleted: [] }));
    }, extra);
    await page.reload();
    await waitSynced(page);
    let sent = null;
    await page.route('**/api/reading', async (route) => {
        sent = route.request().postDataJSON();
        await route.fulfill({ json: { title: 'Min venn', text: 'Jeg bor i byen.\nMin venn liker vinter.', translation: 'Я живу в городе.\nМой друг любит зиму.', focus: ['en by'] } });
    });
    await page.route('**/api/word/suggest', (route) => route.fulfill({ json: { original: 'vinter', pos: 'noun', gender: 'm', forms: {}, translate: 'зима', example: '', exampleTranslate: '', source: 'ai' } }));
    await page.click('[data-action="start-reading"]');
    await page.waitForSelector('#rd-body .rd-w');
    assert.ok(sent.known.length >= 10 && sent.focus.length > 0, 'known and review words go to the server');
    assert.equal(await page.textContent('#rd-title'), 'Min venn');
    // Своё слово — по форме (byen → en by), из словаря.
    assert.ok(await page.isVisible('#rd-body .rd-w.rd-own[data-t="byen"]'));
    await page.click('#rd-body .rd-w[data-t="byen"]');
    assert.match(await page.textContent('#rd-panel'), /en by — город\s*в словаре/);
    // Незнакомое — подсказка и «Добавить».
    await page.click('#rd-body .rd-w[data-t="vinter"]');
    await page.waitForSelector('#rd-panel [data-action="reading-add"]');
    assert.match(await page.textContent('#rd-panel'), /en vinter — зима/);
    await page.click('#rd-panel [data-action="reading-add"]');
    assert.match(await page.textContent('#rd-panel'), /добавлено/);
    const added = await page.evaluate(() => JSON.parse(localStorage.getItem('myWords')).filter(w => w.original === 'vinter'));
    assert.equal(added.length, 1);
    assert.equal(added[0].translate, 'зима');
    // Перевод текста — по кнопке.
    assert.equal(await page.isVisible('#rd-translation'), false);
    await page.click('#rd-translate-btn');
    assert.match(await page.textContent('#rd-translation'), /Я живу в городе/);
    assert.deepStrictEqual(errors, []);
    await context.close();
});
