// Общие элементы интерфейса: тосты, подтверждения, модальные окна, звук, речь.
import { escapeHtml } from './util.js';
import { state } from './store.js';
import { clientLog } from './log.js';

export const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------
// Тосты. message — обычный текст; разметку передавать через { html }.
// ---------------------------------------------------------------------------
export function showToast(message, type = 'info', duration = 3500) {
    let container = $('toast-container');
    if (!container) {
        container = document.createElement('div');
        container.id = 'toast-container';
        document.body.appendChild(container);
    }
    const icons = { success: 'check', error: 'x', warning: 'alert', info: 'help' };
    const toast = document.createElement('div');
    toast.className = `toast toast-${icons[type] ? type : 'info'}`;
    toast.setAttribute('role', 'status');
    toast.innerHTML = `<span class="toast-icon"><svg class="ic"><use href="#i-${icons[type] || icons.info}"/></svg></span><span>${escapeHtml(message)}</span>`;
    toast.onclick = () => dismiss(toast);
    container.appendChild(toast);
    toast._timer = setTimeout(() => dismiss(toast), duration);
    return toast;
}

function dismiss(toast) {
    clearTimeout(toast._timer);
    toast.classList.add('toast-out');
    setTimeout(() => toast.remove(), 250);
}

// Подтверждение. messageHtml должен быть уже безопасным HTML.
export function showConfirm(messageHtml, confirmText = 'Подтвердить', cancelText = 'Отмена') {
    return new Promise(resolve => {
        const overlay = document.createElement('div');
        overlay.className = 'confirm-overlay';
        overlay.innerHTML = `
            <div class="confirm-box" role="alertdialog" aria-modal="true">
                <p>${messageHtml}</p>
                <div class="confirm-actions">
                    <button class="confirm-cancel">${escapeHtml(cancelText)}</button>
                    <button class="confirm-ok">${escapeHtml(confirmText)}</button>
                </div>
            </div>`;
        document.body.appendChild(overlay);
        const close = (val) => {
            overlay.remove();
            document.removeEventListener('keydown', onKey, true);
            resolve(val);
        };
        const onKey = (e) => {
            if (e.key === 'Escape') { e.stopImmediatePropagation(); close(false); }
            if (e.key === 'Enter') { e.preventDefault(); e.stopImmediatePropagation(); close(true); }
        };
        overlay.querySelector('.confirm-ok').onclick = () => close(true);
        overlay.querySelector('.confirm-cancel').onclick = () => close(false);
        overlay.onclick = (e) => { if (e.target === overlay) close(false); };
        document.addEventListener('keydown', onKey, true);
        overlay.querySelector('.confirm-ok').focus();
    });
}

// ---------------------------------------------------------------------------
// Модальные окна: .modal-overlay с id. Закрываются по фону, крестику и Esc.
// ---------------------------------------------------------------------------
export function openModal(id) {
    const m = $(id);
    if (!m) return;
    m.classList.add('open');
    // Фокус — внутрь окна, чтобы Tab и Esc работали с клавиатуры. В поле —
    // только с мышью: на телефоне фокус в поле открывает клавиатуру на пол-экрана
    // (настройки открывались с выскочившей клавиатурой). Окно «Новое слово»
    // ставит фокус в своё поле само.
    const inner = m.querySelector('.modal-inner') || m;
    const field = window.matchMedia?.('(hover: hover) and (pointer: fine)').matches
        && m.querySelector('input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=file]), textarea');
    if (!field && !inner.hasAttribute('tabindex')) inner.setAttribute('tabindex', '-1');
    setTimeout(() => (field || inner).focus({ preventScroll: true }), 50);
}

export function closeModal(id) {
    $(id)?.classList.remove('open');
}

export function topModal() {
    const open = [...document.querySelectorAll('.modal-overlay.open')];
    return open[open.length - 1] || null;
}

document.addEventListener('click', (e) => {
    const overlay = e.target.classList?.contains('modal-overlay') ? e.target : null;
    if (overlay) overlay.classList.remove('open');
});

// ---------------------------------------------------------------------------
// Звуковые эффекты
// ---------------------------------------------------------------------------
let audioCtx = null;

// Звуки ответа, как в Duolingo: короткий светлый «динь» на верный ответ,
// мягкий низкий на ошибку, восходящее арпеджио в конце урока.
// Ноты: [частота, начало в секундах, длительность].
const SOUNDS = {
    correct:  { type: 'triangle', gain: 0.16, notes: [[784, 0, 0.12], [1175, 0.09, 0.28]] },
    wrong:    { type: 'sine',     gain: 0.14, notes: [[220, 0, 0.16], [165, 0.12, 0.26]] },
    flip:     { type: 'sine',     gain: 0.06, notes: [[800, 0, 0.08]] },
    complete: { type: 'triangle', gain: 0.14, notes: [[523, 0, 0.16], [659, 0.12, 0.16], [784, 0.24, 0.16], [1047, 0.36, 0.45]] },
};

