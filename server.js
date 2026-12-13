const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const https = require('https');
const rateLimit = require('express-rate-limit');
const { log, mark } = require('./log');
const monitor = require('./monitor');
const app = express();
// Телефон ходит через tailscale serve — локальный прокси с X-Forwarded-For.
// Без этого express-rate-limit писал в журнал ValidationError на каждый
// импорт скриншота. Доверяем только прокси на этой же машине.
app.set('trust proxy', 'loopback');
const PORT = Number(process.env.PORT) || 3000;
// Слушать только этот компьютер. Чтобы открыть приложение с телефона:
// HOST=0.0.0.0 в окружении службы плюс правило ufw на этот порт.
const HOST = process.env.HOST || '127.0.0.1';
// Overridable so tests can run against a throwaway database instead of
// the real library.
//
// Относительный путь разворачивается от каталога приложения, а не от текущего
// рабочего каталога. Иначе запуск не из корня проекта — а именно так делает
// systemd-юнит — создавал бы пустую vocab.db где-то ещё, и приложение
// стартовало бы с пустым словарём, ничего не сообщив.
const DB_PATH = path.resolve(__dirname, process.env.DATABASE_PATH || './vocab.db');

// Защита от подмены DNS (DNS rebinding): чужая страница, открытая в браузере,
// может направить свой домен на 127.0.0.1 и читать или менять словарь — входа
// с паролем нет. Браузер при этом шлёт чужой Host, поэтому пускаем только свои
// имена: localhost, адреса tailnet (*.ts.net) и то, что задано в ALLOWED_HOSTS.
const ALLOWED_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]',
    ...(process.env.ALLOWED_HOSTS || '').split(',').map(h => h.trim().toLowerCase()).filter(Boolean)]);
function hostAllowed(header) {
    const name = String(header || '').toLowerCase().replace(/:\d+$/, '');
    return ALLOWED_HOSTS.has(name) || name.endsWith('.ts.net');
}
// Журнал запросов — первым, чтобы в него попали и отказы по Host.
app.use(monitor.requestLogger);
app.use((req, res, next) => {
    if (hostAllowed(req.headers.host)) return next();
    log.warn('security.unknown_host', { host: req.headers.host, path: req.path, ip: req.ip });
    res.status(421).json({ error: 'unknown host' });
});

app.use(cors({
    origin: process.env.ALLOWED_ORIGINS?.split(',').map(s => s.trim()).filter(Boolean) || ['http://localhost:3000'],
    credentials: true,
    methods: ['GET', 'POST'],
    allowedHeaders: ['Content-Type']
}));
// Лимит был 50 МБ — ради фото в base64. Фото больше нет, а текстовый словарь
// даже на 10 000 слов укладывается в пару мегабайт.
app.use(express.json({ limit: '5mb' }));

// Раньше express.static раздавал весь каталог проекта: GET /vocab.db отдавал
// базу со словарём, GET /server.js — исходники, GET /deploy/... — скрипты.
// Теперь наружу видны только файлы, из которых состоит фронтенд.
const PUBLIC_FILES = new Set([
    'index.html', 'manifest.json', 'screenshot.png',
    ...[72, 96, 128, 144, 152, 192, 384, 512].map(n => `icon-${n}.png`)
]);
// Модули фронтенда, стили и колоды. Имя — только латиница, цифры и дефис,
// без подкаталогов и точек: путь не может выйти за пределы этих папок.
const PUBLIC_PATTERN = /^(?:js\/[a-z0-9-]+\.js|css\/[a-z0-9-]+\.css|decks\/[a-z0-9-]+\.txt|fonts\/[a-z0-9-]+\.woff2)$/;

app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const name = req.path.replace(/^\/+/, '');
    if (!PUBLIC_FILES.has(name) && !PUBLIC_PATTERN.test(name)) return next();
    const headers = {};
    if (name === 'manifest.json') headers['Cache-Control'] = 'max-age=86400';
    else if (/^icon-\d+\.png$/.test(name)) headers['Cache-Control'] = 'max-age=604800, immutable';
    else if (name.startsWith('fonts/')) headers['Cache-Control'] = 'max-age=2592000';
    if (name.startsWith('decks/')) headers['Content-Type'] = 'text/plain; charset=utf-8';
    res.sendFile(path.join(__dirname, name), { headers, dotfiles: 'deny' }, (err) => {
        if (err && !res.headersSent) next();
    });
});

const limiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 100, // limit each IP to 100 requests per windowMs
    message: 'Too many requests, please try again later.'
});

const db = new sqlite3.Database(DB_PATH, (err) => {
    if (err) {
        log.error('db.open_failed', { db: DB_PATH, err });
        // Без базы служба только отвечала бы 500 на всё — пусть systemd увидит сбой.
        if (require.main === module) process.exit(1);
    } else log.info('db.open', { db: DB_PATH });
});

