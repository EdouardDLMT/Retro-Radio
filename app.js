const DB_NAME = 'vice-fm';
const DB_VERSION = 2;
const S_TRACKS = 'tracks'; // métadonnées uniquement (léger)
const S_BLOBS = 'blobs'; // fichiers MP3, clé = id de la piste
const S_META = 'meta';
const FREQ_MIN = 87.5;
const FREQ_MAX = 108.0;
const FREQ_SLOTS = 206; // 87.5 → 108.0 par pas de 0.1
const READ_DURATION_TIMEOUT = 8000;
const DEBUG = false;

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

function fmtTime() {
  return Number.isFinite(audio.currentTime) ? audio.currentTime.toFixed(1) : '?';
}

function renderEventLog() {
  const box = $('debugLog');
  if (!box) return;
  box.textContent = eventLog.slice(0, 8).join('\n');
}

function pushLog(line) {
  if (!DEBUG) return;
  eventLog.unshift(line);
  if (eventLog.length > 12) eventLog.length = 12;
  renderEventLog();
}

function logSwitch(origin, extra) {
  switchCount += 1;
  const ts = new Date().toTimeString().slice(0, 8);
  const detail = `#${switchCount} origine=${origin}${extra ? ' | ' + extra : ''}`;
  if (DEBUG) console.log(`%c[VICE FM][SWITCH] ${detail}`, 'color:#ff2d95;font-weight:bold');
  pushLog(`${ts} SWITCH ${detail}`);
}

function logEvent(tag, detail) {
  if (!DEBUG) return;
  console.log(`[VICE FM][${tag}] ${detail}`);
}

function logNotable(tag, detail) {
  const ts = new Date().toTimeString().slice(0, 8);
  if (DEBUG) console.log(`%c[VICE FM][${tag}] ${detail}`, 'color:#00e5ff');
  pushLog(`${ts} ${tag} ${detail}`);
}

function pauseAudio(where) {
  // Pas d'événement 'pause' si l'audio est déjà en pause : on ne lève le drapeau
  // que si une vraie pause va être émise, sinon il resterait bloqué à true.
  if (audio.paused) return;
  intentionalPause = true;
  logEvent('pause', `demande volontaire (${where})`);
  audio.pause();
}

/* ---------- IndexedDB ---------- */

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
    t.onabort = () => rej(t.error || new Error('Transaction annulée'));
  });
}
function getAll(store) {
  return req(tx(store, 'readonly').getAll());
}
function get(store, key) {
  return req(tx(store, 'readonly').get(key));
}
function putTrackMeta(meta) {
  return req(tx(S_TRACKS, 'readwrite').put(meta));
}
function putMeta(key, val) {
  return req(tx(S_META, 'readwrite').put(val, key));
}
function getMeta(key) {
  return req(tx(S_META, 'readonly').get(key));
}
function getBlob(id) {
  return get(S_BLOBS, id);
}
function addTrack(meta, blob) {
  const t = db.transaction([S_TRACKS, S_BLOBS], 'readwrite');
  t.objectStore(S_BLOBS).put(blob, meta.id);
  t.objectStore(S_TRACKS).put(meta);
  return txDone(t);
}
function deleteTrack(id) {
  const t = db.transaction([S_TRACKS, S_BLOBS], 'readwrite');
  t.objectStore(S_TRACKS).delete(id);
  t.objectStore(S_BLOBS).delete(id);
  return txDone(t);
}
function clearAll() {
  const t = db.transaction([S_TRACKS, S_BLOBS, S_META], 'readwrite');
  t.objectStore(S_TRACKS).clear();
  t.objectStore(S_BLOBS).clear();
  t.objectStore(S_META).clear();
  return txDone(t);
}