export function playSound(type) {
    if (state.settings.muted) return;
    const p = SOUNDS[type];
    if (!p) return;
    try {
        audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
        const ctx = audioCtx;
        // После сна или фона (iOS, Safari) контекст «засыпает» — будим.
        if (ctx.state === 'suspended') ctx.resume();
        const t0 = ctx.currentTime;
        for (const [freq, at, dur] of p.notes) {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = p.type;
            osc.frequency.setValueAtTime(freq, t0 + at);
            gain.gain.setValueAtTime(0.0001, t0 + at);
            gain.gain.exponentialRampToValueAtTime(p.gain, t0 + at + 0.015);
            gain.gain.exponentialRampToValueAtTime(0.0001, t0 + at + dur);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(t0 + at);
            osc.stop(t0 + at + dur + 0.02);
        }
    } catch { /* нет Web Audio — не страшно */ }
}

// ---------------------------------------------------------------------------
// Речь (букмол). Голос выбираем явно: одного lang мало — часть браузеров тогда
// читает норвежское слово английским голосом. nb/no/nn — разные коды одного
// языка у разных движков синтеза.
// ---------------------------------------------------------------------------
export const SPEECH_LANG = 'nb-NO';
let norwegianVoice = null;
let voiceWarningShown = false;

function pickNorwegianVoice() {
    if (!window.speechSynthesis) return null;
    const voices = window.speechSynthesis.getVoices();
    norwegianVoice =
        voices.find(v => /^nb([-_]|$)/i.test(v.lang)) ||
        voices.find(v => /^no([-_]|$)/i.test(v.lang)) ||
        voices.find(v => /^nn([-_]|$)/i.test(v.lang)) ||
        null;
    return norwegianVoice;
}

if (window.speechSynthesis) {
    pickNorwegianVoice();
    window.speechSynthesis.addEventListener?.('voiceschanged', pickNorwegianVoice);
}

// ---------------------------------------------------------------------------
// Основной путь — Piper на сервере (/api/tts): нейросетевой голос вместо
// роботизированного espeak, которым браузер на Linux озвучивает всё.
// Браузерная речь остаётся запасным вариантом, если Piper не установлен
// или сервер недоступен (офлайн).
// ---------------------------------------------------------------------------
let serverTts = null;          // null — ещё не проверяли, true/false — есть ли Piper
let currentAudio = null;

// Скорость речи из настроек: 1 — как у голоса, 0.6…1.4.
function speechRate(override) {
    const r = Number(override ?? state.settings.speechRate ?? 1);
    return Number.isFinite(r) && r > 0 ? Math.round(Math.min(1.4, Math.max(0.6, r)) * 20) / 20 : 1;
}

function ttsUrl(text, rate) {
    const q = `/api/tts?text=${encodeURIComponent(String(text).trim())}`;
    return rate === 1 ? q : `${q}&rate=${rate}`;
}

export async function initSpeech() {
    try {
        const res = await fetch('/api/tts/status');
        serverTts = res.ok && (await res.json()).available === true;
        if (!serverTts) clientLog.info('tts.browser_voice', `сервер без Piper (HTTP ${res.status})`);
    } catch (err) {
        clientLog.warn('tts.status_offline', err);
        serverTts = false;
    }
    return serverTts;
}

// Готовит звук заранее (например, следующей карточки), чтобы он играл сразу.
const prefetched = new Set();
export function prefetchSpeech(text) {
    if (!serverTts || !text) return;
    const url = ttsUrl(text, speechRate());
    if (prefetched.has(url)) return;
    prefetched.add(url);
    fetch(url).catch(() => prefetched.delete(url));
}

// Для режима «в наушниках» (handsfree.js): адрес звука Piper и есть ли он.
export function serverTtsUrl(text) { return serverTts ? ttsUrl(text, speechRate()) : null; }

// options.rate — проверить скорость до сохранения настроек.
export function speak(text, options = {}) {
    if (state.settings.muted || !text) return;
    stopSpeech();
    const rate = speechRate(options.rate);
    if (serverTts) {
        const audio = new Audio(ttsUrl(text, rate));
        currentAudio = audio;
        audio.play().catch((err) => {
            // Сервер не смог синтезировать — говорим браузерным голосом.
            // NotAllowedError — браузер не дал играть без нажатия (iPhone): не сбой.
            // AbortError — звук остановили следующим: тоже не сбой.
            if (err?.name !== 'AbortError') {
                clientLog.report(err?.name === 'NotAllowedError' ? 'info' : 'warn', 'tts.play_failed', err,
                    { ctx: { chars: String(text).length, media: audio.error?.code } });
            }
            if (currentAudio === audio) browserSpeak(text, rate);
        });
        return;
    }
    browserSpeak(text, rate);
}

function browserSpeak(text, rate = 1) {
    if (!window.speechSynthesis) return;
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = SPEECH_LANG;
    const voice = norwegianVoice || pickNorwegianVoice();
    if (voice) {
        utterance.voice = voice;
    } else if (!voiceWarningShown && window.speechSynthesis.getVoices().length > 0) {
        voiceWarningShown = true;
        showToast('Нет норвежского голоса. Для качественной озвучки установи Piper: deploy/install-voice.sh', 'warning', 7000);
    }
    utterance.rate = 0.9 * rate;
    window.speechSynthesis.speak(utterance);
}

export function stopSpeech() {
    if (currentAudio) {
        currentAudio.pause();
        currentAudio = null;
    }
    try { window.speechSynthesis?.cancel(); } catch { /* ignore */ }
}
