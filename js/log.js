// Журнал браузера: ошибки и важные события уходят на сервер (POST /api/client-log)
// и попадают в общий журнал службы с пометкой client.* и устройством.
// Без DOM — тестируется напрямую (createLogger с подменёнными send/storage).
//
// Раньше ошибка на телефоне оставалась в консоли браузера, которую никто
// не открывает: «синхронизация не прошла» или «звук не играет» было видно
// только по тосту, и то не всегда.
//
// Правила:
//   - одинаковая запись (уровень + событие + текст), пока не отправлена, не
//     дублируется — растёт count: сбой синхронизации каждые 30 с офлайн
//     даёт одну запись, а не сотню;
//   - очередь не больше MAX_QUEUE, лишнее — самые старые; очередь лежит в
//     localStorage и переживает перезагрузку (офлайн, сервер перезапускался);
//   - отправка не чаще, чем позволяет пауза после неудачи (30 с → … → 10 мин);
//   - сервер ответил 400 — записи выбрасываются: повторять бессмысленно;
//   - сбой самой отправки журнала в журнал не пишется (иначе петля).

export const MAX_QUEUE = 50;
export const BATCH = 20;
export const RECENT = 50;
const MSG_MAX = 500;
const STACK_MAX = 1500;
const EVENT_RE = /^[a-z0-9][a-z0-9_.-]{0,39}$/;
const LEVELS = new Set(['info', 'warn', 'error']);
const STORAGE_KEY = 'pendingLogs';

function clip(s, max) {
    const t = String(s ?? '');
    return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

// Ошибка или что угодно → текст и стек.
export function describe(err) {
    if (err instanceof Error) return { message: `${err.name && err.name !== 'Error' ? err.name + ': ' : ''}${err.message}`, stack: err.stack || '' };
    if (err && typeof err === 'object' && 'message' in err) return { message: String(err.message), stack: '' };
    return { message: err === undefined ? '' : String(err), stack: '' };
}

export function createLogger({ send, storage = null, now = () => Date.now(), console: con = globalThis.console } = {}) {
    let queue = [];
    const recent = [];
    let retryAt = 0;
    let backoff = 0;
    let sending = null;

    try {
        const saved = JSON.parse(storage?.getItem(STORAGE_KEY) || '[]');
        if (Array.isArray(saved)) queue = saved.filter(e => e && LEVELS.has(e.level) && EVENT_RE.test(e.event)).slice(-MAX_QUEUE);
    } catch { /* битое — начинаем с пустой */ }

    function persist() {
        try { storage?.setItem(STORAGE_KEY, JSON.stringify(queue)); } catch { /* переполнено — живём в памяти */ }
    }

    function report(level, event, err, extra = {}) {
        try {
            if (!LEVELS.has(level)) level = 'warn';
            const ev = EVENT_RE.test(String(event)) ? String(event) : 'unknown';
            const { message, stack } = describe(err);
            const msg = clip(message, MSG_MAX);
            const entry = { level, event: ev, message: msg, ts: now() };
            if (stack) entry.stack = clip(stack, STACK_MAX);
            if (extra.rid) entry.rid = String(extra.rid);
            // Контекст — копией и коротким: кольцевая ссылка или огромный объект
            // в очереди сломали бы отправку всей очереди.
            if (extra.ctx && typeof extra.ctx === 'object') {
                let s = '';
                try { s = JSON.stringify(extra.ctx); } catch { s = ''; }
                if (s && s !== '{}') entry.ctx = s.length <= 400 ? JSON.parse(s) : { cut: s.slice(0, 400) };
            }
            if (typeof location !== 'undefined') entry.url = clip(location.pathname + location.hash, 200);

            recent.push({ level, event: ev, message: msg, ts: entry.ts });
            if (recent.length > RECENT) recent.shift();
            (level === 'error' ? con?.error : level === 'warn' ? con?.warn : con?.info)?.call(con, `[${ev}]`, message, extra.ctx || '');

            const same = queue.find(e => e.level === level && e.event === ev && e.message === msg);
            if (same) {
                same.count = (same.count || 1) + 1;
                same.ts = entry.ts;
            } else {
                queue.push(entry);
                if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE);
            }
            persist();
        } catch { /* журнал не должен ломать приложение */ }
    }

    // Отправляет накопленное. force — не ждать паузы после неудачи
    // (например, при возврате сети). Возвращает true, если очередь пуста.
    async function flush({ force = false } = {}) {
        if (sending) return sending;
        if (!queue.length) return true;
        if (!force && now() < retryAt) return false;
        const batch = queue.slice(0, BATCH);
        sending = (async () => {
            try {
                await null;   // ниже всё внутри промиса: sending уже присвоен, finally его сбросит
                const status = await send(JSON.stringify({ entries: batch }));
                if (status >= 200 && status < 300 || status === 400 || status === 413 || status === 403) {
                    // 400/413/403 — сервер не примет эти записи никогда: повтор не поможет.
                    if (status >= 400) con?.warn?.call(con, `[log] сервер отверг записи журнала (${status})`, batch);
                    queue = queue.filter(e => !batch.includes(e));
                    backoff = 0;
                    retryAt = 0;
                    persist();
                    return queue.length === 0;
                }
                throw new Error(`HTTP ${status}`);
            } catch {
                backoff = Math.min(backoff ? backoff * 2 : 30_000, 10 * 60_000);
                retryAt = now() + backoff;
                return false;
            } finally {
                sending = null;
            }
        })();
        return sending;
    }

    // Для закрытия вкладки (sendBeacon): что отправить сейчас, не меняя очередь.
    function beaconBody() {
        return queue.length ? JSON.stringify({ entries: queue.slice(0, BATCH) }) : null;
    }
    // sendBeacon принял — считаем отправленным.
    function dropBeaconed() {
        queue = queue.slice(BATCH);
        persist();
    }

    return {
        report,
        info: (event, msg, extra) => report('info', event, msg, extra),
        warn: (event, err, extra) => report('warn', event, err, extra),
        error: (event, err, extra) => report('error', event, err, extra),
        flush,
        beaconBody,
        dropBeaconed,
        pending: () => queue.length,
        recent: () => recent.slice().reverse(),
    };
}

// Общий журнал приложения. В тестах (нет window) отправка — пустышка.
const hasWindow = typeof window !== 'undefined';
export const clientLog = createLogger({
    storage: hasWindow ? (() => { try { return window.localStorage; } catch { return null; } })() : null,
    send: hasWindow
        ? async (body) => (await fetch('/api/client-log', {
            method: 'POST', body, headers: { 'Content-Type': 'text/plain' }, signal: AbortSignal.timeout(15000),
        })).status
        : async () => 200,
});

// Запрос к API не удался → поля для журнала: код, номер запроса на сервере
// (по нему находится строка в journalctl) и текст ошибки сервера.
export async function httpFailure(res) {
    let body = null;
    try { body = await res.clone().json(); } catch { /* не JSON */ }
    const err = new Error(`HTTP ${res.status}${body?.error ? ': ' + body.error : ''}`);
    err.status = res.status;
    err.rid = res.headers?.get?.('X-Request-Id') || '';
    err.body = body;
    return err;
}

// Сетевой сбой (офлайн, таймаут) — не ошибка кода, а предупреждение.
// TypeError бывает и ошибкой кода (undefined.length) — сетевой он только с
// текстом браузера о сети: Chrome «Failed to fetch», Firefox «NetworkError…»,
// Safari «Load failed».
export function isNetworkError(err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return true;
    return err?.name === 'TypeError' && /fetch|network|load failed/i.test(String(err.message));
}
