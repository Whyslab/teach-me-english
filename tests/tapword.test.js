// «Нажми на слово — услышишь»: разметка предложения и подпись перевода.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const load = (name) => import(path.join(__dirname, '..', 'js', name));

test('tapHtml: every word is a button, punctuation stays text, nothing is lost or injected', async () => {
    const { tapHtml } = await load('reading-core.js');
    const html = tapHtml('Jeg bor i en liten by, i Norge!');
    const words = [...html.matchAll(/data-t="([^"]*)"/g)].map(m => m[1]);
    assert.deepStrictEqual(words, ['Jeg', 'bor', 'i', 'en', 'liten', 'by', 'i', 'Norge']);
    assert.equal(html.replace(/<[^>]+>/g, ''), 'Jeg bor i en liten by, i Norge!', 'the visible text is the sentence');
    assert.match(html, /tabindex="-1"/);
    // æøå и составные слова — одно слово; разметка из примера не исполняется.
    assert.deepStrictEqual([...tapHtml('Blåbær-syltetøy på brødet').matchAll(/data-t="([^"]*)"/g)].map(m => m[1]), ['Blåbær-syltetøy', 'på', 'brødet']);
    const evil = tapHtml('<img src=x onerror=alert(1)> "hei"');
    assert.doesNotMatch(evil, /<img/);
    assert.equal(tapHtml(null), '');
    assert.equal(tapHtml(''), '');
});

test('tapLine: own or found word with translation, honest when nothing found', async () => {
    const { tapLine } = await load('reading-core.js');
    assert.equal(tapLine('huset', { original: 'et hus', translate: 'дом' }), 'et hus — дом');
    assert.equal(tapLine('xyz', null), 'xyz — перевода не нашёл');
});
