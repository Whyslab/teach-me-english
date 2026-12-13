// Режим «в наушниках»: русское слово → пауза, чтобы вспомнить → норвежское
// (голос Piper, без него — голос браузера) → следующее. Руки и глаза свободны:
// на прогулке, в дороге. Это практика: расписание не меняется.
//
// iPhone даёт играть звук без нажатия только элементу, который уже играл по
// нажатию. Поэтому один <audio> на весь режим: первый звук — в обработчике
// «Старт», дальше у него меняется src. Русский голос — speechSynthesis
// (на iPhone — «Milena»); нет русского голоса — слово только на экране.
import { state } from './store.js';
import { practiceQueue } from './srs.js';
import { displayWord } from './norsk.js';
import { $, openModal, closeModal, serverTtsUrl, showToast } from './ui.js';
import { clientLog } from './log.js';

const hf = { queue: [], i: 0, run: 0, playing: false, audio: null, heard: 0 };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Очередь: сначала то, что пора повторять, потом трудные (как в практике).
export function handsfreeQueue(words, now = Date.now()) {
    return practiceQueue(words.filter(w => w.translate && w.original), { now, size: 30 });
}

// Сколько ждать, если голос не скажет «закончил» (нет голоса, звук не дали):
// примерно по длине текста, не меньше секунды.
export function speechMs(text) {
    return Math.min(6000, 900 + String(text || '').length * 80);
}

function russianVoice() {
    const voices = window.speechSynthesis?.getVoices() || [];
    return voices.find(v => /^ru/i.test(v.lang)) || null;
}

function sayRussian(text) {
    return new Promise((resolve) => {
        const voice = russianVoice();
        if (!window.speechSynthesis || !voice || state.settings.muted) { setTimeout(resolve, speechMs(text)); return; }
        const u = new SpeechSynthesisUtterance(text);
        u.lang = voice.lang;
        u.voice = voice;
        const done = () => { clearTimeout(guard); resolve(); };
        const guard = setTimeout(done, speechMs(text) + 4000);   // onend на iPhone иногда не приходит
        u.onend = done;
        u.onerror = done;
        window.speechSynthesis.speak(u);
    });
}

function sayNorwegian(text) {
    return new Promise((resolve) => {
        if (state.settings.muted) { setTimeout(resolve, speechMs(text)); return; }
        const url = serverTtsUrl(text);
        if (!url) {
            if (!window.speechSynthesis) { setTimeout(resolve, speechMs(text)); return; }
            const u = new SpeechSynthesisUtterance(text);
            u.lang = 'nb-NO';
            const guard = setTimeout(resolve, speechMs(text) + 4000);
            u.onend = u.onerror = () => { clearTimeout(guard); resolve(); };
            window.speechSynthesis.speak(u);
            return;
        }
        const a = hf.audio;
        // Таймер — в hf: silence() его снимет, и старый шаг не сорвёт
        // обработчики следующему клипу на том же <audio>.
        clearTimeout(hf.guard);
        hf.guard = setTimeout(finish, 15000);
        function finish() {
            clearTimeout(hf.guard);
            if (a.onended === finish) a.onended = a.onerror = null;
            resolve();
        }
        a.onended = finish;
        a.onerror = () => { clientLog.warn('handsfree.audio_failed', `код ${a.error?.code}`); finish(); };
        a.src = url;
        a.play().catch((err) => {
            if (err?.name === 'AbortError') { finish(); return; }
            clientLog.report(err?.name === 'NotAllowedError' ? 'info' : 'warn', 'handsfree.play_failed', err);
            // iPhone не дал играть — скажет голос браузера, а не тишина.
            if (a.onended === finish) a.onended = a.onerror = null;
            clearTimeout(hf.guard);
            if (!window.speechSynthesis) { resolve(); return; }
            const u = new SpeechSynthesisUtterance(text);
            u.lang = 'nb-NO';
            const g2 = setTimeout(resolve, speechMs(text) + 4000);
            u.onend = u.onerror = () => { clearTimeout(g2); resolve(); };
            window.speechSynthesis.speak(u);
        });
    });
}