function openDb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, DB_VERSION);
    r.onupgradeneeded = () => {
      const d = r.result;
      const upTx = r.transaction;
      if (!d.objectStoreNames.contains(S_TRACKS)) d.createObjectStore(S_TRACKS, { keyPath: 'id' });
      if (!d.objectStoreNames.contains(S_META)) d.createObjectStore(S_META);
      if (!d.objectStoreNames.contains(S_BLOBS)) d.createObjectStore(S_BLOBS);
      // Migration v1 → v2 : on sort les MP3 du store 'tracks' vers 'blobs'.
      const trackStore = upTx.objectStore(S_TRACKS);
      const blobStore = upTx.objectStore(S_BLOBS);
      const cur = trackStore.openCursor();
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c) return;
        const v = c.value;
        if (v && v.blob) {
          blobStore.put(v.blob, v.id);
          delete v.blob;
          c.update(v);
        }
        c.continue();
      };
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

/* ---------- Utilitaires radio ---------- */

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
  return null; // bande pleine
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

function updateCount() {
  $('count').textContent = `${tracks.length} station${tracks.length > 1 ? 's' : ''} en mémoire`;
}

function showImportView() {
  $('playerView').classList.add('hidden');
  $('importView').classList.remove('hidden');
}

function showPlayerView() {
  $('importView').classList.add('hidden');
  $('playerView').classList.remove('hidden');
}

async function loadLibrary() {
  const recs = await getAll(S_TRACKS);
  const used = new Set(recs.map((r) => r.freq).filter((f) => Number.isFinite(f)));
  for (const rec of recs) {
    let dirty = false;
    if (rec.blob) { delete rec.blob; dirty = true; }
    if (!Number.isFinite(rec.freq)) {
      const f = pickFreq(used);
      rec.freq = f == null ? FREQ_MIN : f;
      used.add(rec.freq);
      dirty = true;
    }
    if (!Number.isFinite(rec.duration)) { rec.duration = 0; dirty = true; }
    if (!Number.isFinite(rec.phase)) { rec.phase = 0; dirty = true; }
    if (dirty) {
      try { await putTrackMeta(rec); } catch (e) {}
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
    showImportView();
    return false;
  }
  showPlayerView();
  updateCount();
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
      t ? `Mémoire ${i + 1} : ${t.freq.toFixed(1)} ${t.name}` : `Mémoire ${i + 1} vide (appui long ou Maj+clic pour mémoriser)`
    );
  });
}

function paintNeedle() {
  const t = tracks[current];
  if (!t) return;
  const freq = Number.isFinite(t.freq) ? t.freq : FREQ_MIN;
  const pct = Math.min(99, Math.max(1, ((freq - FREQ_MIN) / (FREQ_MAX - FREQ_MIN)) * 100));
  const dial = $('needle').parentElement;
  const dialW = dial ? dial.clientWidth : 0;
  $('needle').style.transform = `translateX(${(pct / 100) * dialW}px)`;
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
  if (rds.dataset.label !== label) {
    rds.dataset.label = label;
    rds.textContent = label + label;
    if (typeof rds.getAnimations === 'function') {
      rds.getAnimations().forEach((a) => {
        try { a.currentTime = 0; } catch (e) {}
      });
    }
  }
}

function seekPos(t) {
  const d = Number.isFinite(t.duration) && t.duration > 1 ? t.duration : 0;
  if (!d) return 0;
  const p = radioPos(t);
  // Trop près de la fin : on repart au début plutôt que de finir en < 3 s
  // (sinon le morceau serait classé « fin prématurée » et rebouclerait).
  return p > d - 3 ? 0 : p;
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
  try { navigator.mediaSession.setActionHandler('previoustrack', prev); } catch (e) {}
  try { navigator.mediaSession.setActionHandler('nexttrack', next); } catch (e) {}
  try { navigator.mediaSession.setActionHandler('play', () => powerOn('écran verrouillé')); } catch (e) {}
  try { navigator.mediaSession.setActionHandler('pause', () => powerOff('écran verrouillé')); } catch (e) {}
  try { navigator.mediaSession.setActionHandler('seekbackward', null); } catch (e) {}
  try { navigator.mediaSession.setActionHandler('seekforward', null); } catch (e) {}
  try { navigator.mediaSession.setActionHandler('seekto', null); } catch (e) {}
  try { navigator.mediaSession.setActionHandler('stop', null); } catch (e) {}
  try { navigator.mediaSession.playbackState = isOnAir() ? 'playing' : 'paused'; } catch (e) {}
}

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
      logEvent('seek', `${fmtStation(t)} currentTime=${fmtTime()}s`);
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
  getBlob(t.id)
    .then((blob) => {
      if (!blob) {
        logNotable('FICHIER-ABSENT', `${fmtStation(t)} — MP3 introuvable en base`);
        return;
      }
      releaseOtherUrls(t.id);
      const u = URL.createObjectURL(blob);
      urlMap.set(t.id, u);
      if (tracks[current] === t) startSrc(t, u);
    })
    .catch((e) => {
      logNotable('ERREUR-BASE', `lecture du MP3 impossible pour ${fmtStation(t)} : ${e && e.message}`);
    });
}

