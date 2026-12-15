const DB_NAME = 'vice-fm';
const DB_VERSION = 2;
const S_TRACKS = 'tracks'; // enregistrements complets (avec blob MP3)
const S_INFO = 'info'; // métadonnées seules (sans blob) — lues au démarrage
const S_META = 'meta';
const FREQ_MIN = 87.5;
const FREQ_MAX = 108.0;
const FREQ_SLOTS = Math.round((FREQ_MAX - FREQ_MIN) * 10) + 1;
const READ_DURATION_TIMEOUT = 8000;
const ERR_TUNE_GUARD = 10000;

// Diagnostic : désactivé par défaut. Ajouter ?debug à l'URL pour l'activer.
const DEBUG = (() => {
  try { return new URLSearchParams(location.search).has('debug'); } catch (e) { return false; }
})();

let db = null;
let tracks = [];
let epoch = null;
let current = -1;
let powered = false;
let importBusy = false;
const urlMap = new Map();
let presets = [null, null, null, null, null, null];

const audio = new Audio();
audio.preload = 'auto';

const $ = (id) => document.getElementById(id);

const eventLog = [];
let switchCount = 0;
let intentionalPause = false;

function fmtStation(t) {
  if (!t) return '(aucune)';
  const f = Number.isFinite(t.freq) ? t.freq.toFixed(1) : '?';
  return `${f} «${t.name}»`;
}

function stripExt(name) {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(0, i) : name;
}

function fmtTime(v) {
  return Number.isFinite(v) ? v.toFixed(1) : '?';
}

function renderEventLog() {
  const box = $('debugLog');
  if (!box) return;
  box.textContent = DEBUG ? eventLog.slice(0, 8).join(String.fromCharCode(10)) : '';
}

function pushLog(line) {
  if (!DEBUG) return;
  eventLog.unshift(line);
  if (eventLog.length > 12) eventLog.length = 12;
  renderEventLog();
}

function logSwitch(origin, extra) {
  switchCount += 1;
  if (!DEBUG) return;
  const ts = new Date().toTimeString().slice(0, 8);
  const detail = `#${switchCount} origine=${origin}${extra ? ' | ' + extra : ''}`;
  console.log(`%c[VICE FM][SWITCH] ${detail}`, 'color:#ff2d95;font-weight:bold');
  pushLog(`${ts} SWITCH ${detail}`);
}

function logEvent(tag, detail) {
  if (!DEBUG) return;
  console.log(`[VICE FM][${tag}] ${detail}`);
}

function logNotable(tag, detail) {
  if (!DEBUG) return;
  const ts = new Date().toTimeString().slice(0, 8);
  console.log(`%c[VICE FM][${tag}] ${detail}`, 'color:#00e5ff');
  pushLog(`${ts} ${tag} ${detail}`);
}

function pauseAudio(where) {
  if (audio.paused) {
    logEvent('pause', `déjà en pause (${where}) — rien à faire`);
    return;
  }
  intentionalPause = true;
  logEvent('pause', `demande volontaire (${where})`);
  audio.pause();
}

// ---------- IndexedDB ----------

