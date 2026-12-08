/* ===== PART A: basics, state, storage ===== */
const $ = s => document.querySelector(s);
const au = $('#au');                 // audio element
const root = document.documentElement;
const EXT = /\.(mp3|m4a|aac|wav|flac|ogg|oga|opus|weba|webm)$/i;   // support aagura file types

// ---- State ----
let T = [];             // library: ella tracks
let cur = null;         // ippo play aagura track
let tab = 'tracks';     // 'tracks' illa 'artists'
let af = null;          // artist filter
let q = '';             // search text
let dirH = null;        // folder handle (Chrome/Edge)
let shuf = false, rep = 0;           // rep: 0 off, 1 all, 2 one
let ctx, an, data;      // Web Audio (visualizer)
let hue = 100;          // ippo use panra green hue
let curUrl, coverUrl;   // blob URLs
let scanning = false, seeking = false;

// ---- Small helpers ----
const fmt = s => isFinite(s) && s > 0
  ? Math.floor(s/60) + ':' + String(Math.floor(s%60)).padStart(2, '0') : '';
const esc = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/'/g,'&#39;');
const hashHue = s => { let h = 0; for (const c of s) h = (h*31 + c.charCodeAt(0)) % 360; return h };
const ico = (el, n) => el.querySelector('use').setAttribute('href', '#i-' + n);
const setPct = el => el.style.setProperty('--pct', (el.value/el.max*100) + '%');

