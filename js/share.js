// «Поделиться» → в колоду. Без DOM — проверяется тестом.
//
// Пути, которыми слово приходит в адресе:
//   - Android и Chrome: share_target в manifest.json → /?share_text=…&share_title=…&share_url=…
//   - iPhone: Safari share_target не умеет (caniuse, 12.2026), поэтому быстрая
//     команда в приложении «Команды» открывает /?add=<выделенный текст>.
// Из присланного берём слово или короткую фразу: ссылки и кавычки — прочь.
export const SHARE_MAX_WORDS = 6;

export function sharedWord(params) {
    // «Поделиться страницей» в Android: в тексте одна ссылка, слово — в заголовке.
    for (const k of ['add', 'share_text', 'share_title']) {
        const w = clean(params.get(k));
        if (w) return w;
    }
    return null;
}

function clean(raw) {
    const text = String(raw ?? '')
        .replace(/https?:\/\/\S+/g, ' ')
        .replace(/[«»"“”„]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^[\s.,;:!?…–—-]+|[\s.,;:!?…–—-]+$/g, '');
    if (!text || !/\p{L}/u.test(text)) return null;
    if (text.split(' ').length > SHARE_MAX_WORDS) return null;
    return text.slice(0, 100);
}

// Адрес без параметров «Поделиться»: перезагрузка не должна открыть окно снова.
export function withoutShareParams(href) {
    const url = new URL(href);
    for (const k of ['add', 'share_text', 'share_title', 'share_url']) url.searchParams.delete(k);
    return url.pathname + url.search + url.hash;
}