function tx(store, mode) {
  return db.transaction(store, mode).objectStore(store);
}
function req(r) {
  return new Promise((res, rej) => {
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
function txDone(t) {
  return new Promise((res, rej) => {
    t.oncomplete = () => res();
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error('transaction annulée'));
  });
}
function getAll(store) {
  return req(tx(store, 'readonly').getAll());
}
function get(store, key) {
  return req(tx(store, 'readonly').get(key));
}
function putMeta(key, val) {
  return req(tx(S_META, 'readwrite').put(val, key));
}
function getMeta(key) {
  return req(tx(S_META, 'readonly').get(key));
}
function putInfo(t) {
  return req(tx(S_INFO, 'readwrite').put(toInfo(t)));
}
function toInfo(t) {
  const { blob, ...meta } = t;
  return meta;
}
// Écrit le MP3 et ses métadonnées dans une seule transaction.
function putTrack(rec) {
  const t = db.transaction([S_TRACKS, S_INFO], 'readwrite');
  t.objectStore(S_TRACKS).put(rec);
  t.objectStore(S_INFO).put(toInfo(rec));
  return txDone(t);
}
function deleteTrack(id) {
  const t = db.transaction([S_TRACKS, S_INFO], 'readwrite');
  t.objectStore(S_TRACKS).delete(id);
  t.objectStore(S_INFO).delete(id);
  return txDone(t);
}
function clearAll() {
  const t = db.transaction([S_TRACKS, S_INFO, S_META], 'readwrite');
  t.objectStore(S_TRACKS).clear();
  t.objectStore(S_INFO).clear();
  t.objectStore(S_META).clear();
  return txDone(t);
}

function openDb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, DB_VERSION);
    r.onupgradeneeded = (ev) => {
      const d = r.result;
      if (!d.objectStoreNames.contains(S_TRACKS)) d.createObjectStore(S_TRACKS, { keyPath: 'id' });
      if (!d.objectStoreNames.contains(S_META)) d.createObjectStore(S_META);
      if (!d.objectStoreNames.contains(S_INFO)) {
        const info = d.createObjectStore(S_INFO, { keyPath: 'id' });
        // Migration v1 → v2 : copie des métadonnées sans les blobs.
        if (ev.oldVersion >= 1) {
          const cur = r.transaction.objectStore(S_TRACKS).openCursor();
          cur.onsuccess = () => {
            const c = cur.result;
            if (!c) return;
            info.put(toInfo(c.value));
            c.continue();
          };
        }
      }
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

// ---------- Utilitaires ----------

function readDuration(blob) {
  return new Promise((res) => {
    const a = new Audio();
    const url = URL.createObjectURL(blob);
    let settled = false;
    const finish = (d) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      a.removeAttribute('src');
      URL.revokeObjectURL(url);
      res(Number.isFinite(d) && d > 0 ? d : 0);
    };
    const timer = setTimeout(() => finish(0), READ_DURATION_TIMEOUT);
    a.preload = 'metadata';
    a.onloadedmetadata = () => finish(a.duration);
    a.onerror = () => finish(0);
    a.src = url;
  });
}

function slotFreq(slot) {
  return Math.round((FREQ_MIN + slot * 0.1) * 10) / 10;
}

function pickFreq(used) {
  for (let i = 0; i < 80; i++) {
    const f = slotFreq(Math.floor(Math.random() * FREQ_SLOTS));
    if (!used.has(f)) return f;
  }
  for (let slot = 0; slot < FREQ_SLOTS; slot++) {
    const f = slotFreq(slot);
    if (!used.has(f)) return f;
  }
  // Bande pleine : on partage une fréquence au hasard plutôt que de tout empiler sur 87.5.
  return slotFreq(Math.floor(Math.random() * FREQ_SLOTS));
}

function radioPos(t) {
  if (!epoch || !t || !t.duration) return 0;
  return ((Date.now() - epoch) / 1000 + (t.phase || 0)) % t.duration;
}

function fmtClock() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function signalLevel(t) {
  let h = 0;
  for (const c of t.id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return 2 + (h % 4);
}

function setCount(text) {
  const el = $('count');
  if (el) el.textContent = text;
}

function countLabel() {
  return `${tracks.length} station${tracks.length > 1 ? 's' : ''} en mémoire`;
}

// ---------- Bibliothèque ----------

async function loadLibrary() {
  const recs = await getAll(S_INFO);
  const used = new Set(recs.map((r) => r.freq).filter((f) => Number.isFinite(f)));
  for (const rec of recs) {
    let dirty = false;
    if (!Number.isFinite(rec.freq)) {
      rec.freq = pickFreq(used);
      used.add(rec.freq);
      dirty = true;
    }
    if (!Number.isFinite(rec.duration)) { rec.duration = 0; dirty = true; }
    if (!Number.isFinite(rec.phase)) { rec.phase = 0; dirty = true; }
    if (dirty) {
      try { await putInfo(rec); } catch (e) {}
    }
  }
  recs.sort((a, b) => a.freq - b.freq);
  tracks = recs;
  epoch = await getMeta('epoch');
  const savedPresets = await getMeta('presets');
  if (Array.isArray(savedPresets) && savedPresets.length === 6) presets = savedPresets;
  const vol = await getMeta('volume');
  if (Number.isFinite(vol)) {
    audio.volume = Math.min(1, Math.max(0, vol));
    $('vol').value = String(Math.round(audio.volume * 100));
  }
  if (!tracks.length) {
    $('importView').classList.remove('hidden');
    $('playerView').classList.add('hidden');
    return false;
  }
  $('importView').classList.add('hidden');
  $('playerView').classList.remove('hidden');
  setCount(countLabel());
  if (current < 0 || current >= tracks.length) {
    current = Math.floor(Math.random() * tracks.length);
  }
  paintPresets();
  paintStation();
  return true;
}

function paintPresets() {
  document.querySelectorAll('.preset').forEach((btn) => {
    const i = Number(btn.dataset.i);
    const id = presets[i];
    const t = id ? tracks.find((x) => x.id === id) : null;
    btn.textContent = t && Number.isFinite(t.freq) ? t.freq.toFixed(1) : String(i + 1);
    btn.classList.toggle('saved', !!t);
    btn.setAttribute(
      'aria-label',
      t ? `Mémoire ${i + 1} : ${fmtStation(t)}` : `Mémoire ${i + 1} (vide — appui long ou Maj+Entrée pour mémoriser)`
    );
  });
}

function paintNeedle() {
  const t = tracks[current];
  const needle = $('needle');
  if (!t || !needle) return;
  const freq = Number.isFinite(t.freq) ? t.freq : FREQ_MIN;
  const pct = Math.min(99, Math.max(1, ((freq - FREQ_MIN) / (FREQ_MAX - FREQ_MIN)) * 100));
  const dial = needle.parentElement;
  const dialW = dial ? dial.clientWidth : 0;
  needle.style.transform = `translateX(${(pct / 100) * dialW}px)`;
}

function paintStation() {
  const t = tracks[current];
  if (!t) return;
  const freq = Number.isFinite(t.freq) ? t.freq : FREQ_MIN;
  paintNeedle();
  $('freq').textContent = freq.toFixed(1);
  const level = signalLevel(t);
  document.querySelectorAll('#signal i').forEach((bar, i) => {
    bar.classList.toggle('a', i < level);
  });
  const label = `VICE FM ${freq.toFixed(1)}  •  ${t.name.toUpperCase()}  •  `;
  const rds = $('rds');
  rds.textContent = label + label;
  if (typeof rds.getAnimations === 'function') {
    rds.getAnimations().forEach((a) => {
      try { a.currentTime = 0; } catch (e) {}
    });
  }
}

let resizeRaf = 0;
function onResize() {
  if (resizeRaf) return;
  resizeRaf = requestAnimationFrame(() => {
    resizeRaf = 0;
    paintNeedle();
  });
}
window.addEventListener('resize', onResize);
window.addEventListener('orientationchange', onResize);

// Position d'antenne. Si on tombe dans les 3 dernières secondes, on repart
// au début du morceau (évite une fin immédiate prise pour une fin prématurée).
function seekPos(t) {
  const d = Number.isFinite(t.duration) && t.duration > 1 ? t.duration : 0;
  if (!d) return 0;
  const p = radioPos(t);
  return d - p < 3 ? 0 : p;
}

// ---------- Media Session ----------

function setupMediaHandlers() {
  if (!('mediaSession' in navigator)) return;
  const set = (action, fn) => {
    try { navigator.mediaSession.setActionHandler(action, fn); } catch (e) {}
  };
  set('previoustrack', prev);
  set('nexttrack', next);
  set('play', () => powerOn('écran verrouillé'));
  set('pause', () => powerOff('écran verrouillé'));
  set('seekbackward', null);
  set('seekforward', null);
  set('seekto', null);
  set('stop', null);
}

function syncMediaSession() {
  if (!('mediaSession' in navigator)) return;
  const t = tracks[current];
  if (t) {
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: t.name,
        artist: `VICE FM ${(Number.isFinite(t.freq) ? t.freq : FREQ_MIN).toFixed(1)}`,
        album: 'VICE FM · 1986',
      });
    } catch (e) {}
  }
  try { navigator.mediaSession.playbackState = powered && !audio.paused ? 'playing' : 'paused'; } catch (e) {}
}