db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA busy_timeout = 5000;
`);

const run = (sql, params = []) => new Promise((resolve, reject) => {
    db.run(sql, params, function (err) { if (err) reject(err); else resolve(this); });
});
const all = (sql, params = []) => new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
});

// Колонки, которые остались в базах от английской версии (видеофрагменты и
// фото), и таблица settings от удалённого дневного таймера.
const LEGACY_COLUMNS = ['videoId', 'startTime', 'endTime', 'subtitleText', 'imageUrl'];

// Схема и миграции — строго по порядку. Запросы к словам ждут `ready`.
async function migrate() {
    await run(`CREATE TABLE IF NOT EXISTS words (
        id REAL,
        original TEXT,
        translate TEXT,
        example TEXT,
        exampleTranslate TEXT,
        level INTEGER,
        nextReview REAL,
        forgetStep INTEGER DEFAULT 0,
        tags TEXT DEFAULT '[]',
        sm2EF REAL DEFAULT 2.5,
        sm2Interval REAL DEFAULT 1,
        sm2Reps INTEGER DEFAULT 0,
        history TEXT DEFAULT '[]',
        addedAt REAL DEFAULT 0,
        pos TEXT DEFAULT '',
        gender TEXT DEFAULT '',
        forms TEXT DEFAULT '{}'
    )`);

    // Состояние SM-2 и история ответов раньше жили только в браузере:
    // /api/sync их не сохранял, а GET /api/words при следующей загрузке
    // перезаписывал локальные данные серверными — и интервалы каждого
    // слова откатывались к началу.
    const migrations = [
        ["forgetStep",  "ALTER TABLE words ADD COLUMN forgetStep INTEGER DEFAULT 0"],
        ["tags",        "ALTER TABLE words ADD COLUMN tags TEXT DEFAULT '[]'"],
        ["sm2EF",       "ALTER TABLE words ADD COLUMN sm2EF REAL DEFAULT 2.5"],
        ["sm2Interval", "ALTER TABLE words ADD COLUMN sm2Interval REAL DEFAULT 1"],
        ["sm2Reps",     "ALTER TABLE words ADD COLUMN sm2Reps INTEGER DEFAULT 0"],
        ["history",     "ALTER TABLE words ADD COLUMN history TEXT DEFAULT '[]'"],
        ["addedAt",     "ALTER TABLE words ADD COLUMN addedAt REAL DEFAULT 0"],
        ["pos",         "ALTER TABLE words ADD COLUMN pos TEXT DEFAULT ''"],
        ["gender",      "ALTER TABLE words ADD COLUMN gender TEXT DEFAULT ''"],
        ["forms",       "ALTER TABLE words ADD COLUMN forms TEXT DEFAULT '{}'"],
        ["mnemonic",    "ALTER TABLE words ADD COLUMN mnemonic TEXT DEFAULT ''"],
        // FSRS (js/fsrs.js): стабильность в днях и трудность 1…10. 0 — нет
        // состояния, клиент восстановит его из истории.
        ["fsrsS",       "ALTER TABLE words ADD COLUMN fsrsS REAL DEFAULT 0"],
        ["fsrsD",       "ALTER TABLE words ADD COLUMN fsrsD REAL DEFAULT 0"],
    ];
    const cols = new Set((await all("PRAGMA table_info(words)")).map(c => c.name));
    for (const [col, sql] of migrations) {
        if (cols.has(col)) continue;
        await run(sql);
        log.info('db.column_added', { col });
    }

    // Мёртвые данные английской версии. DROP COLUMN есть в SQLite с 3.35.
    for (const col of LEGACY_COLUMNS) {
        if (!cols.has(col)) continue;
        try {
            await run(`ALTER TABLE words DROP COLUMN ${col}`);
            log.info('db.column_dropped', { col });
        } catch (err) {
            log.warn('db.column_drop_failed', { col, err });
        }
    }
    await run('DROP TABLE IF EXISTS settings');

    // Общее для всех устройств: настройки и счётчик ответов по дням (из него
    // считается серия дней). Раньше жило только в localStorage браузера —
    // очистка данных сайта стирала серию, а телефон видел свою отдельную.
    await run(`CREATE TABLE IF NOT EXISTS app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);

    // Инкрементальная синхронизация обновляет слова по id, поэтому id должен
    // быть уникальным. Старая полная перезапись таблицы могла оставить дубли
    // только при сбое — оставляем самую свежую строку.
    await run('DELETE FROM words WHERE rowid NOT IN (SELECT MAX(rowid) FROM words GROUP BY id)');
    await run('CREATE UNIQUE INDEX IF NOT EXISTS idx_words_id ON words(id)');
    await run('CREATE INDEX IF NOT EXISTS idx_words_next_review ON words(nextReview)');
    log.info('db.ready');
}

const ready = migrate();
ready.catch(err => log.error('db.migrate_failed', { err }));

// Запросы к словам ждут окончания миграции.
app.use(['/api/words', '/api/state', '/api/today', '/api/grammar-mistakes'], (req, res, next) => {
    ready.then(() => next(), (err) => res.status(500).json({ error: 'database not ready: ' + err.message }));
});

