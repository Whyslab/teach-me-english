#!/usr/bin/env node
// deploy/fsrs-migrate.js — разовый переход расписания с SM-2 на FSRS (13.12.2026).
//
// Для каждого отвеченного слова: состояние FSRS (стабильность, трудность) по
// истории ответов и новый срок повторения = последний ответ + интервал FSRS.
// Слово, забытое последним ответом («не помню»), сохраняет свой срок: оно
// и так вернётся через 10 минут или в следующий урок.
//
//   node deploy/fsrs-migrate.js            — только показать, что изменится
//   node deploy/fsrs-migrate.js --apply    — бэкап базы, затем запись
//
// Службу перед --apply лучше остановить: телефон с открытой старой страницей
// иначе может прислать старый срок для слова, которое как раз отвечает.
// Откат: остановить службу, вернуть файл бэкапа (путь печатается), удалить
// vocab.db-wal и vocab.db-shm, запустить.
const fs = require('fs');
const os = require('os');
const path = require('path');
const sqlite3 = require('sqlite3');

const ROOT = path.join(__dirname, '..');
const DB_PATH = path.resolve(ROOT, process.env.DATABASE_PATH || './vocab.db');
const BACKUP_DIR = path.resolve(process.env.FSRS_BACKUP_DIR || path.join(os.homedir(), '.local/share/teach-me-norwegian-backups'));
const DAY = 24 * 60 * 60 * 1000;

const q = (db, method, sql, params = []) => new Promise((resolve, reject) =>
    db[method](sql, params, function (err, rows) { if (err) reject(err); else resolve(rows ?? this); }));

// Пересчёт одного слова (без базы — проверяется тестом).
function plan(row, srs, fsrs, now = Date.now(), random = Math.random) {
    let history = [];
    try { history = JSON.parse(row.history || '[]'); } catch { /* битая — как пустая */ }
    history = Array.isArray(history) ? history.filter(h => h && Number.isFinite(h.ts)) : [];
    const st = srs.fsrsFromHistory(history);
    if (!st) return null;
    const last = srs.lastReview({ history });
    const out = { id: row.id, fsrsS: Math.round(st.s * 10000) / 10000, fsrsD: Math.round(st.d * 10000) / 10000,
        nextReview: row.nextReview, sm2Interval: row.sm2Interval, level: row.level };
    if (last && last.q > 0) {
        // Разброс ±10 %, как в живом ответе: слова одного дня не придут пачкой.
        const days = srs.fuzzInterval(fsrs.intervalDays(st.s), random);
        const leech = srs.lapses({ history }) >= srs.LEECH_LAPSES && srs.recallStreak({ history }) < srs.LEECH_CURED_STREAK;
        const interval = leech ? Math.min(days, srs.LEECH_MAX_INTERVAL) : days;
        // От последнего ответа, который двигал расписание (не от повтора в тот же день).
        const base = Math.max(...history.filter(h => !h.r || h.ts >= last.ts).map(h => h.ts));
        out.nextReview = base + interval * DAY;
        out.sm2Interval = interval;
        out.level = srs.levelFromInterval(interval);
    }
    return out;
}

async function main() {
    const apply = process.argv.includes('--apply');
    const srs = await import(path.join(ROOT, 'js', 'srs.js'));
    const fsrs = await import(path.join(ROOT, 'js', 'fsrs.js'));
    const db = new sqlite3.Database(DB_PATH);
    db.configure('busyTimeout', 10000);   // служба может держать базу — подождать, а не упасть
    try {
        const cols = new Set((await q(db, 'all', 'PRAGMA table_info(words)')).map(c => c.name));
        if (!cols.has('fsrsS')) throw new Error('В базе нет колонок FSRS — сначала запусти новую версию сервера (он добавит их сам).');
        const rows = await q(db, 'all', 'SELECT id, original, history, nextReview, sm2Interval, level FROM words');
        const now = Date.now();
        const plans = rows.map(r => ({ r, p: plan(r, srs, fsrs, now) })).filter(x => x.p);
        const dueBefore = rows.filter(r => r.nextReview <= now).length;
        const dueAfter = rows.length - plans.filter(x => x.p.nextReview > now).length - rows.filter(r => !plans.some(x => x.r === r) && r.nextReview > now).length;
        const week = (list) => list.filter(t => t > now && t <= now + 7 * DAY).length;
        console.log(`Слов: ${rows.length}, отвеченных: ${plans.length}.`);
        console.log(`Ждут сейчас: было ${dueBefore}, станет ${dueAfter}.`);
        console.log(`Придут в ближайшие 7 дней: было ${week(rows.map(r => r.nextReview))}, станет ${week(rows.map(r => plans.find(x => x.r === r)?.p.nextReview ?? r.nextReview))}.`);
        for (const { r, p } of plans.slice(0, 8)) {
            console.log(`  ${r.original}: ${new Date(r.nextReview).toISOString().slice(0, 10)} → ${new Date(p.nextReview).toISOString().slice(0, 10)} (S ${p.fsrsS.toFixed(1)} дн, D ${p.fsrsD.toFixed(1)})`);
        }
        // Числа сухого прогона приблизительные: сроки получают случайный разброс ±10 %.
        if (!apply) { console.log('Сухой прогон (числа ±: у сроков случайный разброс). Записать: --apply'); return; }

        fs.mkdirSync(BACKUP_DIR, { recursive: true });
        let backup = path.join(BACKUP_DIR, `vocab-${new Date().toISOString().slice(0, 10)}-before-fsrs.db`);
        if (fs.existsSync(backup)) backup = backup.replace(/\.db$/, `-${Date.now()}.db`);
        await q(db, 'run', 'VACUUM INTO ?', [backup]);
        console.log(`Бэкап: ${backup}`);
        // План — заново внутри транзакции: ответ, пришедший между сухим
        // подсчётом и записью, не будет затёрт сроком по старой истории.
        await q(db, 'run', 'BEGIN IMMEDIATE');
        try {
            const fresh = await q(db, 'all', 'SELECT id, original, history, nextReview, sm2Interval, level FROM words');
            const todo = fresh.map(r => plan(r, srs, fsrs, Date.now())).filter(Boolean);
            for (const p of todo) {
                await q(db, 'run', 'UPDATE words SET fsrsS = ?, fsrsD = ?, nextReview = ?, sm2Interval = ?, level = ? WHERE id = ?',
                    [p.fsrsS, p.fsrsD, p.nextReview, p.sm2Interval, p.level, p.id]);
            }
            await q(db, 'run', 'COMMIT');
            console.log(`Записано: ${todo.length} слов.`);
        } catch (err) {
            await q(db, 'run', 'ROLLBACK').catch(() => {});
            throw err;
        }
    } finally {
        await new Promise(r => db.close(r));
    }
}

if (require.main === module) {
    main().catch((err) => { console.error('Пересчёт не удался:', err.message); process.exit(1); });
}
module.exports = { plan };