// ---------- Lecture ----------

function startSrc(t, url) {
  const sameSrc = audio.src === url;
  logEvent('load', `${fmtStation(t)} | mêmeSrc=${sameSrc} | seek prévu → ${seekPos(t).toFixed(1)}s`);
  if (!sameSrc) {
    audio.src = url;
    audio.load();
  }
  const seek = () => {
    try {
      audio.currentTime = seekPos(t);
      logEvent('seek', `${fmtStation(t)} currentTime=${fmtTime(audio.currentTime)}s`);
    } catch (e) {
      logEvent('seek', `ÉCHEC du seek sur ${fmtStation(t)} : ${e && e.message}`);
    }
  };
  if (audio.readyState >= 1) seek();
  else {
    audio.addEventListener('loadedmetadata', () => {
      if (audio.src === url) seek();
    }, { once: true });
  }
  if (powered) {
    audio.play().catch((e) => {
      if (e && e.name === 'NotAllowedError') {
        powered = false;
        updatePowerUI();
      }
    });
  }
  syncMediaSession();
}

function releaseOtherUrls(keepId) {
  for (const [id, u] of urlMap) {
    if (id !== keepId) {
      URL.revokeObjectURL(u);
      urlMap.delete(id);
    }
  }
}

function playCurrent() {
  const t = tracks[current];
  if (!t) return;
  paintStation();
  const url = urlMap.get(t.id);
  if (url) {
    releaseOtherUrls(t.id);
    startSrc(t, url);
    return;
  }
  get(S_TRACKS, t.id)
    .then((rec) => {
      if (!rec || !rec.blob) {
        logNotable('LECTURE', `MP3 introuvable en base pour ${fmtStation(t)}`);
        return;
      }
      releaseOtherUrls(t.id);
      const u = URL.createObjectURL(rec.blob);
      urlMap.set(t.id, u);
      if (tracks[current] === t) startSrc(t, u);
    })
    .catch((e) => {
      logNotable('LECTURE', `lecture IndexedDB impossible pour ${fmtStation(t)} : ${e && e.message}`);
      if (powered) {
        powered = false;
        updatePowerUI();
      }
    });
}