/* ---------- Souffle de statique (WebAudio) ---------- */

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

/* ---------- Tuning ---------- */

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

let tuning = false;
let pendingTune = null; // dernière demande reçue pendant un tuning

async function tuneTo(idxOrFn, origin) {
  if (!tracks.length) {
    logEvent('tune', `IGNORÉ : aucune piste — origine=${origin || '?'}`);
    return;
  }
  if (tuning) {
    // On garde la dernière demande au lieu de la perdre.
    pendingTune = { idxOrFn, origin };
    logEvent('tune', `mis en attente — origine=${origin || '?'}`);
    return;
  }
  tuning = true;
  try {
    const idx = typeof idxOrFn === 'function' ? idxOrFn() : idxOrFn;
    const from = tracks[current];
    const fromIdx = current;
    current = ((idx % tracks.length) + tracks.length) % tracks.length;
    if (tracks[current] !== from) decodeRetries = 0;
    logSwitch(origin || '?', `${fmtStation(from)} (idx ${fromIdx}) → ${fmtStation(tracks[current])} (idx ${current}) | powered=${powered}`);
    paintStation();
    syncMediaSession();
    if (!powered) {
      logEvent('tune', 'radio éteinte : affichage seul, pas de chargement audio');
      return;
    }
    staticNoise(true);
    pauseAudio('tuning');
    await sleep(380);
    if (!pendingTune) playCurrent();
    staticNoise(false);
  } finally {
    tuning = false;
    updatePowerUI();
  }
  if (pendingTune) {
    const p = pendingTune;
    pendingTune = null;
    tuneTo(p.idxOrFn, p.origin);
  }
}
function next() {
  tuneTo(() => current + 1, 'bouton ⏭');
}
function prev() {
  tuneTo(() => current - 1, 'bouton ⏮');
}

/* ---------- Power ---------- */

function isOnAir() {
  return powered && (!audio.paused || tuning);
}

function powerOn(origin) {
  if (!tracks.length || importBusy) {
    logEvent('power', `ON ignoré (pistes=${tracks.length}, importBusy=${importBusy})`);
    return;
  }
  ensureCtx();
  decodeRetries = 0;
  powered = true;
  updatePowerUI();
  logEvent('power', `ON — origine=${origin || '?'}`);
  playCurrent();
}

function powerOff(origin) {
  powered = false;
  pendingTune = null;
  logEvent('power', `OFF — origine=${origin || '?'} | ${fmtStation(tracks[current])} currentTime=${fmtTime()}`);
  pauseAudio('power off');
  staticNoise(false);
  try { if (audioCtx && audioCtx.state === 'running') audioCtx.suspend(); } catch (e) {}
  updatePowerUI();
}

function updatePowerUI() {
  const on = isOnAir();
  $('powerBtn').classList.toggle('on', on);
  $('powerBtn').setAttribute('aria-pressed', on ? 'true' : 'false');
  $('onair').style.opacity = on ? '1' : '0.25';
  if (document.body) document.body.classList.toggle('off', !on);
  if ('mediaSession' in navigator) {
    try { navigator.mediaSession.playbackState = on ? 'playing' : 'paused'; } catch (e) {}
  }
}

/* ---------- Import ---------- */

