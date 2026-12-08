// ═══════════════════════════════════════════════════
// SERVICE WORKER — Лёгкий Словарь · Norsk PWA
// Стратегия: Cache First для статики, Network First для API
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

    // Google Fonts — Cache First (долгоживущие)
    if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
        event.respondWith(cacheFirst(request, CACHE_DYNAMIC));
        return;
    }

    // Чужие домены (автоперевод MyMemory и т.п.) не трогаем. Раньше они попадали
    // в stale-while-revalidate ниже: ответы переводчика оседали в статическом
    // кеше навсегда, а при ошибке сети подменялись на 503.
    if (url.origin !== self.location.origin) return;

    // Всё остальное (HTML, JS, иконки) — Cache First, обновляем в фоне
    if (request.method === 'GET') {
        event.respondWith(staleWhileRevalidate(request));
        return;
    }
});

// ── Стратегии ────────────────────────────────────────

// Cache First: отдаём из кеша, если нет — идём в сеть
async function cacheFirst(request, cacheName = CACHE_STATIC) {
    const cached = await caches.match(request);
    if (cached) return cached;
    try {
        const response = await fetch(request);
        if (response.ok) {
            const cache = await caches.open(cacheName);
            cache.put(request, response.clone());
        }
        return response;
    } catch {
        return new Response('Нет соединения', { status: 503 });
    }
}

// Stale While Revalidate: отдаём кеш мгновенно, обновляем в фоне
async function staleWhileRevalidate(request) {
    const cache = await caches.open(CACHE_STATIC);
    const cached = await cache.match(request);

    const fetchPromise = fetch(request)
        .then(response => {
            if (response.ok) cache.put(request, response.clone());
            return response;
        })
        .catch(() => null);

    return cached || await fetchPromise || new Response('Offline', { status: 503 });
}

// ── Push уведомления (будущее) ───────────────────────
self.addEventListener('push', event => {
    if (!event.data) return;
    const data = event.data.json();
    self.registration.showNotification(data.title || 'Лёгкий Словарь · Norsk', {
        body: data.body || 'Tid for repetisjon! Время повторить слова.',
        icon: '/icon-192.png',
        badge: '/icon-96.png',
        tag: 'review-reminder',
        renotify: true,
    });
});

self.addEventListener('notificationclick', event => {
    event.notification.close();
    event.waitUntil(clients.openWindow('/'));
});