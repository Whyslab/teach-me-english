// Журнал сервера: одна строка на событие.
//
// Куда пишет:
//   1. stdout/stderr → journald. Под systemd (есть JOURNAL_STREAM) строка
//      начинается с <N> — journald понимает это как приоритет, поэтому
//      работает `journalctl --user -u teach-me-norwegian -p warning`.
//   2. Память — последние RING_SIZE событий уровня info и выше (страница
//      «Журнал» в приложении, раздел «Последние события»).
//   3. Файл logs/events.jsonl — только warn и error, переживает перезапуск.
//      Больше FILE_MAX байт — переименовывается в events.1.jsonl (одна
//      старая копия), так что на диске не больше ~2·FILE_MAX.
//
// Кроме событий — состояние подсистем (ИИ, словарь, озвучка, синхронизация):
// когда последний раз получилось и не получилось и с какой ошибкой.
// Его показывает GET /api/health.
//
// Журнал не должен ронять сервер: любая ошибка внутри (кольцевая ссылка
// в полях, нет места на диске) проглатывается и считается в writeErrors.
const fs = require('fs');
const path = require('path');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
// Приоритеты syslog: 7 debug, 6 info, 4 warning, 3 err.
const SYSLOG = { debug: 7, info: 6, warn: 4, error: 3 };
const RING_SIZE = 300;
const FIELD_MAX = 500;
const LINE_MAX = 4000;
const SECRET = /^(authorization|key|apikey|api_key|token|password|secret|cookie)$/i;

// Под `node --test` (NODE_TEST_CONTEXT) или NODE_ENV=test: тихо и во временный
// каталог — тесты не должны писать в журнал настоящей службы. События всё
// равно попадают в память и в файл, и тесты их проверяют.
const testing = process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT);
const config = {
    level: process.env.LOG_LEVEL || (testing ? 'silent' : 'info'),
    dir: path.resolve(__dirname, process.env.LOG_DIR
        || (testing ? path.join(require('os').tmpdir(), `tme-logs-${process.pid}`) : 'logs')),
    fileMax: Number(process.env.LOG_FILE_MAX) || 512 * 1024,
    journald: Boolean(process.env.JOURNAL_STREAM),
};

const ring = [];
const counters = { warn: 0, error: 0, writeErrors: 0 };
const health = {};
const startedAt = Date.now();

// Значение поля → короткая строка без переводов строк.
function clip(v) {
    let s;
    if (v instanceof Error) s = v.message;
    else if (typeof v === 'string') s = v;
    else if (v === undefined) return undefined;
    else {
        try { s = JSON.stringify(v); } catch { s = String(v); }
        if (s === undefined) s = String(v);
    }
    s = s.replace(/\s+/g, ' ').trim();
    return s.length > FIELD_MAX ? s.slice(0, FIELD_MAX) + '…' : s;
}

// Абсолютные пути в стеке (/home/…/server.js:12) → имя файла: журнал копируют
// и пересылают, домашний каталог там ни к чему.
function shortPaths(s) {
    return String(s).replace(/(?:file:\/\/)?(?:[A-Za-z]:)?(?:[\\/][^\s\\/():]+)+[\\/]([^\s\\/():]+)/g, '$1');
}

function cleanFields(fields) {
    const out = {};
    if (!fields || typeof fields !== 'object') return out;
    for (const [k, v] of Object.entries(fields)) {
        if (SECRET.test(k)) { out[k] = '***'; continue; }
        if (k === 'stack' && typeof v === 'string') { out[k] = clip(shortPaths(v)); continue; }
        if (v instanceof Error) {
            out[k] = clip(v);
            // Стек — только у ошибок кода, не у сетевых отказов.
            if (v.stack && !(v.name === 'AbortError' || v.name === 'TimeoutError' || v.code)) out.stack = clip(shortPaths(v.stack.split('\n').slice(1, 4).join(' | ')));
            continue;
        }
        const c = clip(v);
        if (c !== undefined) out[k] = c;
    }
    return out;
}

function format(e) {
    const parts = [e.event];
    for (const [k, v] of Object.entries(e.fields)) {
        parts.push(`${k}=${/[\s="]/.test(v) || v === '' ? JSON.stringify(v) : v}`);
    }
    const line = parts.join(' ');
    return line.length > LINE_MAX ? line.slice(0, LINE_MAX) + '…' : line;
}