// SW — явный маршрут с правильным Content-Type и заголовками
// Раньше версию кеша в sw.js приходилось поднимать руками при каждом изменении
// фронтенда, а список файлов для кеша — дописывать. Забыл — и браузер ещё один
// запуск показывал старую версию. Теперь сервер подставляет и то и другое:
// версия — хеш содержимого всех файлов фронтенда, список — что лежит на диске.
function precacheList() {
    const list = ['/', '/index.html', '/manifest.json', '/icon-192.png', '/icon-512.png'];
    for (const [dir, ext] of [['css', '.css'], ['js', '.js'], ['decks', '.txt'], ['fonts', '.woff2']]) {
        const files = fs.readdirSync(path.join(__dirname, dir))
            .filter(f => f.endsWith(ext) && PUBLIC_PATTERN.test(`${dir}/${f}`))
            .sort();
        for (const f of files) list.push(`/${dir}/${f}`);
    }
    return list;
}

function assetVersion(list, swSource) {
    const hash = crypto.createHash('sha1').update(swSource);
    for (const url of list) {
        const file = url === '/' ? 'index.html' : url.slice(1);
        hash.update(url).update(fs.readFileSync(path.join(__dirname, file)));
    }
    return hash.digest('hex').slice(0, 12);
}

app.get('/sw.js', (req, res) => {
    const source = fs.readFileSync(path.join(__dirname, 'sw.js'), 'utf8');
    const list = precacheList();
    const body = source
        .replace('__ASSET_VERSION__', assetVersion(list, source))
        .replace('/*__PRECACHE__*/[]', JSON.stringify(list, null, 4));
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Service-Worker-Allowed', '/');
    res.send(body);
});

// Браузеры запрашивают /favicon.ico безусловно; отдаём PWA-иконку,
// чтобы запрос не превращался в 404 в логах.
app.get('/favicon.ico', (req, res) => {
    res.sendFile(path.join(__dirname, 'icon-96.png'));
});


// ============================================================
// TATOEBA PROXY — примеры предложений (обходим CORS)
// nob — норвежский букмол, rus — русский (коды ISO 639-3, как их ждёт Tatoeba).
// ============================================================
const TATOEBA_TIMEOUT = 8000;

app.get('/api/tatoeba', limiter, (req, res) => {
    const word = typeof req.query.word === 'string' ? req.query.word.trim() : '';
    if (!word || word.length > 100) return res.status(400).json({ error: 'Invalid word' });

    // Раньше ответ мог уйти дважды: таймаут отвечал 504, потом destroy() порождал
    // 'error', и обработчик пытался ответить 502 уже отправленному клиенту —
    // ERR_HTTP_HEADERS_SENT вылетал из колбэка и ронял весь сервер.
    let done = false;
    const reply = (status, body) => {
        if (done || res.headersSent) return;
        done = true;
        res.status(status).json(body);
    };

    const options = {
        hostname: 'tatoeba.org',
        path: `/en/api_v0/search?from=nob&to=rus&query=${encodeURIComponent(word)}&limit=6`,
        method: 'GET',
        headers: {
            'User-Agent': 'teach-me-norwegian/1.0 (self-hosted vocabulary trainer)',
            'Accept': 'application/json'
        },
        timeout: TATOEBA_TIMEOUT
    };

    let body = '';
    const proxyReq = https.request(options, (proxyRes) => {
        if (proxyRes.statusCode !== 200) {
            proxyRes.resume();
            mark('tatoeba', false, { err: `HTTP ${proxyRes.statusCode}` });
            log.warn('tatoeba.http', { st: proxyRes.statusCode, word });
            return reply(502, { error: 'Service unavailable' });
        }
        proxyRes.setEncoding('utf8');
        proxyRes.on('data', chunk => {
            body += chunk;
            if (body.length > 1024 * 1024) { // 1MB limit
                reply(413, { error: 'Response too large' });
                proxyReq.destroy();
            }
        });
        proxyRes.on('end', () => {
            try {
                const data = JSON.parse(body);
                if (!data.results || !Array.isArray(data.results)) {
                    throw new Error('Invalid response format');
                }
                mark('tatoeba', true);
                reply(200, { results: data.results.slice(0, 10) });
            } catch (e) {
                mark('tatoeba', false, { err: e });
                log.warn('tatoeba.bad_response', { word, err: e });
                reply(502, { error: 'Invalid response from service' });
            }
        });
    });

    proxyReq.on('error', (e) => {
        if (!done) {
            mark('tatoeba', false, { err: e });
            log.warn('tatoeba.failed', { word, err: e });
        }
        reply(502, { error: 'Tatoeba unavailable' });
    });

    proxyReq.on('timeout', () => {
        if (!done) {
            mark('tatoeba', false, { err: 'timeout' });
            log.warn('tatoeba.timeout', { word, ms: TATOEBA_TIMEOUT });
        }
        reply(504, { error: 'timeout' });
        proxyReq.destroy();
    });

    proxyReq.end();
});