async function importFiles(fileList) {
  if (importBusy) return;
  const files = [...fileList].filter((f) => (f.type || '').startsWith('audio') || /\.mp3$/i.test(f.name));
  if (!files.length) return;
  importBusy = true;
  const wasEmpty = !tracks.length;
  const currentId = tracks[current] ? tracks[current].id : null;
  const fromPlayer = !$('playerView').classList.contains('hidden');
  $('emptyMsg').classList.add('hidden');
  $('importing').classList.remove('hidden');
  const used = new Set(tracks.map((t) => t.freq).filter((f) => Number.isFinite(f)));
  let done = 0;
  let failure = null;
  try {
    for (const f of files) {
      const msg = `Import ${done + 1}/${files.length} — ${f.name}`;
      $('importStatus').textContent = msg;
      $('importBar').style.width = `${(done / files.length) * 100}%`;
      if (fromPlayer) $('count').textContent = msg;
      const freq = pickFreq(used);
      if (freq == null) {
        failure = `Bande FM pleine (${FREQ_SLOTS} stations max). ${files.length - done} fichier(s) non importé(s).`;
        break;
      }
      const duration = await readDuration(f);
      const meta = {
        id: `${Date.now()}-${done}-${Math.floor(Math.random() * 1e9).toString(36)}`,
        name: f.name.replace(/\.[^.]+$/, ''),
        freq,
        duration,
        phase: Math.random() * 86400,
        addedAt: Date.now() + done,
        decodeErrors: 0,
      };
      try {
        await addTrack(meta, f);
      } catch (e) {
        const quota = e && (e.name === 'QuotaExceededError' || /quota/i.test(e.message || ''));
        failure = quota
          ? `Stockage plein après ${done} fichier(s). Libère de l'espace puis réessaie.`
          : `Échec de l'import de « ${f.name} » (${(e && e.name) || 'erreur'}).`;
        break;
      }
      used.add(freq);
      done += 1;
      $('importBar').style.width = `${(done / files.length) * 100}%`;
    }
    if (done > 0 && epoch == null) {
      epoch = Date.now();
      await putMeta('epoch', epoch);
    }
    if (navigator.storage && navigator.storage.persist) {
      try { await navigator.storage.persist(); } catch (e) {}
    }
  } catch (e) {
    failure = failure || `Import interrompu (${(e && e.message) || 'erreur inconnue'}).`;
  } finally {
    importBusy = false;
    $('importing').classList.add('hidden');
    $('emptyMsg').classList.remove('hidden');
    $('fileInput').value = '';
    $('fileInput2').value = '';
  }
  try {
    current = -1;
    await loadLibrary();
    if (currentId) {
      const idx = tracks.findIndex((t) => t.id === currentId);
      if (idx >= 0) current = idx;
    }
    if (current < 0 && tracks.length) current = Math.floor(Math.random() * tracks.length);
    paintPresets();
    paintStation();
  } catch (e) {}
  if (failure) alert(failure);
  if (wasEmpty && tracks.length) powerOn('fin import');
}

$('importBtn').addEventListener('click', () => $('fileInput').click());
$('addBtn').addEventListener('click', () => $('fileInput2').click());
$('fileInput').addEventListener('change', (e) => importFiles(e.target.files));
$('fileInput2').addEventListener('change', (e) => importFiles(e.target.files));

$('powerBtn').addEventListener('click', async () => {
  if (navigator.storage && navigator.storage.persist) {
    try { await navigator.storage.persist(); } catch (e) {}
  }
  // On se base sur ce que l'utilisateur voit (radio qui joue ou non),
  // pas seulement sur l'état interne : un seul appui suffit toujours.
  if (isOnAir()) powerOff('bouton power');
  else powerOn('bouton power');
});
$('nextBtn').addEventListener('click', next);
$('prevBtn').addEventListener('click', prev);

$('vol').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  audio.volume = Number.isFinite(v) ? Math.min(1, Math.max(0, v / 100)) : 0.9;
});
$('vol').addEventListener('change', () => {
  putMeta('volume', audio.volume).catch(() => {});
});

/* ---------- Presets & appuis longs ---------- */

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
  const btn = document.querySelector(`.preset[data-i="${i}"]`);
  if (btn) {
    btn.classList.add('flash');
    setTimeout(() => btn.classList.remove('flash'), 500);
  }
}

function gotoPreset(i) {
  const id = presets[i];
  if (!id) return;
  tuneTo(() => {
    const idx = tracks.findIndex((t) => t.id === id);
    return idx >= 0 ? idx : current;
  }, `preset ${i + 1}`);
}