// ---------- Souffle statique (WebAudio) ----------

let audioCtx = null;
let noiseGain = null;
let noiseSrc = null;

function ensureCtx() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!audioCtx) audioCtx = new AC();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch (e) {}
}

function staticNoise(on) {
  try {
    ensureCtx();
    if (!audioCtx) return;
    if (on) {
      if (!noiseGain) {
        const len = audioCtx.sampleRate;
        const buf = audioCtx.createBuffer(1, len, audioCtx.sampleRate);
        const d = buf.getChannelData(0);
        for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
        const src = audioCtx.createBufferSource();
        src.buffer = buf;
        src.loop = true;
        noiseGain = audioCtx.createGain();
        noiseGain.gain.value = 0;
        src.connect(noiseGain);
        noiseGain.connect(audioCtx.destination);
        src.start();
        noiseSrc = src;
      }
      const vol = Number.isFinite(audio.volume) ? audio.volume : 0.9;
      noiseGain.gain.cancelScheduledValues(audioCtx.currentTime);
      noiseGain.gain.setValueAtTime(0.1 * vol, audioCtx.currentTime);
    } else if (noiseGain) {
      const t0 = audioCtx.currentTime;
      const src = noiseSrc;
      const gain = noiseGain;
      gain.gain.setTargetAtTime(0, t0, 0.08);
      setTimeout(() => {
        try { src.stop(); } catch (e) {}
        try { gain.disconnect(); } catch (e) {}
      }, 300);
      noiseGain = null;
      noiseSrc = null;
    }
  } catch (e) {}
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

// ---------- Tuning ----------

let tuning = false;
let queuedTune = null;
let decodeRetries = 0;
let prematureEnds = 0;

async function tuneTo(idx, origin) {
  if (!tracks.length) {
    logEvent('tune', `IGNORÉ : aucune piste — origine=${origin || '?'}`);
    return;
  }
  if (tuning) {
    // Le dernier appui gagne : il sera joué dès la fin du tuning en cours.
    queuedTune = { idx, origin };
    logEvent('tune', `mis en file : idx ${idx} — origine=${origin || '?'}`);
    return;
  }
  tuning = true;
  try {
    const from = tracks[current];
    const fromIdx = current;
    current = ((idx % tracks.length) + tracks.length) % tracks.length;
    if (fromIdx !== current) {
      decodeRetries = 0;
      prematureEnds = 0;
    }
    logSwitch(origin || '?', `${fmtStation(from)} (idx ${fromIdx}) → ${fmtStation(tracks[current])} (idx ${current}) | powered=${powered}`);
    paintStation();
    if (!powered) {
      syncMediaSession();
      return;
    }
    staticNoise(true);
    pauseAudio('tuning');
    await sleep(380);
    playCurrent();
    staticNoise(false);
  } finally {
    tuning = false;
    if (queuedTune) {
      const q = queuedTune;
      queuedTune = null;
      tuneTo(q.idx, q.origin);
    }
  }
}

// En file d'attente, l'index cible se calcule par rapport à la station déjà visée.
function targetBase() {
  return queuedTune ? queuedTune.idx : current;
}
function next() {
  tuneTo(targetBase() + 1, 'bouton ⏭');
}
function prev() {
  tuneTo(targetBase() - 1, 'bouton ⏮');
}

// ---------- Marche / arrêt ----------

function isPlayingNow() {
  return powered && (!audio.paused || tuning);
}

function powerOn(origin) {
  if (!tracks.length || importBusy) {
    logEvent('power', `ON ignoré (pistes=${tracks.length}, importBusy=${importBusy})`);
    return;
  }
  ensureCtx();
  decodeRetries = 0;
  prematureEnds = 0;
  clearErrRetry();
  powered = true;
  updatePowerUI();
  logEvent('power', `ON — origine=${origin || '?'}`);
  playCurrent();
}

function powerOff(origin) {
  powered = false;
  clearErrRetry();
  logEvent('power', `OFF — origine=${origin || '?'} | ${fmtStation(tracks[current])} currentTime=${fmtTime(audio.currentTime)}`);
  pauseAudio('power off');
  staticNoise(false);
  try { if (audioCtx && audioCtx.state === 'running') audioCtx.suspend(); } catch (e) {}
  updatePowerUI();
}

function updatePowerUI() {
  const on = isPlayingNow();
  const btn = $('powerBtn');
  btn.classList.toggle('on', on);
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  $('onair').style.opacity = on ? '1' : '0.25';
  if (document.body) document.body.classList.toggle('off', !on);
  if ('mediaSession' in navigator) {
    try { navigator.mediaSession.playbackState = on ? 'playing' : 'paused'; } catch (e) {}
  }
}

// ---------- Import ----------

function setImportUi(active) {
  $('importing').classList.toggle('hidden', !active);
  $('emptyMsg').classList.toggle('hidden', active);
}

async function importFiles(fileList) {
  if (importBusy) return;
  const files = [...fileList].filter((f) => (f.type || '').startsWith('audio') || f.name.toLowerCase().endsWith('.mp3'));
  if (!files.length) return;
  importBusy = true;
  const wasEmpty = !tracks.length;
  const currentId = tracks[current] ? tracks[current].id : null;
  const fromPlayer = !$('playerView').classList.contains('hidden');
  setImportUi(true);
  const used = new Set(tracks.map((t) => t.freq).filter((f) => Number.isFinite(f)));
  let done = 0;
  let failed = 0;
  let quotaHit = false;
  try {
    for (const f of files) {
      const msg = `Import ${done + failed + 1}/${files.length} — ${f.name}`;
      $('importStatus').textContent = msg;
      $('importBar').style.width = `${((done + failed) / files.length) * 100}%`;
      if (fromPlayer) setCount(msg);
      const duration = await readDuration(f);
      const t = {
        id: `${Date.now()}-${done}-${Math.floor(Math.random() * 1e9).toString(36)}`,
        name: stripExt(f.name),
        freq: pickFreq(used),
        duration,
        phase: Math.random() * 86400,
        addedAt: Date.now() + done,
        blob: f,
      };
      try {
        await putTrack(t);
      } catch (e) {
        failed += 1;
        logNotable('IMPORT', `échec écriture ${f.name} : ${e && e.name}`);
        if (e && e.name === 'QuotaExceededError') {
          quotaHit = true;
          break;
        }
        continue;
      }
      used.add(t.freq);
      done += 1;
      $('importBar').style.width = `${((done + failed) / files.length) * 100}%`;
    }
    if (done && epoch == null) {
      epoch = Date.now();
      await putMeta('epoch', epoch);
    }
    if (navigator.storage && navigator.storage.persist) {
      try { await navigator.storage.persist(); } catch (e) {}
    }
  } catch (e) {
    logNotable('IMPORT', `import interrompu : ${e && e.message}`);
  } finally {
    importBusy = false;
    setImportUi(false);
    $('fileInput').value = '';
    $('fileInput2').value = '';
  }

  if (failed) {
    const skipped = files.length - done;
    alert(
      quotaHit
        ? `Stockage plein : ${done} station(s) importée(s), ${skipped} ignorée(s). Libère de l'espace puis réessaie.`
        : `${done} station(s) importée(s), ${skipped} n'ont pas pu être enregistrée(s).`
    );
  }

  current = -1;
  try {
    await loadLibrary();
  } catch (e) {
    logNotable('IMPORT', `rechargement impossible : ${e && e.message}`);
    return;
  }
  if (currentId) {
    const idx = tracks.findIndex((t) => t.id === currentId);
    if (idx >= 0) current = idx;
  }
  if (current < 0 && tracks.length) current = Math.floor(Math.random() * tracks.length);
  paintPresets();
  paintStation();
  if ($('stationList') && !$('stationList').classList.contains('hidden')) renderStationList();
  if (wasEmpty && tracks.length) {
    powerOn('fin import');
  }
}

$('importBtn').addEventListener('click', () => $('fileInput').click());
$('addBtn').addEventListener('click', () => $('fileInput2').click());
$('fileInput').addEventListener('change', (e) => importFiles(e.target.files));
$('fileInput2').addEventListener('change', (e) => importFiles(e.target.files));

$('powerBtn').addEventListener('click', async () => {
  if (navigator.storage && navigator.storage.persist) {
    try { await navigator.storage.persist(); } catch (e) {}
  }
  // Ce qui compte est ce que l'utilisateur voit : si la radio est muette, ⏻ la rallume.
  if (isPlayingNow()) powerOff('bouton power');
  else powerOn('bouton power');
});
$('nextBtn').addEventListener('click', next);
$('prevBtn').addEventListener('click', prev);

$('vol').addEventListener('input', (e) => {
  audio.volume = Math.min(1, Math.max(0, Number(e.target.value) / 100));
});
$('vol').addEventListener('change', (e) => {
  putMeta('volume', Number(e.target.value) / 100).catch(() => {});
});

// ---------- Presets & réglages ----------

function attachLongPress(el, onLong, ms = 550) {
  let timer = null;
  let fired = false;
  el.addEventListener('pointerdown', () => {
    fired = false;
    timer = setTimeout(() => {
      fired = true;
      onLong();
    }, ms);
  });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((t) =>
    el.addEventListener(t, () => {
      if (timer) clearTimeout(timer);
      timer = null;
    })
  );
  el.addEventListener('click', (e) => {
    if (fired) {
      e.stopImmediatePropagation();
      e.preventDefault();
    }
  }, true);
  el.addEventListener('contextmenu', (e) => e.preventDefault());
}

async function savePreset(i) {
  const t = tracks[current];
  if (!t) return;
  presets[i] = t.id;
  try { await putMeta('presets', presets); } catch (e) {}
  paintPresets();
  const btn = document.querySelectorAll('.preset')[i];
  if (btn) {
    btn.classList.add('flash');
    setTimeout(() => btn.classList.remove('flash'), 500);
  }
}

function gotoPreset(i) {
  const id = presets[i];
  if (!id) return;
  const idx = tracks.findIndex((t) => t.id === id);
  if (idx >= 0) tuneTo(idx, `preset ${i + 1}`);
}

document.querySelectorAll('.preset').forEach((btn) => {
  const i = Number(btn.dataset.i);
  attachLongPress(btn, () => savePreset(i));
  btn.addEventListener('click', (e) => {
    if (e.shiftKey) savePreset(i);
    else gotoPreset(i);
  });
  btn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.shiftKey) {
      e.preventDefault();
      savePreset(i);
    }
  });
});