// Озвучка через Piper (см. tts.js).
app.use(require('./tts').router);
app.use(require('./ordbok').router);
const lingu = require('./lingu');
lingu.deps.knownWords = async () => {
    await ready;
    return new Set((await all('SELECT original FROM words')).map(r => lingu.wordKey(r.original)));
};
app.use(lingu.router);
app.use(require('./suggest').router);
app.use(require('./check').router);
app.use(require('./coach').router);
app.use(monitor.router);

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// --- API ДЛЯ СЛОВ ---

const POS_VALUES = new Set(['', 'noun', 'verb', 'adj', 'other']);
const GENDER_VALUES = new Set(['', 'm', 'f', 'n']);
const FORM_KEYS = new Set(['defSg', 'indefPl', 'defPl', 'present', 'past', 'perfect', 'neuter', 'plural']);

function parseForms(raw) {
    try {
        const v = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw;
        if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
        const out = {};
        for (const [k, val] of Object.entries(v)) {
            if (FORM_KEYS.has(k) && typeof val === 'string' && val) out[k] = val.slice(0, 60);
        }
        return out;
    } catch {
        return {};
    }
}

function parseJsonArray(raw) {
    try {
        const v = JSON.parse(raw || '[]');
        return Array.isArray(v) ? v : [];
    } catch {
        return [];
    }
}

// Отдаём только те поля, которые знает клиент. SELECT * тащил бы наружу
// и мёртвые колонки старой английской версии (видео, фото в base64).
function rowToWord(row) {
    return {
        id: row.id,
        original: row.original,
        translate: row.translate,
        example: row.example || '',
        exampleTranslate: row.exampleTranslate || '',
        level: Number(row.level) || 0,
        nextReview: Number(row.nextReview) || 0,
        forgetStep: Number(row.forgetStep) || 0,
        tags: parseJsonArray(row.tags),
        sm2EF: Number(row.sm2EF) || 2.5,
        sm2Interval: Number(row.sm2Interval) || 1,
        sm2Reps: Number(row.sm2Reps) || 0,
        // Старые строки могли сохранить мусор до чистки на записи.
        history: parseJsonArray(row.history).filter(h => h && typeof h === 'object'),
        addedAt: Number(row.addedAt) || 0,
        pos: POS_VALUES.has(row.pos) ? row.pos : '',
        gender: GENDER_VALUES.has(row.gender) ? row.gender : '',
        forms: parseForms(row.forms),
        mnemonic: typeof row.mnemonic === 'string' ? row.mnemonic : '',
        fsrsS: Number(row.fsrsS) || 0,
        fsrsD: Number(row.fsrsD) || 0,
    };
}

app.get('/api/words', (req, res) => {
    db.all("SELECT * FROM words", [], (err, rows) => {
        if (err) {
            log.error('db.read_failed', { rid: req.rid, err });
            return res.status(500).json({ error: err.message });
        }
        res.json(rows.map(rowToWord));
    });
});

// Почему слово не принято — строка для журнала, или '' если всё в порядке.
// Раньше был только true/false: телефон получал 400 и повторял отправку
// каждые 30 с, а в журнале не было ни слова о том, какое поле не так.
function whyInvalid(w) {
    // tags are optional. The previous form ended with `w.tags?.every(...)`,
    // which evaluates to undefined when tags is absent — so a word without
    // tags failed validation, and because /api/sync validates with .every(),
    // a single such word rejected the entire deck with a 400.
    if (!w || typeof w !== 'object') return 'не объект';

    const tagsOk =
        w.tags === undefined ||
        w.tags === null ||
        (Array.isArray(w.tags) &&
            w.tags.every(t => typeof t === 'string' && t.length <= 50));

    const grammarOk =
        (w.pos === undefined || POS_VALUES.has(w.pos)) &&
        (w.gender === undefined || GENDER_VALUES.has(w.gender)) &&
        (w.forms === undefined || w.forms === null || (typeof w.forms === 'object' && !Array.isArray(w.forms)));

    const historyOk =
        w.history === undefined ||
        w.history === null ||
        (Array.isArray(w.history) && w.history.length <= 100);

    if (!(typeof w.id === 'number' && Number.isFinite(w.id))) return 'id';
    if (!(typeof w.original === 'string' && w.original.length <= 100)) return 'original';
    if (!(typeof w.translate === 'string' && w.translate.length <= 500)) return 'translate';
    if (!tagsOk) return 'tags';
    if (!historyOk) return 'history';
    if (!grammarOk) return 'pos/gender/forms';
    if (!(w.mnemonic === undefined || w.mnemonic === null || typeof w.mnemonic === 'string')) return 'mnemonic';
    const optNum = (v, lo, hi) => v === undefined || v === null || (typeof v === 'number' && v >= lo && v <= hi);
    if (!optNum(w.fsrsS, 0, 36500) || !optNum(w.fsrsD, 0, 10)) return 'fsrs';
    return '';
}

function validateWord(w) {
    return whyInvalid(w) === '';
}

// Запись в базу — одна транзакция. Одновременные запросы раньше пытались
// открыть транзакцию внутри транзакции и падали с SQLITE_ERROR, поэтому все
// записи идут через очередь.
let writeQueue = Promise.resolve();