// Лимит записи в файл: не больше FILE_PER_MIN событий одного имени в минуту.
// Иначе вечный повтор (отвергнутое слово каждые 30 с) или чужой спам
// (запросы с чужим Host, ошибки браузера) прокрутили бы файл за часы, и
// настоящая ошибка ночью к утру исчезла бы. Сверх лимита — только счёт:
// следующая записанная строка этого события несёт suppressed=N.
const FILE_PER_MIN = 20;
const fileBudget = new Map();   // event → { minute, n, suppressed }
function allowFile(e) {
    const minute = Math.floor(e.ts / 60000);
    let b = fileBudget.get(e.event);
    if (!b || b.minute !== minute) {
        const suppressed = b?.suppressed || 0;
        b = { minute, n: 0, suppressed };
        fileBudget.set(e.event, b);
        if (fileBudget.size > 1000) fileBudget.delete(fileBudget.keys().next().value);
    }
    if (b.n >= FILE_PER_MIN) { b.suppressed++; return false; }
    b.n++;
    if (b.suppressed) { e.fields.suppressed = String(b.suppressed); b.suppressed = 0; }
    return true;
}

function persist(e) {
    if (!allowFile(e)) return;
    try {
        fs.mkdirSync(config.dir, { recursive: true });
        const file = path.join(config.dir, 'events.jsonl');
        let size = 0;
        try { size = fs.statSync(file).size; } catch { /* нет файла */ }
        if (size > config.fileMax) fs.renameSync(file, path.join(config.dir, 'events.1.jsonl'));
        fs.appendFileSync(file, JSON.stringify(e) + '\n');
    } catch {
        counters.writeErrors++;
    }
}

function write(level, event, fields) {
    try {
        if (!(level in SYSLOG)) level = 'info';
        const e = { ts: Date.now(), level, event: String(event || 'event').slice(0, 60), fields: cleanFields(fields) };
        // Удачный запрос (http, info) — только в journald: в кольце страницы
        // «Журнал» он забивал бы «Последние события» шумом.
        if (LEVELS[level] >= LEVELS.info && !(e.event === 'http' && level === 'info')) {
            ring.push(e);
            if (ring.length > RING_SIZE) ring.splice(0, ring.length - RING_SIZE);
        }
        if (level === 'warn' || level === 'error') {
            counters[level]++;
            persist(e);
        }
        if (LEVELS[level] >= (LEVELS[config.level] ?? LEVELS.info)) {
            const text = config.journald ? `<${SYSLOG[level]}>${format(e)}` : `${level.toUpperCase()} ${format(e)}`;
            (LEVELS[level] >= LEVELS.warn ? process.stderr : process.stdout).write(text + '\n');
        }
        return e;
    } catch {
        counters.writeErrors++;
        return null;
    }
}

const log = {
    debug: (event, fields) => write('debug', event, fields),
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields),
};

// Подсистема ответила (ok) или нет. Пишет в журнал только отказы — удачи
// видны в состоянии, иначе каждое слово озвучки давало бы строку.
function mark(name, ok, detail = {}) {
    try {
        const h = health[name] || (health[name] = { ok: 0, fail: 0, lastOk: 0, lastFail: 0, lastError: '' });
        if (ok) { h.ok++; h.lastOk = Date.now(); } else {
            h.fail++;
            h.lastFail = Date.now();
            h.lastError = clip(detail.err ?? detail.error ?? '') || '';
        }
        if (detail.ms !== undefined) h.lastMs = detail.ms;
    } catch { counters.writeErrors++; }
}

function readFileEvents(file) {
    try {
        return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => {
            try { return JSON.parse(l); } catch { return null; }
        }).filter(e => e && typeof e.ts === 'number');
    } catch { return []; }
}

// Сохранённые предупреждения и ошибки, новые первыми.
function persisted({ limit = 200, since = 0 } = {}) {
    const all = [
        ...readFileEvents(path.join(config.dir, 'events.1.jsonl')),
        ...readFileEvents(path.join(config.dir, 'events.jsonl')),
    ];
    return all.filter(e => e.ts >= since).reverse().slice(0, limit);
}

function recent({ limit = 100, minLevel = 'info' } = {}) {
    const min = LEVELS[minLevel] ?? LEVELS.info;
    return ring.filter(e => LEVELS[e.level] >= min).slice(-limit).reverse();
}

// Только для тестов.
function _reset() {
    ring.length = 0;
    counters.warn = counters.error = counters.writeErrors = 0;
    for (const k of Object.keys(health)) delete health[k];
    fileBudget.clear();
}

module.exports = { shortPaths, log, mark, health, counters, startedAt, config, persisted, recent, clip, format, _reset, LEVELS };
