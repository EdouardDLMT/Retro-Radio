const DB_NAME = 'vice-fm';
const DB_VERSION = 1;
const S_TRACKS = 'tracks';
const S_META = 'meta';
const FREQ_MIN = 87.5;
const FREQ_MAX = 108.0;
const DEBUG = true;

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

function renderEventLog() {
  const box = $('debugLog');
  if (!box) return;
  box.textContent = eventLog.slice(0, 8).join('\n');
}

function logSwitch(origin, extra) {
  switchCount += 1;
  const ts = new Date().toTimeString().slice(0, 8);
  const detail = `#${switchCount} origine=${origin}${extra ? ' | ' + extra : ''}`;
  if (DEBUG) console.log(`%c[VICE FM][SWITCH] ${detail}`, 'color:#ff2d95;font-weight:bold');
  eventLog.unshift(`${ts} SWITCH ${detail}`);
  if (eventLog.length > 12) eventLog.length = 12;
  renderEventLog();
}

function logEvent(tag, detail) {
  if (!DEBUG) return;
  console.log(`[VICE FM][${tag}] ${detail}`);
}

function logNotable(tag, detail) {
  const ts = new Date().toTimeString().slice(0, 8);
  if (DEBUG) console.log(`%c[VICE FM][${tag}] ${detail}`, 'color:#00e5ff');
  eventLog.unshift(`${ts} ${tag} ${detail}`);
  if (eventLog.length > 12) eventLog.length = 12;
  renderEventLog();
}

function pauseAudio(where) {
  intentionalPause = true;
  logEvent('pause', `demande volontaire (${where})`);
  audio.pause();
}

function tx(store, mode) {
  return db.transaction(store, mode).objectStore(store);
}
function req(r) {
  return new Promise((res, rej) => {
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
function getAll(store) {
  return req(tx(store, 'readonly').getAll());
}
function get(store, key) {
  return req(tx(store, 'readonly').get(key));
}
function putRecord(val) {
  return req(tx(S_TRACKS, 'readwrite').put(val));
}
function putMeta(key, val) {
  return req(tx(S_META, 'readwrite').put(val, key));
}
function getMeta(key) {
  return req(tx(S_META, 'readonly').get(key));
}
function clearStore(store) {
  return req(tx(store, 'readwrite').clear());
}
function delRecord(id) {
  return req(tx(S_TRACKS, 'readwrite').delete(id));
}

function openDb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, DB_VERSION);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains(S_TRACKS)) d.createObjectStore(S_TRACKS, { keyPath: 'id' });
      if (!d.objectStoreNames.contains(S_META)) d.createObjectStore(S_META);
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

function readDuration(blob) {
  return new Promise((res) => {
    const a = new Audio();
    const url = URL.createObjectURL(blob);
    a.preload = 'metadata';
    a.onloadedmetadata = () => {
      const d = a.duration;
      URL.revokeObjectURL(url);
      res(Number.isFinite(d) ? d : 0);
    };
    a.onerror = () => {
      URL.revokeObjectURL(url);
      res(0);
    };
    a.src = url;
  });
}

function pickFreq(used) {
  for (let i = 0; i < 80; i++) {
    const slot = Math.floor(Math.random() * 206);
    const f = Math.round((FREQ_MIN + slot * 0.1) * 10) / 10;
    if (!used.has(f)) return f;
  }
  for (let slot = 0; slot <= 205; slot++) {
    const f = Math.round((FREQ_MIN + slot * 0.1) * 10) / 10;
    if (!used.has(f)) return f;
  }
  return FREQ_MIN;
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

async function loadLibrary() {
  const recs = await getAll(S_TRACKS);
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
      try { await putRecord(rec); } catch (e) {}
    }
  }
  recs.sort((a, b) => a.freq - b.freq);
  tracks = recs.map(({ blob, ...meta }) => meta);
  epoch = await getMeta('epoch');
  const savedPresets = await getMeta('presets');
  if (Array.isArray(savedPresets)) presets = savedPresets;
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
  $('count').textContent = `${tracks.length} station${tracks.length > 1 ? 's' : ''} en mémoire`;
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
  });
}

function paintStation() {
  const t = tracks[current];
  if (!t) return;
  const freq = Number.isFinite(t.freq) ? t.freq : FREQ_MIN;
  const pct = Math.min(99, Math.max(1, ((freq - FREQ_MIN) / (FREQ_MAX - FREQ_MIN)) * 100));
  const dial = $('needle').parentElement;
  const dialW = dial ? dial.clientWidth : 0;
  $('needle').style.transform = `translateX(${(pct / 100) * dialW}px)`;
  $('freq').textContent = freq.toFixed(1);
  const level = signalLevel(t);
  document.querySelectorAll('#signal i').forEach((bar, i) => {
    bar.classList.toggle('a', i < level);
  });
  const label = `VICE FM ${freq.toFixed(1)}  •  ${t.name.toUpperCase()}  •  `;
  $('rds').textContent = label + label;
  const rds = $('rds');
  if (typeof rds.getAnimations === 'function') {
    rds.getAnimations().forEach((a) => {
      try { a.currentTime = 0; } catch (e) {}
    });
  }
}