// ---- IndexedDB ----
const DB = new Promise((res, rej) => {
  try{
    const r = indexedDB.open('soul-escape', 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('kv');                       // key-value: folder handle
      r.result.createObjectStore('tracks', {keyPath:'id'});   // songs
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }catch(e){ rej(e) }
});

// tx(): oru chinna helper. store, mode, function kudutha result return pannum
const tx = async (store, mode, fn) => {
  try{
    const d = await DB;
    return await new Promise((res, rej) => {
      const t = d.transaction(store, mode);
      const req = fn(t.objectStore(store));
      t.oncomplete = () => res(req && req.result);
      t.onerror = () => rej(t.error);
    });
  }catch(e){ return null }
};

// oru track-ah database la save panna
const save = t => tx('tracks', 'readwrite', o => o.put({
  id:t.id, path:t.path, fh:t.fh, blob:t.blob, size:t.size, mod:t.mod,
  title:t.title, artist:t.artist, dur:t.dur, hue:t.hue, cover:t.cover
}));


/* ===== PART B: read files + import ===== */

// ---- 1) ID3 tags: title, artist, cover ----
const txt = d => new TextDecoder(['iso-8859-1','utf-16','utf-16be','utf-8'][d[0]] || 'utf-8')
  .decode(d.subarray(1)).replace(/\0/g, '').trim();

async function tags(file){
  const t = {};
  try{
    const b = new Uint8Array(await file.slice(0, 800000).arrayBuffer());   // first 800KB mattum
    if (b[0] !== 73 || b[1] !== 68 || b[2] !== 51) return t;               // ID3 header illana stop
    const v = b[3];                                                         // ID3 version
    const end = Math.min(10 + ((b[6]<<21)|(b[7]<<14)|(b[8]<<7)|b[9]), b.length);
    let p = 10;
    while (p + 10 < end){
      const id = String.fromCharCode(b[p], b[p+1], b[p+2], b[p+3]);        // frame name
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      const s = v === 4
        ? ((b[p+4]<<21)|(b[p+5]<<14)|(b[p+6]<<7)|b[p+7])
        : ((b[p+4]<<24)|(b[p+5]<<16)|(b[p+6]<<8)|b[p+7]);
      const d = b.subarray(p + 10, p + 10 + s);
      p += 10 + s;
      if (id === 'TIT2') t.title = txt(d);            // title
      else if (id === 'TPE1') t.artist = txt(d);      // artist
      else if (id === 'APIC' && !t.cover){            // cover picture
        for (let i = 1; i < Math.min(d.length - 4, 120); i++){
          const jpg = d[i] === 255 && d[i+1] === 216;
          const png = d[i] === 137 && d[i+1] === 80 && d[i+2] === 78;
          if (jpg || png){ t.cover = new Blob([d.slice(i)], {type: jpg ? 'image/jpeg' : 'image/png'}); break }
        }
      }
    }
  }catch(e){}
  return t;
}

// ---- 2) Cover image la irundhu dominant colour (hue) ----
const hueOf = blob => new Promise(res => {
  const u = URL.createObjectURL(blob), im = new Image();
  im.onload = () => {
    const c = document.createElement('canvas'); c.width = c.height = 16;
    const x = c.getContext('2d'); x.drawImage(im, 0, 0, 16, 16);
    const px = x.getImageData(0, 0, 16, 16).data;
    let best = 0, h = null;
    for (let i = 0; i < px.length; i += 4){
      const r = px[i]/255, g = px[i+1]/255, b = px[i+2]/255;
      const mx = Math.max(r,g,b), mn = Math.min(r,g,b), d = mx - mn;
      if (d < .12 || mx < .2) continue;                  // grey / dark pixels skip
      const w = d * mx;                                  // colourful + bright = score
      if (w > best){
        best = w;
        h = 60 * (mx === r ? ((g-b)/d % 6) : mx === g ? (b-r)/d + 2 : (r-g)/d + 4);
        if (h < 0) h += 360;
      }
    }
    URL.revokeObjectURL(u); res(h);
  };
  im.onerror = () => { URL.revokeObjectURL(u); res(null) };
  im.src = u;
});

// ---- 3) Song duration ----
const durOf = f => new Promise(res => {
  const a = new Audio(), u = URL.createObjectURL(f);
  a.preload = 'metadata';
  const done = v => { URL.revokeObjectURL(u); res(v) };
  a.onloadedmetadata = () => done(a.duration);
  a.onerror = () => done(0);
  setTimeout(() => done(0), 4000);
  a.src = u;
});

// ---- 4) File -> track object ----
async function readFile(f, extra){
  const m = await tags(f);
  const t = {
    title: m.title || f.name.replace(/\.[^.]+$/, '').replace(/_+/g, ' '),   // tag illana file name
    artist: m.artist || 'Unknown artist',
    cover: m.cover, size: f.size, mod: f.lastModified,
    dur: await durOf(f), ...extra
  };
  t.hue = m.cover ? await hueOf(m.cover) : null;
  return t;
}

// ---- 5) Folder import ----
const hasFS = !!window.showDirectoryPicker;
const inFrame = (() => { try{ return window.self !== window.top }catch(e){ return true } })();

// folder permission kekkum (user click pannina mattum prompt varum)
const perm = async () => {
  if (!dirH) return true;
  try{
    if (await dirH.queryPermission({mode:'read'}) === 'granted') return true;
    return await dirH.requestPermission({mode:'read'}) === 'granted';
  }catch(e){ return false }
};

// folder + ella subfolders-um nadandhu audio files kandupidikkum
async function walk(dir, path, out){
  for await (const [name, h] of dir.entries()){
    if (h.kind === 'directory') await walk(h, path + name + '/', out);
    else if (EXT.test(name)) out.push({h, path: path + name});
  }
}

// folder scan: pudhu songs add, maarunadhu update, delete aanadhu remove
async function scan(){
  if (!dirH || scanning) return;
  scanning = true; $('#rescan').hidden = false;
  try{
    note('Scanning “' + dirH.name + '”…');
    const found = [];
    await walk(dirH, '', found);
    const byPath = new Map(T.map(t => [t.path, t]));
    const seen = new Set();
    let added = 0;
    for (const {h, path} of found){
      seen.add(path);
      const f = await h.getFile(), old = byPath.get(path);
      if (old && old.size === f.size && old.mod === f.lastModified){ old.fh = h; continue }   // maaralai, skip
      const t = await readFile(f, {id: path, path, fh: h});
      if (old) T.splice(T.indexOf(old), 1);
      T.push(t); save(t); added++;
      if (added % 8 === 1){ note('Importing songs… ' + T.length + ' in library'); render() }
    }
    for (const t of T.filter(t => t.fh && !seen.has(t.path))){      // folder la illaadha songs remove
      T.splice(T.indexOf(t), 1);
      tx('tracks', 'readwrite', o => o.delete(t.id));
    }
    note(found.length ? '' : 'No audio files found in this folder.');
  }catch(e){ note('Could not read the folder. Try importing it again.') }
  scanning = false; render();
}

// Import folder button
async function pickDir(){
  if (!hasFS || inFrame){ $('#f2').click(); return }      // copy mode (hidden folder input)
  try{ dirH = await showDirectoryPicker({mode:'read'}) }  // folder link mode
  catch(e){ if (e.name !== 'AbortError') $('#f2').click(); return }
  await tx('kv', 'readwrite', o => o.put(dirH, 'dir'));  // folder handle save
  scan();
}

// Files button, folder input, drag and drop: ellam inga varum (copy mode)
async function addFiles(files){
  const fl = [...files].filter(f => f.type.startsWith('audio/') || EXT.test(f.name));
  if (!fl.length) return;
  let n = 0;
  for (const f of fl){
    const id = 'f:' + f.name + ':' + f.size + ':' + f.lastModified;
    if (T.some(t => t.id === id)) continue;               // already irukku, skip
    note('Saving songs… ' + (++n) + ' of ' + fl.length);
    const t = await readFile(f, {id, path: id, blob: f});
    T.push(t); await save(t);
    if (n % 5 === 0) render();
  }
  note(''); render();
}


/* ===== PART C: UI (render, theme) ===== */

// status bar message (optional button-oda)
function note(msg, label, fn){
  const s = $('#st');
  if (!msg){ s.hidden = true; return }
  s.hidden = false;
  s.innerHTML = '<span></span>' + (label ? '<button></button>' : '');
  s.firstChild.textContent = msg;
  if (label){ const b = s.querySelector('button'); b.textContent = label; b.onclick = fn }
}

// ippo list la kaattavendiya tracks (filter + sort)
const view = () => T
  .filter(t => (!af || t.artist === af) && (!q || (t.title + ' ' + t.artist).toLowerCase().includes(q)))
  .sort((a, b) => a.title.localeCompare(b.title, undefined, {numeric: true}));

function render(){
  const ol = $('#ol');

  // artist -> song count
  const ac = new Map();
  T.forEach(t => ac.set(t.artist, (ac.get(t.artist) || 0) + 1));

  $('#t-tracks').textContent = 'Tracks' + (T.length ? ' · ' + T.length : '');
  $('#t-artists').textContent = 'Artists' + (ac.size ? ' · ' + ac.size : '');
  $('#t-tracks').classList.toggle('on', tab === 'tracks');
  $('#t-artists').classList.toggle('on', tab === 'artists');
  $('#chip').hidden = !af;
  if (af) $('#chip span').textContent = af;

  // library empty -> welcome screen
  if (!T.length){
    ol.innerHTML = `<div class='empty'><h2>Build your library</h2><p>Choose your music folder once. Every song is imported, and the library is still here next time you open the player.</p><button class='add' id='dir2'><svg><use href='#i-dir'/></svg>Choose music folder</button></div>`;
    $('#dir2').onclick = pickDir;
    return;
  }

  let h = '';
  if (tab === 'artists'){
    [...ac]
      .filter(([a]) => !q || a.toLowerCase().includes(q))
      .sort((a, b) => a[0].localeCompare(b[0]))
      .forEach(([a, n]) => {
        const hh = hashHue(a);
        h += `<li data-a='${esc(a)}'><span class='av' style='background:hsl(${90 + hh%40},22%,28%);color:hsl(${90 + hh%40},40%,82%)'>${esc(a.trim()[0] || '?').toUpperCase()}</span><span style='min-width:0'><b>${esc(a)}</b><small>${n} song${n > 1 ? 's' : ''}</small></span><span></span></li>`;
      });
  } else {
    view().forEach((t, i) => {
      const on = t === cur;
      h += `<li class='${on ? 'cur' : ''}' data-i='${esc(t.id)}'><span class='n'>${on && !au.paused ? '♪' : i + 1}</span><span style='min-width:0'><b>${esc(t.title)}</b><small>${esc(t.artist)}</small></span><span class='d'>${fmt(t.dur)}</span></li>`;
    });
  }
  ol.innerHTML = h || `<div class='empty'><p>Nothing matches your search.</p></div>`;
}

// background blobs + visualizer colour (green range)
function theme(h, cover){
  const gh = 90 + h % 36;
  hue = gh;
  const bl = document.querySelectorAll('.blob');
  bl[0].style.background = `hsl(${gh},34%,40%)`;
  bl[1].style.background = `hsl(${gh + 35},30%,36%)`;
  bl[2].style.background = `hsl(${gh - 25},30%,32%)`;
  const a = $('.art');
  a.style.backgroundImage = cover ? `url(${cover})` : 'none';
  a.classList.toggle('on', !!cover);
  const c = $('#cover');
  c.style.backgroundImage = cover ? `url(${cover})` : '';
  c.querySelector('svg').style.display = cover ? 'none' : '';
}

// ippo play aagura song info-ah screen la kaattu
function show(){
  const t = cur;
  if (!t) return;
  if (coverUrl) URL.revokeObjectURL(coverUrl);
  coverUrl = t.cover ? URL.createObjectURL(t.cover) : null;
  $('#ti').textContent = t.title;
  $('#ar').textContent = t.artist;
  document.title = t.title + ' · Soul Escape';
  theme(t.hue ?? hashHue(t.title), coverUrl);
  if ('mediaSession' in navigator){
    navigator.mediaSession.metadata = new MediaMetadata({
      title: t.title, artist: t.artist, artwork: t.cover ? [{src: coverUrl}] : []
    });
  }
}


/* ===== PART D: playback + visualizer ===== */

async function play(t, go = true){
  // folder mode: permission irukkaanu check
  if (t.fh && !(await perm())){
    note('Allow access to your music folder to play songs.', 'Allow access', async () => {
      if (await perm()){ note(''); play(t) }
    });
    return;
  }
  let f;
  try{ f = t.blob || await t.fh.getFile() }
  catch(e){ note('That file was moved or deleted. Rescan your folder to update the library.'); return }

  cur = t;
  if (curUrl) URL.revokeObjectURL(curUrl);
  curUrl = URL.createObjectURL(f);
  au.src = curUrl;
  show(); render();
  if (go) au.play().catch(() => {});
}

// d = +1 next, -1 previous. auto = song thaana mudinjadhu
function step(d, auto){
  const l = view();
  if (!l.length) return;
  if (auto && rep === 2){ au.currentTime = 0; au.play(); return }   // repeat one
  const i = l.indexOf(cur);
  let n;
  if (d > 0 && shuf && l.length > 1){
    do n = Math.floor(Math.random() * l.length); while (n === i);       // shuffle
  } else {
    n = i + d;
    if (n >= l.length){ if (rep === 1 || !auto) n = 0; else { au.pause(); return } }
    if (n < 0) n = l.length - 1;
  }
  play(l[n]);
}
const next = auto => step(1, auto);
const prev = () => { if (au.currentTime > 3) au.currentTime = 0; else step(-1) };

function toggle(){
  if (!cur){ const l = view(); if (l.length) play(l[0]); return }
  if (ctx && ctx.state === 'suspended') ctx.resume();
  au.paused ? au.play() : au.pause();
}

// ---- Web Audio graph: audio -> analyser -> speakers ----
function graph(){
  if (ctx) return;
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  const src = ctx.createMediaElementSource(au);
  an = ctx.createAnalyser();
  an.fftSize = 256; an.smoothingTimeConstant = .85;
  data = new Uint8Array(an.frequencyBinCount);
  src.connect(an); an.connect(ctx.destination);
}

// ---- Visualizer canvas ----
const cv = $('#cv'), g = cv.getContext('2d');
const reduce = matchMedia('(prefers-reduced-motion:reduce)').matches;
function size(){
  const r = cv.getBoundingClientRect(), d = Math.min(devicePixelRatio || 1, 2);
  cv.width = r.width * d; cv.height = r.height * d;
}
addEventListener('resize', size); size();

let sm = 0;   // smoothed bass
function draw(){
  requestAnimationFrame(draw);
  const W = cv.width, H = cv.height, N = 44;
  g.clearRect(0, 0, W, H);
  const live = an && !au.paused;
  if (live) an.getByteFrequencyData(data);

  // bass level -> CSS variable --p (cover glow + background pulse)
  let bass = 0;
  if (live){ for (let i = 0; i < 6; i++) bass += data[i]; bass = bass/6/255 }
  sm += (bass - sm) * .3;
  root.style.setProperty('--p', reduce ? 0 : (sm*sm).toFixed(3));

  // bars: center la bass, rendu pakkamum treble
  const bw = W/N;
  g.lineCap = 'round'; g.lineWidth = bw*.5;
  for (let i = 0; i < N; i++){
    const k = i < N/2 ? N/2 - 1 - i : i - N/2;
    const v = live ? Math.pow(data[2 + k*2]/255, 1.5) : 0;
    const x = bw*(i + .5), y0 = H - bw*.8, y1 = y0 - bw*.3 - v*H*.62;
    g.strokeStyle = `hsl(${(hue + k*2) % 360},55%,84%)`;
    g.globalAlpha = live ? .9 : .35;
    g.beginPath(); g.moveTo(x, y0); g.lineTo(x, y1); g.stroke();
  }
}
draw();


/* ===== PART E: events + startup ===== */
const sk = $('#sk'), vo = $('#vo');

// ---- audio element events ----
au.onplay = () => {
  graph();
  if (ctx.state === 'suspended') ctx.resume();
  ico($('#pp'), 'pause'); $('#pp').ariaLabel = 'Pause';
  render();
};
au.onpause = () => { ico($('#pp'), 'play'); $('#pp').ariaLabel = 'Play'; render() };
au.onended = () => next(true);
au.onloadedmetadata = () => {
  $('#du').textContent = fmt(au.duration) || '0:00';
  if (cur && !cur.dur && au.duration){ cur.dur = au.duration; save(cur) }
};
au.ontimeupdate = () => {
  $('#cu').textContent = fmt(au.currentTime) || '0:00';
  if (!seeking && au.duration){ sk.value = au.currentTime/au.duration*1000; setPct(sk) }
};

// ---- seek + volume ----
sk.oninput = () => { seeking = true; setPct(sk); $('#cu').textContent = fmt(sk.value/1000*au.duration) || '0:00' };
sk.onchange = () => { if (au.duration) au.currentTime = sk.value/1000*au.duration; seeking = false };
vo.oninput = () => { au.volume = vo.value/100; setPct(vo) };
au.volume = .8; setPct(vo);

// ---- buttons ----
$('#pp').onclick = toggle;
$('#next').onclick = () => next(false);
$('#prev').onclick = prev;
$('#shuf').onclick = e => { shuf = !shuf; e.currentTarget.classList.toggle('on', shuf) };
$('#rep').onclick = e => {
  rep = (rep + 1) % 3;
  const b = e.currentTarget; b.dataset.m = rep; b.classList.toggle('on', rep > 0);
};
$('#q').oninput = e => { q = e.target.value.toLowerCase().trim(); render() };
$('#t-tracks').onclick = () => { tab = 'tracks'; render() };
$('#t-artists').onclick = () => { tab = 'artists'; render() };
$('#chip button').onclick = () => { af = null; render() };
$('#dir').onclick = pickDir;
$('#rescan').onclick = async () => { if (await perm()) scan() };
$('#f1').onchange = e => { addFiles(e.target.files); e.target.value = '' };
$('#f2').onchange = e => { addFiles(e.target.files); e.target.value = '' };

// ---- list click (event delegation) ----
$('#ol').onclick = e => {
  const li = e.target.closest('li');
  if (!li) return;
  if (li.dataset.a !== undefined){            // artist click -> filter
    af = li.dataset.a; tab = 'tracks'; render(); $('#ol').scrollTop = 0;
  } else {                                    // song click -> play
    const t = T.find(x => x.id === li.dataset.i);
    if (t) play(t);
  }
};

// ---- drag and drop ----
addEventListener('dragover', e => { e.preventDefault(); document.body.classList.add('drop') });
addEventListener('dragleave', e => { if (!e.relatedTarget) document.body.classList.remove('drop') });
addEventListener('drop', e => { e.preventDefault(); document.body.classList.remove('drop'); addFiles(e.dataTransfer.files) });

// ---- keyboard shortcuts ----
addEventListener('keydown', e => {
  if (e.target.tagName === 'INPUT' && e.target.type !== 'range') return;   // search box la type panra bodhu skip
  if (e.code === 'Space'){ e.preventDefault(); toggle() }
  else if (e.code === 'ArrowRight') au.currentTime += 5;
  else if (e.code === 'ArrowLeft') au.currentTime -= 5;
  else if (e.code === 'ArrowUp' && e.target !== vo){ e.preventDefault(); vo.value = Math.min(100, +vo.value + 5); vo.oninput() }
  else if (e.code === 'ArrowDown' && e.target !== vo){ e.preventDefault(); vo.value = Math.max(0, +vo.value - 5); vo.oninput() }
  else if (e.key === 'n') next(false);
  else if (e.key === 'p') prev();
  else if (e.key === 's') $('#shuf').click();
  else if (e.key === 'r') $('#rep').click();
});

// ---- lock screen / media keys ----
if ('mediaSession' in navigator){
  const m = navigator.mediaSession;
  m.setActionHandler('play', toggle);
  m.setActionHandler('pause', toggle);
  m.setActionHandler('previoustrack', prev);
  m.setActionHandler('nexttrack', () => next(false));
}

// ---- startup: saved library udane kaattu, apparam folder sync ----
theme(100, null);
(async () => {
  T = (await tx('tracks', 'readonly', o => o.getAll())) || [];
  dirH = await tx('kv', 'readonly', o => o.get('dir'));
  render();
  if (dirH){
    $('#rescan').hidden = false;
    let p = 'prompt';
    try{ p = await dirH.queryPermission({mode:'read'}) }catch(e){}
    if (p === 'granted') scan();
    else note('Allow access to “' + dirH.name + '” to play and refresh your library.', 'Allow access', async () => {
      if (await perm()){ note(''); scan() }
    });
  }
})();
