// Набрал не в той раскладке — поправим на лету.
//
// Страница не может переключить раскладку системы, поэтому чинит текст:
// в норвежском поле буква «ыщл» превращается в «sol» — то, что стоит на тех
// же клавишах. Поле помечается атрибутом data-layout="nb" или "ru".
//
// Раскладки пользователя: us, ru, no. Кириллица в норвежском поле — всегда
// ошибка; латиница в русском поле — почти всегда («Wi-Fi» бывает): Ctrl+Z сразу
// после правки отменяет её и выключает правку в этом поле, пока из него не уйдёшь.
// Знаки препинания двусмысленны: «,» в русском поле — запятая или «б»,
// набранная в латинской раскладке. Поэтому знаки на месте русских букв
// ([ ; ' , . `) меняются, только если последние буквы шли латиницей.
// Знаки считаются по раскладке us: в no «;» — это Shift+«,» (Б), не «ж».

const RU   = 'йцукенгшщзхфывапролджэячсмитьбю';
const NO   = 'qwertyuiopåasdfghjkløæzxcvbnm,.'; // те же клавиши в раскладке no
const US_P = { '[': 'х', ']': 'ъ', ';': 'ж', "'": 'э', ',': 'б', '.': 'ю', '`': 'ё',
               '{': 'Х', '}': 'Ъ', ':': 'Ж', '"': 'Э', '<': 'Б', '>': 'Ю', '~': 'Ё',
               '/': '.', '?': ',' };

const TO_NB = {};
const TO_RU = {};
[...RU].forEach((ru, i) => {
    const no = NO[i];
    TO_NB[ru] = no;
    if (/\p{L}/u.test(no)) {
        TO_NB[ru.toUpperCase()] = no.toUpperCase();
        TO_RU[no] = ru;
        TO_RU[no.toUpperCase()] = ru.toUpperCase();
    }
});
// Б и Ю с Shift в раскладке no — «;» и «:».
TO_NB['Б'] = ';';
TO_NB['Ю'] = ':';

const isCyr = (ch) => /\p{Script=Cyrillic}/u.test(ch);
const isLat = (ch) => /\p{Script=Latin}/u.test(ch);

// Последняя набранная буква: 'lat' или 'cyr' — какая раскладка включена.
// Сбрасывается при переходе в другое поле: «1, 2» в новом поле — это запятая,
// даже если в прошлом печатали латиницей.
let family = null;
let familyField = null;
// Последняя правка — чтобы Ctrl+Z сразу после неё выключал правку в поле.
let lastFix = null;

// Перевести набранный кусок для поля target ('nb' | 'ru').
// before — текст слева от курсора: в русском поле знаки, набранные до первой
// латинской буквы слова («[k» → «хл»), тоже чинятся. Возвращает новый кусок,
// сколько символов слева заменить и что известно о раскладке.
export function fixTyped(data, target, before = '', last = null) {
    let fam = last;
    let out = '';
    for (const ch of data) {
        if (isCyr(ch)) fam = 'cyr';
        else if (isLat(ch)) fam = 'lat';
        if (target === 'nb') out += TO_NB[ch] ?? ch;
        else out += TO_RU[ch] ?? (fam === 'lat' ? US_P[ch] : undefined) ?? ch;
    }
    let back = '';
    // Только если слово целиком из таких знаков: «[k» → «хл», но «дом,k» —
    // это запятая и новое слово, её не трогаем.
    if (target === 'ru' && last !== 'lat' && [...data].some(isLat)) {
        const m = before.match(/(?:^|\s)([[\];',.`{}:"<>~]+)$/);
        if (m) back = [...m[1]].map(ch => US_P[ch]).join('');
    }
    return { text: back + out, replaceBefore: back.length, family: fam };
}

// Всё поле целиком — после составного ввода (клавиатуры телефонов, IME),
// где по буквам вмешиваться нельзя. Только буквы, знаки не трогаем: без
// истории нажатий «,» не отличить от «б». Длина не меняется — курсор на месте.
export function fixWhole(value, target) {
    const map = target === 'nb' ? TO_NB : TO_RU;
    return [...String(value)].map(ch => (target === 'nb' ? isCyr(ch) : isLat(ch)) ? map[ch] ?? ch : ch).join('');
}

const fixable = (el) => (el?.dataset?.layout && !el.dataset.layoutOff) ? el.dataset.layout : '';

function onCompositionEnd(e) {
    const el = e.target;
    const target = fixable(el);
    if (!target) return;
    // input после compositionend в разных браузерах приходит в разном порядке.
    setTimeout(() => {
        const fixed = fixWhole(el.value, target);
        if (fixed === el.value) return;
        const { selectionStart: s, selectionEnd: f } = el;
        el.value = fixed;
        el.setSelectionRange(s, f);
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText' }));
    }, 0);
}

function onBeforeInput(e) {
    const el = e.target;
    if (e.inputType === 'historyUndo') {
        if (lastFix && lastFix.el === el && lastFix.value === el.value) el.dataset.layoutOff = '1';
        return;
    }
    const target = fixable(el);
    if (!target || e.inputType !== 'insertText' || e.isComposing || !e.data) return;
    if (familyField !== el) { family = null; familyField = el; }
    const start = el.selectionStart;
    const end = el.selectionEnd;
    if (start == null) return;
    const res = fixTyped(e.data, target, el.value.slice(0, start), family);
    family = res.family;
    if (res.text === e.data && !res.replaceBefore) return;
    const from = start - res.replaceBefore;
    if (el.maxLength > 0 && el.value.length - (end - from) + res.text.length > el.maxLength) return;
    e.preventDefault();
    // execCommand сохраняет Ctrl+Z и сам шлёт событие input; если браузер
    // его не умеет — setRangeText и input вручную.
    el.setSelectionRange(from, end);
    let done = false;
    try { done = document.execCommand('insertText', false, res.text); } catch { done = false; }
    if (!done) {
        el.setRangeText(res.text, from, end, 'end');
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: res.text }));
    }
    lastFix = { el, value: el.value };
}

let installed = false;
let busy = false;
export function initLayoutFix(root = document) {
    if (installed) return;
    installed = true;
    root.addEventListener('beforeinput', (e) => {
        // execCommand внутри обработчика может снова прислать beforeinput.
        if (busy) return;
        busy = true;
        try { onBeforeInput(e); } finally { busy = false; }
    });
    root.addEventListener('compositionend', onCompositionEnd);
    // Ушёл из поля — правка в нём снова включена.
    root.addEventListener('focusout', (e) => { if (e.target?.dataset) delete e.target.dataset.layoutOff; });
}