function toggleService() {
  const box = $('service');
  box.classList.toggle('hidden');
  $('logoBtn').setAttribute('aria-expanded', box.classList.contains('hidden') ? 'false' : 'true');
}
attachLongPress($('logoBtn'), toggleService);
$('logoBtn').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    toggleService();
  }
});

// ---------- Événements audio ----------

audio.addEventListener('play', () => {
  updatePowerUI();
  logEvent('play', `${fmtStation(tracks[current])} currentTime=${fmtTime(audio.currentTime)}`);
});

audio.addEventListener('pause', () => {
  if (intentionalPause) {
    intentionalPause = false;
    logEvent('pause', `volontaire (app) | ${fmtStation(tracks[current])} currentTime=${fmtTime(audio.currentTime)}`);
  } else if (audio.ended) {
    // Pause automatique de fin de morceau : gérée par 'ended'.
  } else if (powered && !tuning) {
    // Interruption iOS (appel, Siri, autre app) : la radio passe à l'état éteint
    // pour que l'interface et le bouton ⏻ restent cohérents.
    logNotable('PAUSE-EXTERNE', `${fmtStation(tracks[current])} currentTime=${fmtTime(audio.currentTime)} — interruption système`);
    powered = false;
    clearErrRetry();
    staticNoise(false);
  }
  updatePowerUI();
});