document.querySelectorAll('.preset').forEach((btn) => {
  const i = Number(btn.dataset.i);
  attachLongPress(btn, () => savePreset(i));
  btn.addEventListener('click', (e) => {
    // Alternative clavier / souris à l'appui long : Maj+clic (ou Maj+Entrée).
    if (e.shiftKey) savePreset(i);
    else gotoPreset(i);
  });
});

function toggleService() {
  $('service').classList.toggle('hidden');
}
attachLongPress($('logoBtn'), toggleService);
$('logoBtn').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    toggleService();
  }
});

/* ---------- Événements audio ---------- */

audio.addEventListener('play', () => {
  // iOS peut relancer la lecture seul (fin d'appel, AirPods) : on resynchronise l'état.
  if (!powered) powered = true;
  updatePowerUI();
  logEvent('play', `${fmtStation(tracks[current])} currentTime=${fmtTime()}`);
});
audio.addEventListener('pause', () => {
  if (intentionalPause) {
    intentionalPause = false;
    logEvent('pause', `volontaire (app) | ${fmtStation(tracks[current])} currentTime=${fmtTime()}`);
  } else if (!audio.ended) {
    // Pause imposée par iOS (appel, Siri, autre app audio) : la radio est
    // considérée éteinte, un seul appui sur ⏻ la rallume.
    powered = false;
    logNotable('PAUSE-EXTERNE', `${fmtStation(tracks[current])} currentTime=${fmtTime()} — interruption système`);
  }
  updatePowerUI();
});

document.addEventListener('visibilitychange', () => {
  logEvent('visibility', `${document.hidden ? 'page cachée' : 'page au premier plan'} | paused=${audio.paused} | currentTime=${fmtTime()} | ${fmtStation(tracks[current])}`);
});

let playingSince = 0;
let lastErrTune = 0;

async function persistTrack(t) {
  try { await putTrackMeta(t); } catch (e) {}
}

function correctDurationFromEnd(t) {
  if (!t) return;
  const d = audio.duration;
  const end = audio.currentTime;
  let newDur = null;
  if (Number.isFinite(d) && d > 0 && Math.abs(d - t.duration) > 1) newDur = d;
  else if (Number.isFinite(end) && end > 1 && t.duration - end > 2) newDur = end;
  if (!newDur) return;
  t.duration = newDur;
  persistTrack(t);
}

audio.addEventListener('ended', () => {
  const t = tracks[current];
  const elapsed = Date.now() - playingSince;
  const premature = elapsed < 2500;
  if (!powered) {
    logEvent('ended', `ignoré (radio éteinte) | ${fmtStation(t)}`);
    return;
  }
  const durBefore = t ? t.duration : null;
  correctDurationFromEnd(t);
  logEvent('ended', `${fmtStation(t)} | durée ${durBefore} → ${t ? t.duration : '?'} | écoulé=${elapsed}ms | ${premature ? 'FIN PRÉMATURÉE' : 'fin normale'}`);
  if (premature && durBefore !== (t && t.duration)) {
    // Durée fausse corrigée : on re-cale la MÊME station une seule fois.
    logNotable('FIN-PRÉMATURÉE', `${fmtStation(t)} — durée corrigée, re-seek`);
    playCurrent();
    return;
  }
  tuneTo(() => current + 1, 'AUTO: fin de morceau');
});

let decodeRetries = 0;

