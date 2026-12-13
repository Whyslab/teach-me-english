// ═══════════════════════════════════════════════════
// SERVICE WORKER — Norsk · тренажёр слов
// Стратегия: статика — из кеша с обновлением в фоне; API не перехватывается
// ═══════════════════════════════════════════════════

// Версию и список файлов подставляет сервер при отдаче /sw.js (см. server.js):
// версия — хеш содержимого фронтенда, поэтому любое изменение кода само
// обновляет кеш. Руками здесь ничего поднимать не нужно.
const VERSION    = 'norsk-__ASSET_VERSION__';
const CACHE_STATIC  = `${VERSION}-static`;
const CACHE_DYNAMIC = `${VERSION}-dynamic`;

const STATIC_ASSETS = /*__PRECACHE__*/[];

// ── Установка: кешируем всю статику ──────────────────
self.addEventListener('install', event => {
    event.waitUntil(
        caches.open(CACHE_STATIC)
            // addAll атомарен: один недоступный адрес — и не кешируется ничего.
            // Поэтому здесь только свои файлы; шрифты Google попадают в кеш при первом запросе.
            // Ошибку не глотаем: если файл не скачался, новая версия не ставится
            // и остаётся старая с рабочим кешем. Раньше она всё равно включалась
            // и на activate стирала старый кеш — офлайн приложение не открывалось.
            .then(cache => cache.addAll(STATIC_ASSETS))
            .then(() => self.skipWaiting())
    );
});

// ── Активация: чистим старые кеши ────────────────────
self.addEventListener('activate', event => {
    event.waitUntil(
        caches.keys()
            .then(keys => Promise.all(
                keys
                    .filter(k => k !== CACHE_STATIC && k !== CACHE_DYNAMIC)
                    .map(k => caches.delete(k))
            ))
            .then(() => self.clients.claim())
    );
});

// ── Fetch: умная стратегия ───────────────────────────
self.addEventListener('fetch', event => {
    const { request } = event;
    const url = new URL(request.url);

    // API не перехватываем. Раньше GET /api/words без сети отдавался из кеша —
    // копией, снятой при прошлой загрузке, возможно дни назад; приложение
    // принимало её за свежую серверную и при следующем ответе затирало ею
    // новые данные на сервере. Без сети приложение и так работает со своей
    // копией в localStorage. Озвучку браузер кеширует сам (сервер отдаёт её
    // с immutable), а частичные ответы 206 в Cache Storage не кладутся.
    if (url.pathname.startsWith('/api/')) return;

    // Чужие домены (автоперевод MyMemory и т.п.) не трогаем. Раньше они попадали
    // в stale-while-revalidate ниже: ответы переводчика оседали в статическом
    // кеше навсегда, а при ошибке сети подменялись на 503.
    if (url.origin !== self.location.origin) return;

    // Всё остальное (HTML, JS, иконки) — из кеша, обновляем в фоне
    if (request.method === 'GET') {
        event.respondWith(staleWhileRevalidate(event));
        return;
    }
});

// ── Стратегии ────────────────────────────────────────

// Stale While Revalidate: отдаём кеш мгновенно, обновляем в фоне
async function staleWhileRevalidate(event) {
    const { request } = event;
    const cache = await caches.open(CACHE_STATIC);
    // Ярлык /?action=train офлайн должен найти закешированную «/».
    const cached = await cache.match(request, { ignoreSearch: request.mode === 'navigate' });

    const fetchPromise = fetch(request)
        .then(async response => {
            // Страница кладётся под «/», а не под каждый адрес с параметрами:
            // иначе /?add=слово копились бы в кеше вместе с присланным текстом.
            const key = request.mode === 'navigate' ? new URL('/', request.url).href : request;
            if (response.ok) await cache.put(key, response.clone());
            return response;
        })
        .catch(() => null);
    // Иначе браузер может остановить SW раньше, чем свежая копия ляжет в кеш.
    event.waitUntil(fetchPromise);

    return cached || await fetchPromise || new Response('Offline', { status: 503 });
}