document.addEventListener('visibilitychange', () => {
  logEvent('visibility', `${document.hidden ? 'page cachée' : 'page au premier plan'} | paused=${audio.paused} | ${fmtStation(tracks[current])}`);
  if (!document.hidden) paintNeedle();
});

let playingSince = 0;
let lastErrTune = 0;
let errRetryTimer = null;

function clearErrRetry() {
  if (errRetryTimer) {
    clearTimeout(errRetryTimer);
    errRetryTimer = null;
  }
}

function saveDuration(t, d) {
  if (!t || !Number.isFinite(d) || d <= 0) return;
  t.duration = d;
  putInfo(t).catch(() => {});
}

function correctDurationFromEnd(t) {
  if (!t) return;
  const d = audio.duration;
  const end = audio.currentTime;
  let newDur = null;
  if (Number.isFinite(d) && d > 0 && Math.abs(d - t.duration) > 1) newDur = d;
  else if (Number.isFinite(end) && end > 1 && t.duration - end > 2) newDur = end;
  if (newDur) saveDuration(t, newDur);
}

audio.addEventListener('ended', () => {
  const t = tracks[current];
  const elapsed = Date.now() - playingSince;
  const premature = elapsed < 2500;
  if (!powered) {
    logEvent('ended', `ignoré (radio éteinte) | ${fmtStation(t)}`);
    updatePowerUI();
    return;
  }
  correctDurationFromEnd(t);
  logEvent('ended', `${fmtStation(t)} | durée=${t ? t.duration : '?'} | écoulé=${elapsed}ms | ${premature ? 'FIN PRÉMATURÉE' : 'fin normale'}`);
  if (premature && prematureEnds < 1) {
    prematureEnds += 1;
    logNotable('FIN-PRÉMATURÉE', `${fmtStation(t)} — durée corrigée, re-seek de la même station`);
    playCurrent();
    return;
  }
  tuneTo(current + 1, 'AUTO: fin de morceau');
});