const UPSERT_SQL = `
    INSERT INTO words (id, original, translate, example, exampleTranslate, level,
                       nextReview, forgetStep, tags, sm2EF, sm2Interval, sm2Reps,
                       history, addedAt, pos, gender, forms, mnemonic, fsrsS, fsrsD)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
        original = excluded.original, translate = excluded.translate,
        example = excluded.example, exampleTranslate = excluded.exampleTranslate,
        level = excluded.level, nextReview = excluded.nextReview,
        forgetStep = excluded.forgetStep, tags = excluded.tags,
        sm2EF = excluded.sm2EF, sm2Interval = excluded.sm2Interval,
        sm2Reps = excluded.sm2Reps, history = excluded.history,
        addedAt = excluded.addedAt, pos = excluded.pos,
        gender = excluded.gender, forms = excluded.forms,
        mnemonic = COALESCE(excluded.mnemonic, words.mnemonic),
        fsrsS = excluded.fsrsS,
        fsrsD = excluded.fsrsD`;

function wordParams(w) {
    return [
        w.id,
        String(w.original),
        String(w.translate),
        typeof w.example === 'string' ? w.example.slice(0, 1000) : '',
        typeof w.exampleTranslate === 'string' ? w.exampleTranslate.slice(0, 1000) : '',
        parseInt(w.level) || 0,
        Number(w.nextReview) || Date.now(),
        parseInt(w.forgetStep) || 0,
        JSON.stringify(Array.isArray(w.tags) ? w.tags : []),
        Number(w.sm2EF) || 2.5,
        Number(w.sm2Interval) || 1,
        parseInt(w.sm2Reps) || 0,
        JSON.stringify(Array.isArray(w.history) ? w.history.filter(h => h && typeof h === 'object' && Number.isFinite(h.ts)).slice(-30) : []),
        Number(w.addedAt) || 0,
        POS_VALUES.has(w.pos) ? (w.pos || '') : '',
        w.pos === 'noun' ? (w.gender || '') : '',
        JSON.stringify(parseForms(w.forms)),
        // Нет поля (клиент старше этой версии, закешированный service worker'ом) —
        // NULL, и запоминалка на сервере остаётся (COALESCE в UPSERT_SQL);
        // пустая строка — очистить.
        typeof w.mnemonic === 'string' ? w.mnemonic.slice(0, 300) : null,
        // Нет поля (старый клиент, страница из кеша) — 0, а не «оставить как
        // было»: старый клиент мог ответить на слово, и прежнее состояние уже
        // не совпадает с историей. 0 — клиент восстановит его из истории.
        typeof w.fsrsS === 'number' ? w.fsrsS : 0,
        typeof w.fsrsD === 'number' ? w.fsrsD : 0,
    ];
}

// { upserts, deletes } → одна транзакция.
function writeWords({ upserts = [], deletes = [] }) {
    const job = writeQueue.then(async () => {
        await run('BEGIN IMMEDIATE');
        try {
            for (const id of deletes) await run('DELETE FROM words WHERE id = ?', [id]);
            for (const w of upserts) {
                if (w.original && w.translate) await run(UPSERT_SQL, wordParams(w));
            }
            await run('COMMIT');
        } catch (err) {
            await run('ROLLBACK').catch(() => {});
            throw err;
        }
    });
    writeQueue = job.catch(() => {});
    return job;
}

const MAX_WORDS = 10000;

// Инкрементальная синхронизация: только изменённые и удалённые слова.
app.post('/api/words/batch', async (req, res) => {
    const { upserts = [], deletes = [] } = req.body ?? {};
    if (!Array.isArray(upserts) || !Array.isArray(deletes)) {
        return res.status(400).json({ error: 'upserts and deletes must be arrays' });
    }
    if (upserts.length > MAX_WORDS || deletes.length > MAX_WORDS) {
        return res.status(413).json({ error: 'Payload too large' });
    }
    const bad = upserts.findIndex(w => !validateWord(w));
    if (bad >= 0) {
        const w = upserts[bad];
        log.warn('sync.rejected', { rid: req.rid, why: whyInvalid(w), id: w?.id, word: w?.original, n: upserts.length });
        mark('sync', false, { err: `слово «${String(w?.original ?? '?').slice(0, 40)}»: ${whyInvalid(w)}` });
        return res.status(400).json({ error: 'Invalid word format', field: whyInvalid(w), id: typeof w?.id === 'number' ? w.id : null });
    }
    if (!deletes.every(id => typeof id === 'number' && Number.isFinite(id))) {
        log.warn('sync.rejected', { rid: req.rid, why: 'deletes' });
        return res.status(400).json({ error: 'Invalid id in deletes' });
    }
    try {
        await writeWords({ upserts, deletes });
        // Удаления — всегда с текстом слов: если слово пропало, по журналу
        // видно, когда и с какого устройства.
        if (upserts.length || deletes.length) {
            log.info('sync.batch', { rid: req.rid, upserts: upserts.length, deletes: deletes.length,
                deleted: deletes.length ? deletes.slice(0, 20) : undefined, dev: monitor.deviceOf(req.headers['user-agent']) });
        }
        mark('sync', true);
        res.json({ status: 'success', upserted: upserts.length, deleted: deletes.length });
    } catch (err) {
        log.error('sync.write_failed', { rid: req.rid, upserts: upserts.length, deletes: deletes.length, err });
        mark('sync', false, { err });
        res.status(500).json({ error: 'Ошибка синхронизации' });
    }
});