function recoverDecode(t) {
  const url = urlMap.get(t.id);
  if (!url) return false;
  const base = Number.isFinite(audio.currentTime) && audio.currentTime > 0 ? audio.currentTime + 3 : seekPos(t);
  const dur = Number.isFinite(t.duration) && t.duration > 1 ? t.duration : Infinity;
  const skipTo = Math.min(base, dur - 1);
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
  if (!audio.getAttribute('src')) return; // src retiré volontairement (reset/suppression)
  logNotable('ERREUR-AUDIO', `code=${err ? err.code : '?'} | ${fmtStation(t)} | currentTime=${fmtTime()}`);
  if (err && err.code === 3 && t) {
    t.decodeErrors = (t.decodeErrors || 0) + 1;
    persistTrack(t);
    if (decodeRetries < 3) {
      decodeRetries += 1;
      logNotable('RÉCUPÉRATION', `frame MP3 corrompue → +3 s sur la même station (${decodeRetries}/3)`);
      if (recoverDecode(t)) return;
    }
  }
  if (!powered) return;
  if (tracks.length < 2) {
    powerOff('erreur audio (une seule station)');
    return;
  }
  const now = Date.now();
  if (now - lastErrTune < 10000) {
    // Erreurs en cascade : on coupe proprement au lieu de rester « allumé mais muet ».
    logNotable('ERREUR', 'erreurs répétées → radio éteinte');
    powerOff('erreurs répétées');
    return;
  }
  lastErrTune = now;
  tuneTo(() => current + 1, 'AUTO: erreur audio');
});

function persistDuration(t, d) {
  t.duration = d;
  persistTrack(t);
}

audio.addEventListener('durationchange', () => {
  const t = tracks[current];
  if (!t || !audio.src) return;
  const d = audio.duration;
  if (!Number.isFinite(d) || d <= 0 || Math.abs(d - t.duration) < 1) return;
  const willReseek = !audio.paused && audio.currentTime > d - 0.5;
  logEvent('durationchange', `${fmtStation(t)} ${t.duration} → ${d.toFixed(1)} | re-seek=${willReseek}`);
  persistDuration(t, d);
  if (willReseek) {
    try { audio.currentTime = seekPos(t); } catch (e) {}
  }
});

let durSyncTimer = null;
let retryResetTimer = null;

audio.addEventListener('playing', () => {
  playingSince = Date.now();
  updatePowerUI();
  if (durSyncTimer) clearTimeout(durSyncTimer);
  durSyncTimer = setTimeout(() => {
    durSyncTimer = null;
    const t = tracks[current];
    if (!t || !powered || audio.paused) return;
    const d = audio.duration;
    if (!Number.isFinite(d) || d <= 0 || Math.abs(d - t.duration) <= 1) return;
    persistDuration(t, d);
  }, 1500);
  // Après 30 s de lecture stable, on redonne 3 tentatives de récupération.
  if (retryResetTimer) clearTimeout(retryResetTimer);
  retryResetTimer = setTimeout(() => {
    retryResetTimer = null;
    if (powered && !audio.paused) decodeRetries = 0;
  }, 30000);
});

syncMediaSession();

/* ---------- Liste des pistes ---------- */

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
  updateCount();
  if (!tracks.length) {
    powered = false;
    current = -1;
    epoch = null;
    try { await putMeta('epoch', null); } catch (e) {}
    updatePowerUI();
    $('stationList').classList.add('hidden');
    $('service').classList.add('hidden');
    showImportView();
    return;
  }
  if (wasCurrent) {
    const target = Math.min(idx < 0 ? 0 : idx, tracks.length - 1);
    if (powered) {
      current = target;
      tuneTo(target, 'AUTO: station courante supprimée');
    } else {
      current = target;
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
});

$('resetBtn').addEventListener('click', async () => {
  if (importBusy) {
    alert('Import en cours : attends la fin avant de tout effacer.');
    return;
  }
  if (!confirm('Effacer toutes les stations de VICE FM ?')) return;
  powerOff('reset');
  audio.removeAttribute('src');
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
  showImportView();
});

/* ---------- Horloge, resize, démarrage ---------- */

function tickClock() {
  $('clock').textContent = fmtClock();
  setTimeout(tickClock, 60000 - (Date.now() % 60000) + 50);
}
tickClock();

let resizeRaf = 0;
window.addEventListener('resize', () => {
  if (resizeRaf) cancelAnimationFrame(resizeRaf);
  resizeRaf = requestAnimationFrame(() => {
    resizeRaf = 0;
    paintNeedle();
  });
});

if (!DEBUG) {
  const box = $('debugLog');
  if (box) box.remove();
}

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
    $('importStatus').textContent = "Impossible d'ouvrir la base locale.";
    $('importing').classList.remove('hidden');
    $('emptyMsg').classList.add('hidden');
  });