function recoverDecode(t) {
  const url = urlMap.get(t.id);
  if (!url) return false;
  const base = Number.isFinite(audio.currentTime) && audio.currentTime > 0 ? audio.currentTime + 3 : seekPos(t);
  const dur = Number.isFinite(t.duration) && t.duration > 1 ? t.duration : Infinity;
  const skipTo = Math.max(0, Math.min(base, dur - 1));
  audio.src = url;
  audio.load();
  audio.addEventListener('loadedmetadata', () => {
    try { audio.currentTime = skipTo; } catch (e) {}
    if (powered) audio.play().catch(() => {});
  }, { once: true });
  return true;
}

audio.addEventListener('error', () => {
  const err = audio.error;
  const t = tracks[current];
  if (!audio.getAttribute('src')) return; // src retiré volontairement (reset / suppression)
  logNotable('ERREUR-AUDIO', `code=${err ? err.code : '?'} | ${fmtStation(t)} | currentTime=${fmtTime(audio.currentTime)}`);
  if (err && err.code === 3 && t) {
    t.decodeErrors = (t.decodeErrors || 0) + 1;
    putInfo(t).catch(() => {});
    if (decodeRetries < 3) {
      decodeRetries += 1;
      logNotable('RÉCUPÉRATION', `frame MP3 corrompue → saut de +3s (tentative ${decodeRetries}/3)`);
      if (recoverDecode(t)) return;
    }
  }
  if (!powered) return;
  if (tracks.length < 2) {
    powered = false;
    updatePowerUI();
    return;
  }
  const now = Date.now();
  const wait = ERR_TUNE_GUARD - (now - lastErrTune);
  if (wait > 0) {
    // Garde anti-zapping en rafale : on reprogramme au lieu de laisser la radio muette.
    logEvent('error', `zapping différé de ${wait}ms (garde)`);
    clearErrRetry();
    errRetryTimer = setTimeout(() => {
      errRetryTimer = null;
      if (!powered) return;
      lastErrTune = Date.now();
      tuneTo(current + 1, 'AUTO: erreur audio (différé)');
    }, wait);
    return;
  }
  lastErrTune = now;
  tuneTo(current + 1, 'AUTO: erreur audio');
});

audio.addEventListener('durationchange', () => {
  const t = tracks[current];
  if (!t || !audio.src) return;
  const d = audio.duration;
  if (!Number.isFinite(d) || d <= 0 || Math.abs(d - t.duration) < 1) return;
  const willReseek = !audio.paused && audio.currentTime > d - 0.5;
  logEvent('durationchange', `${fmtStation(t)} ${t.duration} → ${d.toFixed(1)} | re-seek=${willReseek}`);
  saveDuration(t, d);
  if (willReseek) {
    try { audio.currentTime = seekPos(t); } catch (e) {}
  }
});

let durSyncTimer = null;

audio.addEventListener('playing', () => {
  playingSince = Date.now();
  updatePowerUI();
  if (durSyncTimer) clearTimeout(durSyncTimer);
  durSyncTimer = setTimeout(() => {
    durSyncTimer = null;
    const t = tracks[current];
    if (!t || !powered || audio.paused) return;
    // Lecture stable : on remet les compteurs de récupération à zéro.
    decodeRetries = 0;
    prematureEnds = 0;
    const d = audio.duration;
    if (!Number.isFinite(d) || d <= 0 || Math.abs(d - t.duration) <= 1) return;
    saveDuration(t, d);
  }, 1500);
});

setupMediaHandlers();
syncMediaSession();

