const DB_NAME = 'vice-fm';
const DB_VERSION = 1;
const S_TRACKS = 'tracks';
const S_META = 'meta';

let db = null;
let tracks = [];
let epoch = null;
let current = -1;
let powered = false;
let objectUrl = null;
let importBusy = false;

const audio = new Audio();
audio.preload = 'auto';

const $ = (id) => document.getElementById(id);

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

function radioPos(t) {
  if (!epoch || !t || !t.duration) return 0;
  return ((Date.now() - epoch) / 1000 + (t.phase || 0)) % t.duration;
}

function fmt(s) {
  if (!Number.isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function fakeFreq(t) {
  let h = 0;
  for (const c of t.id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return (87.5 + (h % 205) / 10).toFixed(1);
}

async function loadLibrary() {
  const recs = await getAll(S_TRACKS);
  recs.sort((a, b) => a.addedAt - b.addedAt);
  tracks = recs.map(({ blob, ...meta }) => meta);
  epoch = await getMeta('epoch');
  if (!tracks.length) {
    $('importView').classList.remove('hidden');
    $('playerView').classList.add('hidden');
    return false;
  }
  $('importView').classList.add('hidden');
  $('playerView').classList.remove('hidden');
  $('count').textContent = `${tracks.length} piste${tracks.length > 1 ? 's' : ''} à bord`;
  if (current < 0 || current >= tracks.length) {
    current = Math.floor(Math.random() * tracks.length);
  }
  paintStation();
  return true;
}

function paintStation() {
  const t = tracks[current];
  if (!t) return;
  $('trackName').textContent = t.name;
  $('freq').textContent = fakeFreq(t);
  $('time').textContent = `${fmt(radioPos(t))} / ${fmt(t.duration)}`;
  $('seek').style.width = `${(radioPos(t) / t.duration) * 100}%`;
}

async function playCurrent() {
  const t = tracks[current];
  if (!t) return;
  paintStation();
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  const rec = await get(S_TRACKS, t.id);
  if (!rec || !rec.blob) return;
  const url = URL.createObjectURL(rec.blob);
  objectUrl = url;
  audio.src = url;
  audio.load();
  await new Promise((res) => {
    if (audio.readyState >= 1) res();
    else audio.addEventListener('loadedmetadata', res, { once: true });
  });
  if (objectUrl !== url) return;
  try { audio.currentTime = radioPos(t); } catch (e) {}
  if (!powered) return;
  try { await audio.play(); } catch (e) {}
  if ('mediaSession' in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: t.name,
      artist: 'VICE FM',
      album: 'VICE FM · 1986',
    });
  }
}

function next() {
  if (!tracks.length) return;
  current = (current + 1) % tracks.length;
  if (powered) playCurrent();
  else paintStation();
}
function prev() {
  if (!tracks.length) return;
  current = (current - 1 + tracks.length) % tracks.length;
  if (powered) playCurrent();
  else paintStation();
}

async function powerOn() {
  if (!tracks.length || importBusy) return;
  powered = true;
  updatePowerUI();
  if (!audio.src) {
    await playCurrent();
    return;
  }
  const t = tracks[current];
  if (t && t.duration) {
    try { audio.currentTime = radioPos(t); } catch (e) {}
  }
  try { await audio.play(); } catch (e) {}
  updatePowerUI();
}

function powerOff() {
  powered = false;
  audio.pause();
  updatePowerUI();
}

function updatePowerUI() {
  const on = powered && !audio.paused;
  $('powerBtn').classList.toggle('on', on);
  $('eq').classList.toggle('live', on);
  $('onair').style.opacity = on ? '1' : '0.25';
}

async function importFiles(fileList) {
  if (importBusy) return;
  const files = [...fileList].filter((f) => f.type.startsWith('audio') || /\.mp3$/i.test(f.name));
  if (!files.length) return;
  importBusy = true;
  const wasEmpty = !tracks.length;
  $('emptyMsg').classList.add('hidden');
  $('importing').classList.remove('hidden');
  let done = 0;
  for (const f of files) {
    $('importStatus').textContent = `Import ${done + 1}/${files.length} — ${f.name}`;
    $('importBar').style.width = `${(done / files.length) * 100}%`;
    const duration = await readDuration(f);
    const t = {
      id: `${Date.now()}-${done}-${Math.floor(Math.random() * 1e9).toString(36)}`,
      name: f.name.replace(/\.[^.]+$/, ''),
      duration,
      phase: Math.random() * 86400,
      addedAt: Date.now() + done,
      blob: f,
    };
    await putRecord(t);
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
  if (powered) powerOff();
  else powerOn();
});
$('nextBtn').addEventListener('click', next);
$('prevBtn').addEventListener('click', prev);

audio.addEventListener('play', updatePowerUI);
audio.addEventListener('pause', updatePowerUI);
audio.addEventListener('ended', next);
audio.addEventListener('error', () => {
  if (tracks.length > 1) next();
});

if ('mediaSession' in navigator) {
  navigator.mediaSession.setActionHandler('previoustrack', prev);
  navigator.mediaSession.setActionHandler('nexttrack', next);
  navigator.mediaSession.setActionHandler('play', powerOn);
  navigator.mediaSession.setActionHandler('pause', powerOff);
}

$('resetBtn').addEventListener('click', async () => {
  const ok = confirm('Effacer toute la bibliothèque de VICE FM ?');
  if (!ok) return;
  powerOff();
  audio.removeAttribute('src');
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = null;
  await clearStore(S_TRACKS);
  await clearStore(S_META);
  epoch = null;
  current = -1;
  tracks = [];
  $('playerView').classList.add('hidden');
  $('importView').classList.remove('hidden');
});

setInterval(() => {
  const t = tracks[current];
  if (!t || !t.duration) return;
  const pos = radioPos(t);
  $('time').textContent = `${fmt(pos)} / ${fmt(t.duration)}`;
  $('seek').style.width = `${(pos / t.duration) * 100}%`;
}, 250);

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