// ---------------------------------------------------------------------------
// Общее состояние: настройки и активность по дням
//
// POST /api/state присылает то, что знает браузер, и получает слияние:
// активность — максимум по каждому дню (каждое устройство считает свои
// ответы, сумма посчитала бы одни и те же дважды при повторной отправке),
// настройки — более поздние по updatedAt.
//
// activityEpoch — время последнего сброса активности (сброс прогресса,
// восстановление из бэкапа). Пришла эпоха новее серверной — активность
// заменяется присланной; старше — присланное игнорируется (это устройство
// ещё не знает о сбросе и вернуло бы старые дни); равная — максимум по дням.
// ---------------------------------------------------------------------------
const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_ACTIVITY_DAYS = 5000;

function validActivity(a) {
    if (!a || typeof a !== 'object' || Array.isArray(a)) return false;
    const entries = Object.entries(a);
    return entries.length <= MAX_ACTIVITY_DAYS && entries.every(([k, v]) =>
        DAY_KEY.test(k) && Number.isInteger(v) && v >= 0 && v <= 100000);
}

function validSettings(s) {
    return Boolean(s) && typeof s === 'object' && !Array.isArray(s) && JSON.stringify(s).length <= 10000;
}

async function readState() {
    const rows = await all('SELECT key, value FROM app_state');
    const out = { settings: null, activity: {}, activityEpoch: 0 };
    for (const { key, value } of rows) {
        try {
            if (key === 'settings') out.settings = JSON.parse(value);
            if (key === 'activity') out.activity = JSON.parse(value);
            if (key === 'activityEpoch') out.activityEpoch = Number(JSON.parse(value)) || 0;
        } catch { /* битое значение — как будто его нет */ }
    }
    return out;
}

// Сводка на сегодня — для напоминания на компьютере: сколько слов ждёт и
// занимался ли уже. Считается тем же модулем, что и кнопка «Продолжить»
// (лимит новых, пауза при долге), чтобы число совпадало с экраном.
// Значения по умолчанию — как DEFAULT_SETTINGS в js/store.js.
const TODAY_DEFAULTS = { newPerDay: 15, pauseNewAt: 100 };
app.get('/api/today', async (req, res) => {
    try {
        const [{ selectSession }, { toDayKey }] = await Promise.all([import('./js/srs.js'), import('./js/util.js')]);
        const words = (await all('SELECT * FROM words')).map(rowToWord);
        const st = await readState();
        const settings = { ...TODAY_DEFAULTS, ...(st.settings || {}) };
        const today = toDayKey();
        const introducedToday = words.filter(w => w.history[0]?.ts && toDayKey(w.history[0].ts) === today).length;
        const { reviews, fresh, paused } = selectSession(words, {
            newLimit: Number(settings.newPerDay) || 0,
            introducedToday,
            pauseNewAt: Number(settings.pauseNewAt) || 0,
        });
        const due = reviews.length + fresh.length;
        res.json({
            due, reviews: reviews.length, fresh: fresh.length, paused,
            answeredToday: Number(st.activity[today]) || 0,
            // ~8 с на повторение, новое слово — два задания.
            minutes: due ? Math.max(1, Math.round((reviews.length + fresh.length * 2) * 8 / 60)) : 0,
        });
    } catch (err) {
        log.error('today.failed', { rid: req.rid, err });
        res.status(500).json({ error: err.message });
    }
});

// Ошибки в роде и формах — для репетитора (`norsk-ord --list` на ThinkPad
// показывает их, чтобы объяснить правило). Последние 300, в app_state.
const GRAMMAR_KEY = 'grammarMistakes';
const GRAMMAR_MAX = 300;
const GRAMMAR_KINDS = new Set(['gender', 'forms']);
const shortStr = (v, max) => typeof v === 'string' && v.length <= max;

async function readGrammarMistakes() {
    const rows = await all('SELECT value FROM app_state WHERE key = ?', [GRAMMAR_KEY]);
    try {
        const list = rows.length ? JSON.parse(rows[0].value) : [];
        return Array.isArray(list) ? list : [];
    } catch { return []; }
}