// ---------- Gestion des pistes ----------

function renderStationList() {
  const box = $('stationList');
  box.innerHTML = '';
  if (!tracks.length) {
    const empty = document.createElement('div');
    empty.className = 'st-row';
    const txt = document.createElement('span');
    txt.className = 'st-name';
    txt.textContent = 'Aucune station en mémoire';
    empty.appendChild(txt);
    box.appendChild(empty);
    return;
  }
  for (const t of tracks) {
    const row = document.createElement('div');
    row.className = 'st-row';
    const f = document.createElement('span');
    f.className = 'st-freq';
    f.textContent = Number.isFinite(t.freq) ? t.freq.toFixed(1) : '--.-';
    const n = document.createElement('span');
    n.className = 'st-name';
    n.textContent = (t.decodeErrors ? `⚠ (${t.decodeErrors}) ` : '') + t.name;
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'st-del';
    del.setAttribute('aria-label', `Supprimer ${t.name}`);
    del.textContent = '✕';
    del.addEventListener('click', () => deleteStation(t.id));
    row.append(f, n, del);
    box.appendChild(row);
  }
}

async function deleteStation(id) {
  const t = tracks.find((x) => x.id === id);
  if (!t || importBusy) return;
  const freqTxt = Number.isFinite(t.freq) ? t.freq.toFixed(1) : '?';
  if (!confirm(`Supprimer la station ${freqTxt} — ${t.name} ?`)) return;
  const wasCurrent = current >= 0 && tracks[current] && tracks[current].id === id;
  if (wasCurrent) {
    pauseAudio('suppression station courante');
    audio.removeAttribute('src');
    audio.load();
    staticNoise(false);
  }
  const u = urlMap.get(id);
  if (u) {
    URL.revokeObjectURL(u);
    urlMap.delete(id);
  }
  try { await deleteTrack(id); } catch (e) {}
  const idx = tracks.findIndex((x) => x.id === id);
  if (idx >= 0) tracks.splice(idx, 1);
  presets = presets.map((p) => (p === id ? null : p));
  try { await putMeta('presets', presets); } catch (e) {}
  paintPresets();
  renderStationList();
  setCount(countLabel());
  if (!tracks.length) {
    powered = false;
    updatePowerUI();
    current = -1;
    epoch = null;
    try { await putMeta('epoch', null); } catch (e) {}
    $('stationList').classList.add('hidden');
    $('service').classList.add('hidden');
    $('playerView').classList.add('hidden');
    $('importView').classList.remove('hidden');
    return;
  }
  if (wasCurrent) {
    current = Math.min(idx < 0 ? 0 : idx, tracks.length - 1);
    if (powered) {
      tuneTo(current, 'AUTO: station courante supprimée');
    } else {
      paintStation();
    }
  } else if (idx >= 0 && current > idx) {
    current -= 1;
  }
}

$('listBtn').addEventListener('click', () => {
  const box = $('stationList');
  const opening = box.classList.contains('hidden');
  if (opening) renderStationList();
  box.classList.toggle('hidden', !opening);
  $('listBtn').setAttribute('aria-expanded', opening ? 'true' : 'false');
});

$('resetBtn').addEventListener('click', async () => {
  if (importBusy) {
    alert('Import en cours — attends la fin avant de tout effacer.');
    return;
  }
  const ok = confirm('Effacer toutes les stations de VICE FM ?');
  if (!ok) return;
  powerOff('reset');
  audio.removeAttribute('src');
  audio.load();
  for (const u of urlMap.values()) URL.revokeObjectURL(u);
  urlMap.clear();
  $('stationList').innerHTML = '';
  $('stationList').classList.add('hidden');
  try { await clearAll(); } catch (e) {}
  epoch = null;
  current = -1;
  tracks = [];
  presets = [null, null, null, null, null, null];
  paintPresets();
  $('service').classList.add('hidden');
  $('playerView').classList.add('hidden');
  $('importView').classList.remove('hidden');
});

// ---------- Horloge, SW, démarrage ----------

function tickClock() {
  $('clock').textContent = fmtClock();
  setTimeout(tickClock, 60000 - (Date.now() % 60000) + 50);
}
tickClock();

if (!DEBUG && $('debugLog')) $('debugLog').classList.add('hidden');

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

openDb()
  .then((d) => {
    db = d;
    db.onversionchange = () => db.close();
    return loadLibrary();
  })
  .catch(() => {
    $('importStatus').textContent = 'Impossible d’ouvrir la base locale.';
    $('importing').classList.remove('hidden');
    $('emptyMsg').classList.add('hidden');
  });
