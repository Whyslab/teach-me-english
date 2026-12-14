// Страница «Журнал» (Настройки → Журнал и состояние): что сломалось и когда.
// Состояние сервера (/api/health), сохранённые предупреждения и ошибки,
// ошибки этого устройства, ещё не дошедшие до сервера, и последние события.
// Имя файла не logview.js: в EasyPrivacy (uBlock Origin по умолчанию) есть правило
// /logview.js — файл блокировался, импорт в main.js падал, и всё приложение
// оставалось пустым (14.12.2026). Новые имена сверять со списками фильтров.
import { $, openModal } from './ui.js';
import { escapeHtml } from './util.js';
import { clientLog } from './log.js';
import { titleOf, timeLabel, ago, subsystemName, asText } from './journal-core.js';

let last = null;
let request = 0;

const LEVEL_RU = { error: 'ошибка', warn: 'внимание', info: 'событие' };

function row(e, title) {
    return `<li class="lg-row lg-${e.level}">
        <span class="lg-time">${escapeHtml(timeLabel(e.ts))}</span>
        <span class="lg-level">${LEVEL_RU[e.level] || e.level}</span>
        <span class="lg-text">${escapeHtml(title)}</span>
    </li>`;
}

function list(items, empty) {
    return items.length ? `<ul class="lg-list">${items.join('')}</ul>` : `<p class="modal-note">${empty}</p>`;
}

function render() {
    const { health, problems, recent, error } = last;
    const local = clientLog.recent();
    const unsent = clientLog.pending();
    const parts = [];
    if (error) {
        parts.push(`<div class="lg-status lg-st-bad">Сервер не ответил: ${escapeHtml(error)}. Ниже — только то, что видно на этом устройстве.</div>`);
    } else {
        const attention = health.attention || [];
        parts.push(attention.length
            ? `<div class="lg-status lg-st-warn"><b>Стоит посмотреть</b><ul>${attention.map(a => `<li>${escapeHtml(a)}</li>`).join('')}</ul></div>`
            : '<div class="lg-status lg-st-ok">✓ Всё работает</div>');
        const subs = Object.entries(health.subsystems || {}).map(([k, s]) => {
            const bad = s.lastFail > s.lastOk;
            return `<li><span>${escapeHtml(subsystemName(k))}</span><span class="${bad ? 'lg-red' : 'lg-green'}">${bad
                ? `сбой ${escapeHtml(ago(s.lastFail))}` : `работает, ${escapeHtml(ago(s.lastOk))}`}</span></li>`;
        });
        const backup = health.backups?.newest ? ago(health.backups.newest) : 'нет';
        parts.push(`<ul class="lg-facts">
            <li><span>Версия</span><span>${escapeHtml(health.version || '?')}, запущен ${escapeHtml(ago(health.startedAt))}</span></li>
            <li><span>Слов</span><span>${health.words ?? '?'} · ждут ${health.due ?? '?'}</span></li>
            <li><span>За сутки</span><span>ошибок ${health.errors24h}, предупреждений ${health.warnings24h}</span></li>
            <li><span>Бэкап базы</span><span>${escapeHtml(backup)}</span></li>
            <li><span>Кеш озвучки</span><span>${health.tts?.cache ? `${health.tts.cache.mb} МБ, файлов ${health.tts.cache.files}` : '—'}</span></li>
            ${subs.join('')}
        </ul>`);
    }
    parts.push(`<h4>Это устройство${unsent ? ` · не отправлено ${unsent}` : ''}</h4>`,
        list(local.slice(0, 20).map(e => row(e, `${e.event}: ${e.message}`)), 'Ошибок не было.'));
    if (!error) {
        parts.push('<h4>Ошибки и предупреждения</h4>',
            list(problems.slice(0, 60).map(e => row(e, titleOf(e))), 'Пусто — ничего не ломалось.'));
        parts.push('<details class="lg-more"><summary>Последние события</summary>',
            list(recent.slice(0, 100).map(e => row(e, titleOf(e))), 'Событий пока нет.'), '</details>');
    }
    $('log-body').innerHTML = parts.join('');
}

export async function openLog() {
    openModal('log-modal');
    const my = ++request;
    $('log-body').innerHTML = '<p class="modal-note">Загружаю…</p>';
    clientLog.flush({ force: true });
    try {
        const [h, l] = await Promise.all(['/api/health', '/api/logs?limit=200'].map(async (u) => {
            const res = await fetch(u, { signal: AbortSignal.timeout(10000) });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return res.json();
        }));
        if (my !== request) return;
        last = { health: h, problems: l.problems || [], recent: l.recent || [] };
    } catch (err) {
        if (my !== request) return;
        last = { health: null, problems: [], recent: [], error: err.message };
    }
    render();
}

// Кнопка «Скопировать»: весь журнал текстом — прислать, когда что-то не так.
// Подтверждение — в role="status" рядом с кнопкой (видно и озвучивается).
let tipTimer = 0;
async function copyLog() {
    const tip = $('log-copy-tip');
    let ok = false;
    try {
        await navigator.clipboard.writeText(asText({ ...(last || {}), local: clientLog.recent() }));
        ok = true;
    } catch { /* нет доступа к буферу — скажем ниже */ }
    clearTimeout(tipTimer);
    tip.textContent = '';
    requestAnimationFrame(() => { tip.textContent = ok ? 'Скопировано' : 'Не удалось скопировать'; });
    tipTimer = setTimeout(() => { tip.textContent = ''; }, 2500);
}

export const logActions = {
    'open-log'() { openLog(); },
    'refresh-log'() { openLog(); },
    'copy-log'() { copyLog(); },
};
