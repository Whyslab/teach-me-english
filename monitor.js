// Наблюдение за сервером: журнал запросов, ошибки с телефона, состояние.
//
//   middleware        — номер запроса (X-Request-Id), строка в журнал на каждый
//                       ответ API: метод, путь, код, время, устройство;
//   POST /api/client-log — ошибки и события браузера (телефон, компьютер)
//                       попадают в тот же журнал с пометкой client.*;
//   GET  /api/health  — состояние: версия, база, ИИ, словарь, озвучка,
//                       синхронизация, ошибки за сутки;
//   GET  /api/logs    — сохранённые предупреждения и ошибки + последние события
//                       (страница «Журнал» в настройках).
const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const { log, mark, health, counters, startedAt, persisted, recent } = require('./log');

// Короткое имя устройства из User-Agent: в журнале видно, телефон это
// или компьютер, без длинной строки браузера.
function deviceOf(ua) {
    const s = String(ua || '');
    if (!s) return '';
    if (/iPhone/.test(s)) return 'iPhone';
    if (/iPad/.test(s)) return 'iPad';
    if (/Android/.test(s)) return 'Android';
    const os = /Windows/.test(s) ? 'Windows' : /Mac OS X/.test(s) ? 'Mac' : /Linux/.test(s) ? 'Linux' : '';
    const br = /Firefox\//.test(s) ? 'Firefox' : /Edg\//.test(s) ? 'Edge' : /Chrome\//.test(s) ? 'Chrome'
        : /Safari\//.test(s) ? 'Safari' : /^curl\//.test(s) ? 'curl' : /node|undici/i.test(s) ? 'node' : '';
    return [br, os].filter(Boolean).join('-') || s.slice(0, 20);
}

// ИИ и импорт законно идут долго; остальное дольше 2 с — повод посмотреть.
const SLOW_MS = (p) => (/^\/api\/(word\/|reading|import\/)/.test(p) ? 40000 : /^\/api\/tts/.test(p) ? 10000 : 2000);
// Частые и неинтересные запросы — только на уровне debug, если всё хорошо:
// озвучка (каждое слово), сам журнал и статус.
const CHATTY = /^\/api\/(tts|health|logs)\b/;

function requestLogger(req, res, next) {
    const t0 = process.hrtime.bigint();
    const rid = crypto.randomBytes(4).toString('hex');
    req.rid = rid;
    res.setHeader('X-Request-Id', rid);
    // Ответ с ошибкой ({ error }) — текст ошибки идёт в журнал.
    const json = res.json.bind(res);
    res.json = (body) => {
        if (body && typeof body === 'object' && typeof body.error === 'string') res.locals.err = body.error;
        return json(body);
    };
    const done = (finished) => {
        if (!req.path.startsWith('/api/') && res.statusCode < 400) return;   // статика — только сбои
        const ms = Number((process.hrtime.bigint() - t0) / 1000000n);
        const fields = { rid, m: req.method, path: req.path, st: res.statusCode, ms, dev: deviceOf(req.headers['user-agent']) };
        if (res.locals.err) fields.err = res.locals.err;
        if (!finished) return log.info('http.aborted', fields);   // клиент ушёл, не дождавшись
        const st = res.statusCode;
        if (st === 421) return;   // чужой Host уже записан как security.unknown_host
        if (st >= 500) log.error('http', fields);
        else if (st >= 400 && st !== 404) log.warn('http', fields);
        else if (ms > SLOW_MS(req.path)) log.warn('http.slow', fields);
        else if (st === 404 || CHATTY.test(req.path)) log.debug('http', fields);
        else log.info('http', fields);
    };
    res.on('finish', () => done(true));
    res.on('close', () => { if (!res.writableFinished) done(false); });
    next();
}

// ---------------------------------------------------------------------------
// Ошибки браузера
// ---------------------------------------------------------------------------
const CLIENT_LEVELS = new Set(['info', 'warn', 'error']);
const EVENT_RE = /^[a-z0-9][a-z0-9_.-]{0,39}$/;
const MAX_ENTRIES = 20;
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