function seekPos(t) {
  const d = Number.isFinite(t.duration) && t.duration > 1 ? t.duration : 0;
  const p = radioPos(t);
  return d ? Math.min(p, d - 0.5) : 0;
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
  try { navigator.mediaSession.playbackState = powered && !audio.paused ? 'playing' : 'paused'; } catch (e) {}
}

function startSrc(t, url) {
  const sameSrc = audio.src === url;
  logEvent('load', `${fmtStation(t)} | mêmeSrc=${sameSrc} | seek prévu → ${seekPos(t).toFixed(1)}s (radioPos)`);
  if (!sameSrc) {
    audio.src = url;
    audio.load();
  }
  const seek = () => {
    try {
      audio.currentTime = seekPos(t);
      logEvent('seek', `${fmtStation(t)} currentTime=${audio.currentTime.toFixed(1)}s`);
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
  let url = urlMap.get(t.id);
  if (url) {
    releaseOtherUrls(t.id);
    startSrc(t, url);
    return;
  }
  get(S_TRACKS, t.id).then((rec) => {
    if (!rec || !rec.blob) return;
    releaseOtherUrls(t.id);
    const u = URL.createObjectURL(rec.blob);
    urlMap.set(t.id, u);
    if (tracks[current] === t) startSrc(t, u);
  });
}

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

let tuning = false;

async function tuneTo(idx, origin) {
  if (!tracks.length) {
    logEvent('tune', `IGNORÉ : aucune piste — origine=${origin || '?'}`);
    return;
  }
  if (tuning) {
    logEvent('tune', `IGNORÉ : tuning déjà en cours — origine=${origin || '?'}`);
    return;
  }
  tuning = true;
  try {
    const from = tracks[current];
    const fromIdx = current;
    current = ((idx % tracks.length) + tracks.length) % tracks.length;
    logSwitch(origin || '?', `${fmtStation(from)} (idx ${fromIdx}) → ${fmtStation(tracks[current])} (idx ${current}) | powered=${powered}`);
    paintStation();
    if (!powered) {
      logEvent('tune', 'radio éteinte : affichage seul, pas de chargement audio');
      return;
    }
    staticNoise(true);
    pauseAudio('tuning');
    await sleep(380);
    playCurrent();
    staticNoise(false);
  } finally {
    tuning = false;
  }
}
function next() {
  decodeRetries = 0;
  tuneTo(current + 1, 'bouton ⏭');
}
function prev() {
  decodeRetries = 0;
  tuneTo(current - 1, 'bouton ⏮');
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
  logEvent('power', `OFF — origine=${origin || '?'} | ${fmtStation(tracks[current])} currentTime=${Number.isFinite(audio.currentTime) ? audio.currentTime.toFixed(1) : '?'}`);
  pauseAudio('power off');
  staticNoise(false);
  try { if (audioCtx && audioCtx.state === 'running') audioCtx.suspend(); } catch (e) {}
  updatePowerUI();
}

function updatePowerUI() {
  const on = powered && !audio.paused;
  $('powerBtn').classList.toggle('on', on);
  $('onair').style.opacity = on ? '1' : '0.25';
  if (document.body) document.body.classList.toggle('off', !on);
  if ('mediaSession' in navigator) {
    try { navigator.mediaSession.playbackState = on ? 'playing' : 'paused'; } catch (e) {}
  }
}

async function importFiles(fileList) {
  if (importBusy) return;
  const files = [...fileList].filter((f) => f.type.startsWith('audio') || /\.mp3$/i.test(f.name));
  if (!files.length) return;
  importBusy = true;
  const wasEmpty = !tracks.length;
  const currentId = tracks[current] ? tracks[current].id : null;
  const fromPlayer = !$('playerView').classList.contains('hidden');
  $('emptyMsg').classList.add('hidden');
  $('importing').classList.remove('hidden');
  const used = new Set(tracks.map((t) => t.freq).filter((f) => Number.isFinite(f)));
  let done = 0;
  for (const f of files) {
    const msg = `Import ${done + 1}/${files.length} — ${f.name}`;
    $('importStatus').textContent = msg;
    $('importBar').style.width = `${(done / files.length) * 100}%`;
    if (fromPlayer) $('count').textContent = msg;
    const duration = await readDuration(f);
    const t = {
      id: `${Date.now()}-${done}-${Math.floor(Math.random() * 1e9).toString(36)}`,
      name: f.name.replace(/\.[^.]+$/, ''),
      freq: pickFreq(used),
      duration,
      phase: Math.random() * 86400,
      addedAt: Date.now() + done,
      blob: f,
    };
    used.add(t.freq);
    await putRecord(t);
    urlMap.set(t.id, URL.createObjectURL(f));
    done += 1;
    $('importBar').style.width = `${(done / files.length) * 100}%`;
  }
  if (epoch == null) {
    epoch = Date.now();
    await putMeta('epoch', epoch);
  }
  if (navigator.storage && navigator.storage.persist) {
    try { await navigator.storage.persist(); } catch (e) {}
  }
  importBusy = false;
  $('importing').classList.add('hidden');
  $('emptyMsg').classList.remove('hidden');
  $('fileInput').value = '';
  $('fileInput2').value = '';
  current = -1;
  await loadLibrary();
  if (currentId) {
    const idx = tracks.findIndex((t) => t.id === currentId);
    if (idx >= 0) current = idx;
  }
  if (current < 0 && tracks.length) current = Math.floor(Math.random() * tracks.length);
  paintPresets();
  paintStation();
  if (wasEmpty && tracks.length) {
    powerOn();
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
  if (powered) powerOff('bouton power');
  else powerOn('bouton power');
});
$('nextBtn').addEventListener('click', next);
$('prevBtn').addEventListener('click', prev);

$('vol').addEventListener('input', (e) => {
  audio.volume = Number(e.target.value) / 100;
});
$('vol').addEventListener('change', (e) => {
  putMeta('volume', Number(e.target.value) / 100).catch(() => {});
});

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
  const idx = tracks.findIndex((t) => t.id === id);
  if (idx >= 0) {
    decodeRetries = 0;
    tuneTo(idx, `preset ${i + 1}`);
  }
}

document.querySelectorAll('.preset').forEach((btn) => {
  const i = Number(btn.dataset.i);
  attachLongPress(btn, () => savePreset(i));
  btn.addEventListener('click', () => gotoPreset(i));
});

attachLongPress($('logoBtn'), () => {
  $('service').classList.toggle('hidden');
});

audio.addEventListener('play', () => {
  updatePowerUI();
  logEvent('play', `${fmtStation(tracks[current])} currentTime=${Number.isFinite(audio.currentTime) ? audio.currentTime.toFixed(1) : '?'}`);
});
audio.addEventListener('pause', () => {
  updatePowerUI();
  if (intentionalPause) {
    intentionalPause = false;
    logEvent('pause', `volontaire (app) | ${fmtStation(tracks[current])} currentTime=${Number.isFinite(audio.currentTime) ? audio.currentTime.toFixed(1) : '?'}`);
  } else {
    logNotable('PAUSE-EXTERNE', `${fmtStation(tracks[current])} currentTime=${Number.isFinite(audio.currentTime) ? audio.currentTime.toFixed(1) : '?'} — iOS a mis en pause tout seul (interruption, verrouillage, économie d'énergie ?)`);
  }
});

document.addEventListener('visibilitychange', () => {
  logEvent('visibility', `${document.hidden ? 'page CACHÉE par iOS' : 'page revient au premier plan'} | paused=${audio.paused} | currentTime=${Number.isFinite(audio.currentTime) ? audio.currentTime.toFixed(1) : '?'} | ${fmtStation(tracks[current])}`);
});

let playingSince = 0;
let lastErrTune = 0;

function correctDurationFromEnd(t) {
  if (!t) return;
  const d = audio.duration;
  const end = audio.currentTime;
  let newDur = null;
  if (Number.isFinite(d) && d > 0 && Math.abs(d - t.duration) > 1) newDur = d;
  else if (Number.isFinite(end) && end > 1 && t.duration - end > 2) newDur = end;
  if (!newDur) return;
  t.duration = newDur;
  get(S_TRACKS, t.id).then((rec) => {
    if (rec && rec.blob) {
      rec.duration = newDur;
      putRecord(rec);
    }
  }).catch(() => {});
}

audio.addEventListener('ended', () => {
  const t = tracks[current];
  const elapsed = Date.now() - playingSince;
  const premature = elapsed < 2500;
  const durBefore = t ? t.duration : null;
  if (!powered) {
    logEvent('ended', `ignoré (radio éteinte) | ${fmtStation(t)}`);
    return;
  }
  correctDurationFromEnd(t);
  logEvent('ended', `${fmtStation(t)} | duréeStockée=${durBefore} → ${t ? t.duration : '?'} | duréeSafari=${audio.duration} | currentTime=${audio.currentTime.toFixed(1)} | écouléDepuisPlaying=${elapsed}ms | verdict=${premature ? 'FIN PRÉMATURÉE' : 'fin normale'}`);
  if (premature) {
    logNotable('FIN-PRÉMATURÉE', `${fmtStation(t)} — fin après ${elapsed}ms → durée corrigée, re-seek de la MÊME station (pas de zapping)`);
    playCurrent();
    return;
  }
  tuneTo(current + 1, 'AUTO: fin de morceau');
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
  logNotable('ERREUR-AUDIO', `code=${err ? err.code : '?'} msg=${err ? err.message : '?'} | ${fmtStation(t)} | currentTime=${Number.isFinite(audio.currentTime) ? audio.currentTime.toFixed(1) : '?'} | src=${audio.src ? audio.src.slice(0, 48) : '(aucune)'}`);
  if (err && err.code === 3 && t) {
    t.decodeErrors = (t.decodeErrors || 0) + 1;
    if (decodeRetries < 3) {
      decodeRetries += 1;
      logNotable('RÉCUPÉRATION', `frame MP3 corrompue → saut de +3s sur la MÊME station (tentative ${decodeRetries}/3)`);
      if (recoverDecode(t)) return;
      logEvent('error', 'récupération impossible (URL absente) → zapping');
    } else {
      logNotable('DÉCODE', `3 récupérations déjà tentées sur cette passe → on quitte ${fmtStation(t)}`);
    }
  }
  if (!powered || tracks.length < 2) {
    logEvent('error', 'pas de zapping (radio éteinte ou une seule piste)');
    return;
  }
  const now = Date.now();
  if (now - lastErrTune < 10000) {
    logEvent('error', 'auto-skip BLOQUÉ par le garde 10s');
    return;
  }
  lastErrTune = now;
  tuneTo(current + 1, 'AUTO: erreur audio');
});

async function persistDuration(t, d) {
  t.duration = d;
  paintStation();
  try {
    const rec = await get(S_TRACKS, t.id);
    if (rec && rec.blob) {
      rec.duration = d;
      await putRecord(rec);
    }
  } catch (e) {}
}

audio.addEventListener('durationchange', () => {
  const t = tracks[current];
  if (!t || !audio.src) return;
  const d = audio.duration;
  if (!Number.isFinite(d) || d <= 0 || Math.abs(d - t.duration) < 1) return;
  const willReseek = !audio.paused && audio.currentTime > d - 0.5;
  logEvent('durationchange', `${fmtStation(t)} duréeStockée=${t.duration} → duréeSafari=${d.toFixed(1)} | currentTime=${audio.currentTime.toFixed(1)} | re-seek=${willReseek}`);
  persistDuration(t, d);
  if (willReseek) {
    try { audio.currentTime = seekPos(t); } catch (e) {}
  }
});

let durSyncTimer = null;

audio.addEventListener('playing', () => {
  playingSince = Date.now();
  if (durSyncTimer) clearTimeout(durSyncTimer);
  durSyncTimer = setTimeout(() => {
    durSyncTimer = null;
    const t = tracks[current];
    if (!t || !powered || audio.paused) return;
    const d = audio.duration;
    if (!Number.isFinite(d) || d <= 0 || Math.abs(d - t.duration) <= 1) return;
    persistDuration(t, d);
  }, 1500);
});

syncMediaSession();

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
  try { await delRecord(id); } catch (e) {}
  const idx = tracks.findIndex((x) => x.id === id);
  if (idx >= 0) tracks.splice(idx, 1);
  presets = presets.map((p) => (p === id ? null : p));
  try { await putMeta('presets', presets); } catch (e) {}
  paintPresets();
  renderStationList();
  $('count').textContent = `${tracks.length} station${tracks.length > 1 ? 's' : ''} en mémoire`;
  if (!tracks.length) {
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
  } else if (current >= idx && idx >= 0) {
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
  const ok = confirm('Effacer toutes les stations de VICE FM ?');
  if (!ok) return;
  powerOff();
  audio.removeAttribute('src');
  for (const u of urlMap.values()) URL.revokeObjectURL(u);
  urlMap.clear();
  $('stationList').innerHTML = '';
  $('stationList').classList.add('hidden');
  await clearStore(S_TRACKS);
  await clearStore(S_META);
  epoch = null;
  current = -1;
  tracks = [];
  presets = [null, null, null, null, null, null];
  $('service').classList.add('hidden');
  $('playerView').classList.add('hidden');
  $('importView').classList.remove('hidden');
});

function tickClock() {
  $('clock').textContent = fmtClock();
  setTimeout(tickClock, 60000 - (Date.now() % 60000) + 50);
}
tickClock();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

openDb()
  .then((d) => {
    db = d;
    return loadLibrary();
  })
  .catch(() => {
    $('importStatus').textContent = "Impossible d'ouvrir la base locale.";
    $('importing').classList.remove('hidden');
    $('emptyMsg').classList.add('hidden');
  });
