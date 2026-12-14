// Событие журнала → строка для человека. Без DOM — тестируется напрямую.
// Неизвестное событие показывается как есть: имя и поля.

const pad = (n) => String(n).padStart(2, '0');

export function timeLabel(ts, now = Date.now()) {
    const d = new Date(ts);
    const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const n = new Date(now);
    if (d.toDateString() === n.toDateString()) return hm;
    return `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${hm}`;
}

export function ago(ts, now = Date.now()) {
    if (!ts) return 'никогда';
    const s = Math.max(0, Math.round((now - ts) / 1000));
    if (s < 60) return 'только что';
    if (s < 3600) return `${Math.round(s / 60)} мин назад`;
    if (s < 86400) return `${Math.round(s / 3600)} ч назад`;
    return `${Math.round(s / 86400)} дн назад`;
}

const SUBSYSTEM = { ai: 'ИИ', ordbok: 'Словарь Ordbøkene', tts: 'Озвучка', sync: 'Синхронизация', translator: 'Переводчик', tatoeba: 'Tatoeba', client: 'Ошибки в браузере' };
export function subsystemName(key) { return SUBSYSTEM[key] || key; }

const TITLES = {
    'start': (f) => `Сервер запущен (версия ${f.version || '?'}, слов: ${f.words ?? '?'})`,
    'stop': () => 'Сервер остановлен',
    'crash': (f) => `Сервер упал: ${f.err}`,
    'unhandled_rejection': (f) => `Необработанная ошибка: ${f.err}`,
    'sync.batch': (f) => `Синхронизация: изменено ${f.upserts}, удалено ${f.deletes}${f.dev ? ` (${f.dev})` : ''}`,
    'sync.rejected': (f) => `Сервер не принял слово «${f.word ?? '?'}»: поле ${f.why}`,
    'sync.write_failed': (f) => `Не удалось записать слова в базу: ${f.err}`,
    'ai.ok': (f) => `ИИ ответил (${f.op}, ${f.model}, ${sec(f.total ?? f.ms)})`,
    'ai.model_failed': (f) => `ИИ: модель ${f.model} не ответила (${f.op}) — ${f.err}`,
    'ai.failed': (f) => `ИИ: ни одна модель не справилась (${f.op}) — ${f.err}`,
    'ai.budget_exhausted': (f) => `ИИ: кончилось время ожидания (${f.op})`,
    'ordbok.failed': (f) => `Словарь Ordbøkene не ответил на «${f.word}»: ${f.err}`,
    'tts.failed': (f) => `Озвучка не сработала для «${f.text}»: ${f.err}`,
    'tts.cache_pruned': (f) => `Кеш озвучки почищен: удалено ${f.removed}, осталось ${f.mb} МБ`,
    'tts.worker_disabled': (f) => `Озвучка перешла на медленный запасной путь: ${f.err}`,
    'import.screenshot': (f) => `Скриншот: найдено ${f.cards} (${f.via === 'ai' ? 'ИИ' : 'tesseract'}, ${sec(f.ms)})`,
    'import.no_words': () => 'Скриншот: слов не нашлось',
    'suggest': (f) => `Подсказка для «${f.word}»: перевод — ${f.translate}${f.dictionary === 'true' ? ', словарь есть' : ''}`,
    'check.word': (f) => `Проверка «${f.word}»: ${f.ok === 'true' ? 'всё верно' : `замечаний ${f.issues}`}`,
    'grammar.mistake': (f) => `Ошибка в форме «${f.word}»: ${f.given || '—'} вместо ${f.expected}`,
    'state.activity_replaced': () => 'Активность заменена (сброс или восстановление из бэкапа)',
    'security.unknown_host': (f) => `Отклонён запрос с чужим адресом ${f.host}`,
    'http': (f) => `${f.m} ${f.path} → ${f.st} (${f.ms} мс)${f.err ? ` — ${f.err}` : ''}`,
    'http.slow': (f) => `Медленно: ${f.m} ${f.path} — ${sec(f.ms)}`,
    'http.exception': (f) => `Ошибка в обработчике ${f.path}: ${f.err}`,
    'client.page.error': (f) => `Ошибка на странице${f.dev ? ` (${f.dev})` : ''}: ${f.msg}`,
    'client.sync.push_failed': (f) => `Браузер не смог отправить ответы${f.dev ? ` (${f.dev})` : ''}: ${f.msg}`,
    'client.sync.push_failed_offline': (f) => `Нет связи с сервером${f.dev ? ` (${f.dev})` : ''}${f.count ? ` ×${f.count}` : ''}`,
    'client.lesson.done': (f) => `Урок пройден${f.dev ? ` (${f.dev})` : ''}: ${f.msg}`,
};

function sec(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n)) return '?';
    return n < 1000 ? `${n} мс` : `${(n / 1000).toFixed(1)} с`;
}

export function titleOf(e) {
    const f = e.fields || {};
    const fn = TITLES[e.event];
    if (fn) {
        try { return fn(f); } catch { /* поле не того вида — как есть ниже */ }
    }
    if (e.event.startsWith('client.')) {
        return `${e.event.slice(7)}${f.dev ? ` (${f.dev})` : ''}: ${f.msg || ''}${f.count ? ` ×${f.count}` : ''}`;
    }
    const rest = Object.entries(f).filter(([k]) => k !== 'stack' && k !== 'rid').map(([k, v]) => `${k}=${v}`).join(' ');
    return `${e.event}${rest ? ' · ' + rest : ''}`;
}

// Журнал целиком — текстом, чтобы скопировать и прислать.
export function asText({ health, problems = [], recent = [], local = [] }, now = Date.now()) {
    const lines = [];
    if (health) {
        lines.push(`Тренажёр ${health.version || ''} · запущен ${ago(health.startedAt, now)} · слов ${health.words ?? '?'} · ждут ${health.due ?? '?'}`);
        lines.push(`Ошибок за сутки: ${health.errors24h ?? 0}, предупреждений: ${health.warnings24h ?? 0}`);
        for (const a of health.attention || []) lines.push(`! ${a}`);
    }
    const row = (e) => `${new Date(e.ts).toISOString()} ${e.level.toUpperCase()} ${e.event} ${JSON.stringify(e.fields || {})}`;
    if (problems.length) lines.push('', 'Проблемы:', ...problems.map(row));
    if (local.length) lines.push('', 'Это устройство:', ...local.map(e => `${new Date(e.ts).toISOString()} ${e.level.toUpperCase()} ${e.event} ${e.message}`));
    if (recent.length) lines.push('', 'Последние события:', ...recent.map(row));
    return lines.join('\n');
}