function render() {
    const w = hf.queue[hf.i];
    $('hf-count').textContent = hf.queue.length ? `${Math.min(hf.i + 1, hf.queue.length)} из ${hf.queue.length}` : '';
    $('hf-play').textContent = hf.playing ? 'Пауза' : hf.i > 0 ? 'Продолжить' : 'Старт';
    if (!w) { $('hf-ru').textContent = 'Слов для повторения нет'; $('hf-no').textContent = ''; }
}

async function loop() {
    const run = ++hf.run;
    while (hf.playing && hf.i < hf.queue.length) {
        const w = hf.queue[hf.i];
        $('hf-ru').textContent = w.translate;
        $('hf-no').textContent = '';
        render();
        await sayRussian(w.translate);
        if (run !== hf.run) return;
        await sleep(Number($('hf-gap').value) || 3500);
        if (run !== hf.run) return;
        $('hf-no').textContent = displayWord(w);
        await sayNorwegian(displayWord(w));
        if (run !== hf.run) return;
        hf.heard++;
        await sleep(1200);
        if (run !== hf.run) return;
        hf.i++;
    }
    if (hf.i >= hf.queue.length && hf.queue.length) {
        hf.playing = false;
        $('hf-ru').textContent = 'Круг пройден';
        $('hf-no').textContent = '';
        $('hf-play').textContent = 'Ещё круг';
        hf.i = 0;
        clientLog.info('handsfree.done', `${hf.heard} слов`);
    }
}

function silence() {
    hf.run++;   // текущий шаг цикла увидит новый номер и выйдет
    clearTimeout(hf.guard);
    try { window.speechSynthesis?.cancel(); } catch { /* нет синтеза */ }
    if (hf.audio) { hf.audio.pause(); hf.audio.onended = hf.audio.onerror = null; }
}

function open() {
    if (state.settings.muted) showToast('Звук выключен в настройках — слова будут только на экране.', 'info', 5000);
    hf.queue = handsfreeQueue(state.words);
    hf.i = 0;
    hf.heard = 0;
    hf.playing = false;
    hf.audio = hf.audio || new Audio();
    $('hf-ru').textContent = hf.queue.length ? 'Нажми «Старт» и надень наушники' : '';
    $('hf-no').textContent = '';
    render();
    openModal('hf-modal');
}

function toggle() {
    if (!hf.queue.length) return;
    hf.playing = !hf.playing;
    if (!hf.playing) { silence(); render(); return; }
    // Разблокировать звук на iPhone — прямо в обработчике нажатия: беззвучно
    // запустить элемент с первым словом (заодно оно скачается заранее).
    const url = serverTtsUrl(displayWord(hf.queue[hf.i]));
    if (url) {
        const a = hf.audio;
        a.muted = true;
        a.src = url;
        a.play().then(() => a.pause()).catch(() => {}).finally(() => { a.muted = false; });
    }
    try { window.speechSynthesis?.speak(new SpeechSynthesisUtterance('')); } catch { /* нет синтеза */ }
    loop();
}

function next() {
    if (!hf.queue.length) return;
    silence();
    hf.i = (hf.i + 1) % hf.queue.length;
    if (hf.playing) loop();
    else { $('hf-ru').textContent = hf.queue[hf.i].translate; $('hf-no').textContent = ''; render(); }
}

function stop() {
    silence();
    if (hf.playing || hf.heard) clientLog.info('handsfree.stop', `${hf.heard} слов`);
    hf.playing = false;
    hf.heard = 0;
    closeModal('hf-modal');
}

// Закрыли окно иначе (Esc, тап мимо) — звук не должен играть дальше.
const modal = document.getElementById('hf-modal');
if (modal) {
    new MutationObserver(() => {
        if (!modal.classList.contains('open') && (hf.playing || hf.heard)) stop();
    }).observe(modal, { attributes: true, attributeFilter: ['class'] });
}

export const handsfreeActions = {
    'open-handsfree'() { closeModal('settings-modal'); open(); },
    'hf-toggle'() { toggle(); },
    'hf-next'() { next(); },
    'hf-stop'() { stop(); },
};