// Запись из браузера → поля журнала или null (тогда весь запрос — 400:
// клиент шлёт только то, что собрал сам, мусор = ошибка в клиенте).
function cleanClientEntry(e) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
    if (!CLIENT_LEVELS.has(e.level) || typeof e.event !== 'string' || !EVENT_RE.test(e.event)) return null;
    const out = { level: e.level, event: e.event, msg: str(e.message, 500) };
    if (typeof e.stack === 'string' && e.stack) out.stack = str(e.stack, 1500);
    if (typeof e.url === 'string' && e.url) out.url = str(e.url, 200);
    if (typeof e.rid === 'string' && /^[0-9a-f]{8}$/.test(e.rid)) out.rid = e.rid;
    if (typeof e.version === 'string' && e.version) out.ver = str(e.version, 20);
    if (Number.isInteger(e.count) && e.count > 1) out.count = Math.min(e.count, 100000);
    if (Number.isFinite(e.ts)) {
        const d = new Date(e.ts);
        if (!Number.isNaN(d.getTime())) out.at = d.toISOString();   // 1e20 — не дата
    }
    if (e.ctx && typeof e.ctx === 'object' && !Array.isArray(e.ctx)) {
        let ctx = '';
        try { ctx = JSON.stringify(e.ctx); } catch { /* кольцевая ссылка — без контекста */ }
        if (ctx && ctx !== '{}') out.ctx = ctx.slice(0, 500);
    }
    return out;
}

const router = express.Router();
const clientLimiter = rateLimit({ windowMs: 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false });

// text/plain — для sendBeacon при закрытии вкладки (application/json он не шлёт
// без предварительного запроса CORS).
router.post('/api/client-log', clientLimiter, express.text({ type: 'text/plain', limit: '64kb' }), (req, res) => {
    // text/plain — «простой» запрос: чужая страница в том же браузере может
    // послать его без предварительной проверки CORS. Браузер помечает такой
    // запрос Sec-Fetch-Site: cross-site — его не принимаем.
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') {
        log.warn('security.cross_site_log', { site, origin: req.headers.origin });
        return res.status(403).json({ error: 'cross-site' });
    }
    let body = req.body;
    if (typeof body === 'string') {
        try { body = JSON.parse(body); } catch { return res.status(400).json({ error: 'bad json' }); }
    }
    const entries = body?.entries;
    if (!Array.isArray(entries) || entries.length === 0 || entries.length > MAX_ENTRIES) {
        return res.status(400).json({ error: `entries: 1–${MAX_ENTRIES} записей` });
    }
    const clean = entries.map(cleanClientEntry);
    if (clean.some(e => !e)) return res.status(400).json({ error: 'invalid entry' });
    const dev = deviceOf(req.headers['user-agent']);
    for (const { level, event, ...fields } of clean) {
        log[level](`client.${event}`, { dev, ...fields });
        if (level === 'error') mark('client', false, { err: `${event}: ${fields.msg}` });
    }
    res.json({ ok: true, accepted: clean.length });
});

// ---------------------------------------------------------------------------
// Состояние
// ---------------------------------------------------------------------------
// deps заполняет server.js: сколько слов, размер кеша озвучки и т. п.
const deps = {
    version: () => '',
    stats: async () => ({}),
};

// Страница «Журнал» спрашивает редко; лимит и кеш на 5 с — чтобы цикл
// запросов не читал файлы журнала и каталог кеша озвучки без конца.
const viewLimiter = rateLimit({ windowMs: 60 * 1000, max: 60, standardHeaders: true, legacyHeaders: false });
let healthCache = { at: 0, body: null };

router.get('/api/health', viewLimiter, async (req, res) => {
    if (healthCache.body && Date.now() - healthCache.at < 5000) return res.json(healthCache.body);
    const day = Date.now() - 24 * 60 * 60 * 1000;
    const last24 = persisted({ limit: 5000, since: day });
    let stats = {};
    let ok = true;
    try { stats = await deps.stats(); } catch (err) {
        ok = false;
        stats = { error: err.message };
        log.error('health.stats_failed', { err });
    }
    healthCache = { at: Date.now(), body: null };
    res.json(healthCache.body = {
        ok,
        version: deps.version(),
        node: process.version,
        startedAt,
        uptimeS: Math.round(process.uptime()),
        memoryMB: Math.round(process.memoryUsage().rss / 1048576),
        errors24h: last24.filter(e => e.level === 'error').length,
        warnings24h: last24.filter(e => e.level === 'warn').length,
        sinceStart: { errors: counters.error, warnings: counters.warn, logWriteErrors: counters.writeErrors },
        subsystems: health,
        ...stats,
    });
});

router.get('/api/logs', viewLimiter, (req, res) => {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
    res.json({
        problems: persisted({ limit }),
        recent: recent({ limit: Math.min(limit, 300) }),
    });
});

function resetHealthCache() { healthCache = { at: 0, body: null }; }

module.exports = { router, requestLogger, deviceOf, cleanClientEntry, deps, resetHealthCache };