app.get('/api/grammar-mistakes', async (req, res) => {
    try {
        const days = Number(req.query.days) || 0;
        const since = days > 0 ? Date.now() - days * 24 * 60 * 60 * 1000 : 0;
        res.json((await readGrammarMistakes()).filter(m => m.ts >= since));
    } catch (err) {
        log.error('grammar.read_failed', { rid: req.rid, err });
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/grammar-mistakes', async (req, res) => {
    const { id, original, kind, key = '', given = '', expected = '' } = req.body ?? {};
    if (!(typeof id === 'number' && Number.isFinite(id)) || !shortStr(original, 100) || !GRAMMAR_KINDS.has(kind)
        || !shortStr(key, 20) || !shortStr(given, 60) || !shortStr(expected, 60)) {
        return res.status(400).json({ error: 'Invalid mistake' });
    }
    const job = writeQueue.then(async () => {
        const list = await readGrammarMistakes();
        // Та же ошибка на том же слове в течение часа — не дубль: трудное
        // слово, вернувшееся в очередь, иначе вытеснило бы остальные.
        const now = Date.now();
        if (list.some(m => m.id === id && m.kind === kind && m.key === key && now - m.ts < 60 * 60 * 1000)) return;
        list.push({ id, original, kind, key, given, expected, ts: now });
        await run('INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
            [GRAMMAR_KEY, JSON.stringify(list.slice(-GRAMMAR_MAX))]);
    });
    writeQueue = job.catch(() => {});
    try {
        await job;
        log.info('grammar.mistake', { word: original, kind, key, given, expected });
        res.json({ ok: true });
    } catch (err) {
        log.error('grammar.write_failed', { rid: req.rid, err });
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/state', async (req, res) => {
    try {
        res.json(await readState());
    } catch (err) {
        log.error('state.read_failed', { rid: req.rid, err });
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/state', async (req, res) => {
    const { settings, activity, activityEpoch = 0 } = req.body ?? {};
    if (typeof activityEpoch !== 'number' || !Number.isFinite(activityEpoch) || activityEpoch < 0) {
        return res.status(400).json({ error: 'Invalid activityEpoch' });
    }
    if (settings !== undefined && !validSettings(settings)) {
        return res.status(400).json({ error: 'Invalid settings' });
    }
    if (activity !== undefined && !validActivity(activity)) {
        return res.status(400).json({ error: 'Invalid activity' });
    }
    // Через ту же очередь, что и слова: чтение-слияние-запись не должны
    // перемешаться с соседним запросом.
    const job = writeQueue.then(async () => {
        const cur = await readState();
        const put = (key, value) => run(
            'INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
            [key, JSON.stringify(value)]);
        if (activity && activityEpoch < cur.activityEpoch) {
            // Устройство не знает о сбросе активности — его дни не берём.
            log.info('state.stale_activity', { rid: req.rid, epoch: activityEpoch, server: cur.activityEpoch });
        }
        if (activity && activityEpoch >= cur.activityEpoch) {
            const merged = activityEpoch > cur.activityEpoch ? {} : { ...cur.activity };
            for (const [day, n] of Object.entries(activity)) merged[day] = Math.max(merged[day] || 0, n);
            cur.activity = merged;
            await put('activity', merged);
            if (activityEpoch > cur.activityEpoch) {
                log.warn('state.activity_replaced', { rid: req.rid, epoch: activityEpoch, days: Object.keys(activity).length });
                cur.activityEpoch = activityEpoch;
                await put('activityEpoch', activityEpoch);
            }
        }
        if (settings && (!cur.settings || (Number(settings.updatedAt) || 0) > (Number(cur.settings.updatedAt) || 0))) {
            cur.settings = settings;
            await put('settings', settings);
        }
        return cur;
    });
    writeQueue = job.catch(() => {});
    try {
        res.json(await job);
    } catch (err) {
        log.error('state.write_failed', { rid: req.rid, err });
        res.status(500).json({ error: 'Ошибка сохранения состояния' });
    }
});

// Ошибки разбора тела (битый JSON, слишком большое тело) — ответом JSON с кодом,
// а не HTML-страницей со стеком и путями файлов: клиент ждёт JSON.
app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = Number(err.status || err.statusCode) || 500;
    if (status >= 500) log.error('http.exception', { rid: req.rid, path: req.path, err });
    else log.warn('http.bad_request', { rid: req.rid, path: req.path, type: err.type, err: err.message });
    res.status(status).json({ error: status >= 500 ? 'internal error' : (err.type || 'bad request') });
});

// Слушать порт только при прямом запуске (`node server.js`).
// При импорте из тестов сервер подниматься не должен.
//
// 12.09.2026: вызов восстановлен. Он был с первого коммита, потом его обернули
// в эту проверку, а коммит 11e2a90 «add a deployment path» от 26.08.2026 снёс
// его целиком. С тех пор `npm start` и служба systemd молча завершались за
// треть секунды с кодом 0 — база подключалась, маршруты настраивались, порт
// никто не слушал. Приложением поэтому ни разу и не пользовались.
// ---------------------------------------------------------------------------
// Состояние для /api/health и страницы «Журнал»
// ---------------------------------------------------------------------------
// Версия — коммит git, из которого запущен сервер. Читаем файлы .git, а не
// запускаем git: служба работает в песочнице, и лишний процесс ни к чему.
function gitVersion() {
    try {
        const gitDir = path.join(__dirname, '.git');
        const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
        if (!head.startsWith('ref: ')) return head.slice(0, 7);
        const ref = head.slice(5);
        try { return fs.readFileSync(path.join(gitDir, ref), 'utf8').trim().slice(0, 7); } catch { /* в packed-refs */ }
        const line = fs.readFileSync(path.join(gitDir, 'packed-refs'), 'utf8').split('\n').find(l => l.endsWith(' ' + ref));
        return line ? line.slice(0, 7) : '';
    } catch { return ''; }
}
const VERSION = gitVersion();

function dirStats(dir, re) {
    try {
        const files = fs.readdirSync(dir).filter(f => re.test(f));
        let bytes = 0;
        let newest = 0;
        for (const f of files) {
            const st = fs.statSync(path.join(dir, f));
            bytes += st.size;
            newest = Math.max(newest, st.mtimeMs);
        }
        return { files: files.length, mb: Math.round(bytes / 104857.6) / 10, newest: Math.round(newest) };
    } catch { return null; }
}

const BACKUP_DIR = path.resolve(process.env.BACKUP_DIR || path.join(require('os').homedir(), 'Backups', 'teach-me-norwegian'));

async function healthStats() {
    await ready;
    const [{ n: words }] = await all('SELECT COUNT(*) AS n FROM words');
    const [{ n: due }] = await all('SELECT COUNT(*) AS n FROM words WHERE nextReview <= ?', [Date.now()]);
    const tts = require('./tts');
    const backups = dirStats(BACKUP_DIR, /^vocab-.*\.db$/);
    let dbMB = 0;
    try { dbMB = Math.round(fs.statSync(DB_PATH).size / 104857.6) / 10; } catch { /* нет файла */ }
    // Что стоит внимания — простыми словами, для страницы «Журнал».
    const attention = [];
    const h = require('./log').health;
    for (const [name, label] of [['ai', 'ИИ'], ['ordbok', 'Словарь Ordbøkene'], ['tts', 'Озвучка'], ['sync', 'Синхронизация'], ['translator', 'Переводчик']]) {
        const s = h[name];
        if (s && s.lastFail > s.lastOk) attention.push(`${label}: последний вызов не удался — ${s.lastError || 'без текста'}`);
    }
    if (backups && backups.files && Date.now() - backups.newest > 2 * 24 * 3600e3) attention.push('Бэкап базы старше двух дней');
    if (!backups) attention.push(`Каталог бэкапов недоступен: ${BACKUP_DIR}`);
    else if (backups.files === 0) attention.push('Бэкапов базы нет');
    const ttsStatus = tts.status();
    if (!ttsStatus.available) attention.push('Озвучка Piper не установлена — работает голос браузера');
    return {
        words, due, dbMB,
        tts: { ...ttsStatus, cache: dirStats(tts.cacheDir(), /\.wav$/) },
        ai: { configured: require('./ai').available() },
        backups,
        attention,
    };
}
monitor.deps.version = () => VERSION;
monitor.deps.stats = healthStats;

// Падение процесса — в журнал с текстом и стеком, затем выход: systemd
// перезапустит службу (Restart=on-failure). Без этого в журнале был только
// стек от Node без времени и контекста.
if (require.main === module) {
    process.on('uncaughtException', (err) => {
        log.error('crash', { err, stack: err?.stack?.split('\n').slice(0, 6).join(' | ') });
        process.exit(1);
    });
    // Как и Node по умолчанию: необработанный отказ — выход, systemd перезапустит;
    // жить дальше в неизвестном состоянии хуже.
    process.on('unhandledRejection', (err) => {
        log.error('unhandled_rejection', { err, stack: err?.stack?.split('\n').slice(0, 6).join(' | ') });
        process.exit(1);
    });
}

if (require.main === module) {
    const server = app.listen(PORT, HOST, async () => {
        let words = '?';
        try { await ready; words = (await all('SELECT COUNT(*) AS n FROM words'))[0].n; } catch { /* ошибка уже в журнале */ }
        log.info('start', { version: VERSION, node: process.version, addr: `${HOST}:${PORT}`, db: DB_PATH, words,
            ai: require('./ai').available(), tts: require('./tts').status().mode });
    });
    server.on('error', (err) => {
        log.error('listen_failed', { addr: `${HOST}:${PORT}`, err });
        process.exit(1);
    });
    // Остановка службы: дождаться текущих запросов и закрыть базу — WAL
    // сливается в основной файл, и бэкап копией файла не ловит полбазы.
    let stopping = false;
    const stop = (signal) => {
        if (stopping) return;
        stopping = true;
        log.info('stop', { signal, uptimeS: Math.round(process.uptime()) });
        const force = setTimeout(() => {
            log.warn('stop.forced', { why: 'запросы не завершились за 5 с' });
            process.exit(0);
        }, 5000);
        force.unref();
        server.close(() => db.close((err) => {
            if (err) log.warn('db.close_failed', { err });
            process.exit(0);
        }));
        server.closeIdleConnections?.();
    };
    process.on('SIGTERM', () => stop('SIGTERM'));
    process.on('SIGINT', () => stop('SIGINT'));
}

module.exports = { hostAllowed, app, db, validateWord, whyInvalid, ready, healthStats };