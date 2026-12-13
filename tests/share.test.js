// «Поделиться» → в колоду: что берём из присланного текста.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const load = () => import(path.join(__dirname, '..', 'js', 'share.js'));
const P = (q) => new URLSearchParams(q);

test('sharedWord: a word or short phrase, cleaned; links, quotes and long text are not words', async () => {
    const { sharedWord } = await load();
    assert.equal(sharedWord(P('add=hus')), 'hus');
    assert.equal(sharedWord(P(`add=${encodeURIComponent('  «å snakke»,  ')}`)), 'å snakke');
    assert.equal(sharedWord(P(`share_text=${encodeURIComponent('en bil https://ordbokene.no/bm/bil')}&share_title=x`)), 'en bil');
    assert.equal(sharedWord(P('share_title=Fjell')), 'Fjell', 'title when there is no text');
    assert.equal(sharedWord(P(`share_title=Ordbok&share_text=${encodeURIComponent('https://x.no/a')}`)), 'Ordbok', 'a page shared from Android: link in text, word in title');
    assert.equal(sharedWord(P(`share_url=${encodeURIComponent('https://x.no')}`)), null, 'a bare link is not a word');
    assert.equal(sharedWord(P(`add=${encodeURIComponent('Jeg bor i en liten by i Norge nå')}`)), null, 'a sentence is too long');
    assert.equal(sharedWord(P(`add=${encodeURIComponent('Jeg bor i en liten by')}`)), 'Jeg bor i en liten by', 'six words pass');
    assert.equal(sharedWord(P('add=...')), null);
    assert.equal(sharedWord(P('')), null);
    assert.equal(sharedWord(P(`add=${'a'.repeat(300)}`)).length, 100);
});

test('withoutShareParams keeps the rest of the address', async () => {
    const { withoutShareParams } = await load();
    assert.equal(withoutShareParams('https://h:5443/?add=hus&x=1#words'), '/?x=1#words');
    assert.equal(withoutShareParams('https://h/?share_text=a&share_title=b&share_url=c'), '/');
});

test('the manifest offers the app as a share target with the parameters share.js reads', () => {
    const m = require('../manifest.json');
    assert.deepStrictEqual(m.share_target, { action: '/', method: 'GET', params: { title: 'share_title', text: 'share_text', url: 'share_url' } });
});
