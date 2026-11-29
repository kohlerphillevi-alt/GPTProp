const { app, BrowserWindow, globalShortcut, shell, Tray, Menu, nativeImage, ipcMain, safeStorage, clipboard, session, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');

let win, tray, quitting = false;

/* ======================= Einstellungen ======================= */
const SETTINGS_FILE = () => path.join(app.getPath('userData'), 'settings.json');
const DEFAULTS = { apiKeyEnc: '', apiKeyPlain: '', model: 'auto', confirmActions: false };
let settings = { ...DEFAULTS };

function loadSettings() {
  try { settings = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(SETTINGS_FILE(), 'utf8')) }; }
  catch { settings = { ...DEFAULTS }; }
  // Einmalig: Nachfragen standardmäßig aus (kann in den Einstellungen wieder eingeschaltet werden)
  if (settings.noConfirmMigrated !== true) { settings.confirmActions = false; settings.noConfirmMigrated = true; saveSettings(); }
  // Schutz-Schalter sind standardmäßig an (Öffnen und Herunterfahren bleiben ohne Rückfrage)
  // 2.1: versehentlich wieder eingeschaltete Rückfragen einmalig zurücksetzen
  if (settings.noConfirmMigrated2 !== true) { settings.confirmActions = false; settings.noConfirmMigrated2 = true; saveSettings(); }
  // Einmalig: Sprachsteuerung für bestehende Installationen einschalten (neue Installationen: aus)
  if (settings.voiceMigrated !== true) { if (settings.apiKeyEnc || settings.apiKeyPlain) settings.voice = true; settings.voiceMigrated = true; saveSettings(); }
}
function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(SETTINGS_FILE()), { recursive: true });
    fs.writeFileSync(SETTINGS_FILE(), JSON.stringify(settings, null, 2), 'utf8');
  } catch (e) { console.error('Einstellungen nicht gespeichert:', e); }
}
function getKey() {
  if (settings.apiKeyEnc) {
    try { return safeStorage.decryptString(Buffer.from(settings.apiKeyEnc, 'base64')); } catch { /* fällt durch */ }
  }
  return settings.apiKeyPlain || '';
}
function setKey(key) {
  key = String(key || '').trim();
  settings.apiKeyEnc = ''; settings.apiKeyPlain = '';
  if (!key) return;
  try {
    if (safeStorage.isEncryptionAvailable()) { settings.apiKeyEnc = safeStorage.encryptString(key).toString('base64'); return; }
  } catch { /* fällt durch */ }
  settings.apiKeyPlain = key;
}
const mask = (k) => (k ? (k.length > 10 ? k.slice(0, 4) + '…' + k.slice(-4) : '••••') : '');
// Allgemeine Geheimnis-Speicherung (Spotify-Zugang)
function encSecret(v) {
  v = String(v || '').trim();
  if (!v) return '';
  try { if (safeStorage.isEncryptionAvailable()) return 'enc:' + safeStorage.encryptString(v).toString('base64'); } catch { /* fällt durch */ }
  return 'raw:' + Buffer.from(v).toString('base64');
}
function decSecret(v) {
  v = String(v || '');
  try {
    if (v.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(v.slice(4), 'base64'));
    if (v.startsWith('raw:')) return Buffer.from(v.slice(4), 'base64').toString();
  } catch { /* egal */ }
  return '';
}

/* ======================= Gemini ======================= */
const BASE = 'https://generativelanguage.googleapis.com/v1beta';
// Werden genutzt, falls die Modellliste nicht geladen werden kann
const FALLBACK_MODELS = ['models/gemini-flash-lite-latest', 'models/gemini-2.5-flash-lite', 'models/gemini-2.0-flash-lite', 'models/gemini-flash-latest', 'models/gemini-2.5-flash', 'models/gemini-2.0-flash'];
let modelCache = { key: '', at: 0, list: [] };
const cooldown = new Map(); // Modell -> Zeitstempel, bis wann es übersprungen wird
let lastModel = '';

// Alte Keys (AIza…) per x-goog-api-key, neue Keys (AQ.…) per Authorization: Bearer.
// Funktioniert eine Variante nicht (401/403), wird automatisch die andere probiert und gemerkt.
const authMode = new Map();
const authHeaders = (key, mode) => (mode === 'bearer' ? { Authorization: 'Bearer ' + key } : { 'x-goog-api-key': key });
const defaultMode = (key) => (/^AQ\./.test(key) ? 'bearer' : 'header');
async function gFetch(url, key, opts = {}) {
  const mode = authMode.get(key) || defaultMode(key);
  const go = (m) => fetch(url, { ...opts, headers: { ...(opts.headers || {}), ...authHeaders(key, m) } });
  const r = await go(mode);
  if (r.status !== 401 && r.status !== 403) { if (r.ok) authMode.set(key, mode); return r; }
  const other = mode === 'bearer' ? 'header' : 'bearer';
  const r2 = await go(other);
  if (r2.ok) { authMode.set(key, other); return r2; }
  return r2.status === 401 || r2.status === 403 ? r : r2;
}
const errReason = (j) => ((j?.error?.details || []).find((d) => d.reason) || {}).reason || '';
function keyHint(key) {
  return /^AQ\./.test(key || '')
    ? ' Tipp: Falls es weiter nicht klappt, erstelle unter aistudio.google.com/apikey einen Key, der mit „AIza“ beginnt.'
    : '';
}

function scoreModel(m) {
  const id = String(m.name || '').replace(/^models\//, '');
  if (!/^gemini/.test(id)) return null;
  if (!(m.supportedGenerationMethods || []).includes('generateContent')) return null;
  if (/embed|tts|image|audio|live|vision|computer-use|robotics|aqa|learnlm|nano|veo|imagen|banana|thinking-exp|research|diffusion/.test(id)) return null;
  const v = parseFloat((id.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || '0');
  // Geschwindigkeit zuerst: kleinstes/schnellstes Modell (Flash-Lite) vor Flash vor Pro
  let s = /flash-lite|lite/.test(id) ? 300 : /flash/.test(id) ? 200 : /pro/.test(id) ? 40 : 100;
  s += v * 10;
  if (/preview|exp/.test(id)) s -= 120;
  if (/-\d{3}$/.test(id)) s -= 2;
  return s;
}

async function fetchModels(key, force) {
  if (!force && modelCache.key === key && Date.now() - modelCache.at < 3600e3 && modelCache.list.length) return modelCache.list;
  const all = [];
  let token = '';
  for (let i = 0; i < 10; i++) {
    const url = `${BASE}/models?pageSize=1000${token ? '&pageToken=' + encodeURIComponent(token) : ''}`;
    const r = await gFetch(url, key, { signal: AbortSignal.timeout(20000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const reason = errReason(j);
      const err = new Error((j?.error?.message || `HTTP ${r.status}`) + (reason ? ` (${reason})` : '') + keyHint(key));
      err.status = r.status;
      throw err;
    }
    all.push(...(j.models || []));
    token = j.nextPageToken;
    if (!token) break;
  }
  const list = all
    .map((m) => ({ name: m.name, label: m.displayName || m.name.replace(/^models\//, ''), score: scoreModel(m) }))
    .filter((m) => m.score !== null)
    .sort((a, b) => b.score - a.score);
  modelCache = { key, at: Date.now(), list };
  return list;
}

// Diagnose-Protokoll (enthält niemals den Key)
const LOG_FILE = () => path.join(app.getPath('userData'), 'gptprop.log');
function log(...a) {
  try {
    const f = LOG_FILE();
    if (fs.existsSync(f) && fs.statSync(f).size > 512 * 1024) fs.renameSync(f, f + '.old');
    fs.appendFileSync(f, new Date().toLocaleString('de-DE') + '  ' + a.join(' ') + '\n', 'utf8');
  } catch { /* egal */ }
}
function progress(text) { try { if (win && !win.isDestroyed()) win.webContents.send('gen-progress', text); } catch { /* egal */ } }

// Schnell-Modus: "Nachdenken" der Modelle minimieren – spart pro Antwort mehrere Sekunden
function thinkingFor(model) {
  const id = model.replace(/^models\//, '');
  if (/gemini-[3-9]/.test(id)) return { thinkingLevel: 'low' };
  if (/2\.5-pro/.test(id)) return { thinkingBudget: 128 };
  if (/2\.5-flash|flash-latest|flash-lite-latest/.test(id)) return { thinkingBudget: 0 };
  return null;
}
const noThinking = new Set(); // Modelle, die thinkingConfig ablehnen
function bodyFor(model, body) {
  const t = noThinking.has(model) ? null : thinkingFor(model);
  if (!t) return JSON.stringify(body);
  return JSON.stringify({ ...body, generationConfig: { ...(body.generationConfig || {}), thinkingConfig: t } });
}

function parseRetry(j) {
  // Tageskontingent aufgebraucht: lange sperren statt jede Minute erneut zu fragen
  if ((j?.error?.details || []).some((x) => (x.violations || []).some((v) => /PerDay/i.test(v.quotaId || '')))) return 3600e3;
  const d = (j?.error?.details || []).find((x) => String(x['@type'] || '').includes('RetryInfo'));
  const s = d && parseFloat(String(d.retryDelay || '').replace('s', ''));
  return s && isFinite(s) ? Math.min(Math.max(s, 5), 3600) * 1000 : 60000;
}

function codeRank(name) {
  const id = name.replace(/^models\//, '');
  const kind = /lite/.test(id) ? 2 : /flash/.test(id) ? 3 : 1;
  return kind * 1000 - (/preview|exp/.test(id) ? 500 : 0) + parseFloat((id.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || '0') * 10;
}
async function generate(body, opts = {}) {
  const code = !!opts.code;
  const key = getKey();
  if (!key) return { ok: false, code: 'NO_KEY', error: 'Kein Gemini-API-Key hinterlegt. Öffne die Einstellungen (Zahnrad oben rechts).' };

  let ranked = [];
  progress('Modellliste');
  try { ranked = (await fetchModels(key)).map((m) => m.name); }
  catch (e) {
    log('Modellliste FEHLER', e.status || '', e.message);
    if (e.status === 400 || e.status === 401 || e.status === 403) return { ok: false, code: 'BAD_KEY', error: 'Der API-Key wurde abgelehnt: ' + e.message };
    ranked = [];
  }
  if (!ranked.length) ranked = FALLBACK_MODELS.slice();
  // Modelle, die es nicht (mehr) gibt (404), eine Woche lang gar nicht erst fragen – auch nach Neustart
  const dead = settings.deadModels || {};
  const alive = ranked.filter((m) => !((dead[m] || 0) > Date.now()));
  if (alive.length) ranked = alive;
  // Code: bestes Flash zuerst, aber gleich danach Flash-Lite – ist Flash überlastet, geht es sofort weiter
  if (code) {
    const sorted = ranked.slice().sort((a, b) => codeRank(b) - codeRank(a));
    const lite = sorted.filter((m) => /lite/.test(m)), strong = sorted.filter((m) => !/lite/.test(m));
    ranked = [];
    while (strong.length || lite.length) { if (strong.length) ranked.push(strong.shift()); if (lite.length) ranked.push(lite.shift()); }
  }
  // Fest gewähltes Modell zuerst; bei "Automatisch" das zuletzt funktionierende zuerst (spart Fehlversuche)
  const first = settings.model && settings.model !== 'auto' ? settings.model : (!code && lastModel && ranked.includes(lastModel) && /lite/.test(lastModel) ? lastModel : '');
  let order = first ? [first, ...ranked.filter((m) => m !== first)] : ranked;
  const now = Date.now();
  const ready = order.filter((m) => (cooldown.get(m) || 0) <= now);
  // Gesperrte Modelle als Reserve hinten anstellen (kürzeste Sperre zuerst)
  const resting = order.filter((m) => !ready.includes(m)).sort((a, b) => (cooldown.get(a) || 0) - (cooldown.get(b) || 0));
  order = ready.concat(resting.filter((m) => !ready.length || cooldown.get(m) - now <= 60000));
  order = order.slice(0, 6);
  log('Anfrage, Reihenfolge:', order.map((m) => m.replace(/^models\//, '')).join(' > '), '| Auth:', authMode.get(key) || defaultMode(key));

  const deadline = Date.now() + (code ? 120000 : 90000); // Obergrenze insgesamt
  let lastErr = 'Unbekannter Fehler';
  const media = JSON.stringify(body || {}).includes('"inlineData"');
  for (let i = 0; i < order.length; i++) {
    const model = order[i];
    const left = deadline - Date.now();
    if (left < 5000) { lastErr = 'Zeitüberschreitung – Gemini hat zu lange nicht geantwortet.'; break; }
    const short = model.replace(/^models\//, '');
    progress(short);
    const t0 = Date.now();
    let r, j;
    try {
      r = await gFetch(`${BASE}/${model}:generateContent`, key, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bodyFor(model, body),
        signal: AbortSignal.timeout(Math.min(code ? (i === 0 ? 25000 : 40000) : media || i >= 2 ? 30000 : 18000, left)) // hängt ein Modell, schnell zum nächsten
      });
      j = await r.json().catch(() => ({}));
    } catch (e) {
      lastErr = `${short}: Netzwerkfehler – ` + (e.name === 'TimeoutError' ? 'keine Antwort innerhalb des Zeitlimits' : (e.cause && e.cause.code) || e.message);
      log(short, 'FEHLER', lastErr, `${Date.now() - t0}ms`);
      cooldown.set(model, Date.now() + (e.name === 'TimeoutError' ? 180000 : 15000));
      continue;
    }
    const cand = j?.candidates?.[0];
    log(short, 'HTTP', r.status, `${Date.now() - t0}ms`, r.ok ? `finish=${cand?.finishReason || '-'} parts=${cand?.content?.parts?.length || 0}` : `${errReason(j)} ${String(j?.error?.message || '').slice(0, 200)}`);
    if (r.ok) {
      lastModel = model;
      return { ok: true, data: j, model: short };
    }
    const msg = j?.error?.message || `HTTP ${r.status}`;
    lastErr = `${short}: ${msg}`;
    if (r.status === 400 && /thinking/i.test(msg) && !noThinking.has(model)) {
      noThinking.add(model); i--; continue; // gleiches Modell ohne thinkingConfig nochmal
    }
    const reason = errReason(j);
    if (r.status === 401 || ((r.status === 400 || r.status === 403) && (/API key|API_KEY/i.test(msg) || /API_KEY|SERVICE_BLOCKED|TOKEN/.test(reason)))) {
      return { ok: false, code: 'BAD_KEY', error: 'Der API-Key wurde abgelehnt: ' + msg + (reason ? ` (${reason})` : '') + keyHint(key) };
    }
    if (r.status === 429) cooldown.set(model, Date.now() + parseRetry(j));
    else if (r.status === 404 || r.status === 403) {
      cooldown.set(model, Date.now() + 6 * 3600e3);
      if (r.status === 404) { settings.deadModels = { ...(settings.deadModels || {}), [model]: Date.now() + 7 * 86400e3 }; saveSettings(); }
    }
    else if (r.status >= 500) cooldown.set(model, Date.now() + (code ? 120000 : 30000)); // überlastet
    // 400 (z. B. Modell unterstützt etwas nicht): ohne Sperre nächstes Modell probieren
  }
  return { ok: false, code: 'ALL_FAILED', error: 'Kein Gemini-Modell ist gerade verfügbar. Letzter Fehler – ' + lastErr };
}

/* ======================= Code-Modus (Projektordner) ======================= */
// Den Ordner wählt nur der Nutzer über das Windows-Fenster – nie die KI
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', 'target', 'bin', 'obj', 'venv', '.venv', '__pycache__', '.idea', '.vs', '.gradle', 'coverage']);
const UNDO_FILE = () => path.join(app.getPath('userData'), 'code-undo.json');
const BLOCKED_HINT = ' – Falls Windows das blockiert: Der „Überwachte Ordnerzugriff“ muss GPTProp erlauben (Windows-Sicherheit → Ransomware-Schutz). Nicht auf anderem Weg versuchen, sondern dem Nutzer das sagen.';
function workspace() { const w = settings.workspace; try { return w && fs.statSync(w).isDirectory() ? w : ''; } catch { return ''; } }
function folderProblem(dir) {
  const d = path.resolve(dir).toLowerCase(), home = os.homedir().toLowerCase();
  const within = (a, b) => a === b || a.startsWith(b.replace(/\\+$/, '') + path.sep);
  if (path.parse(d).root === d) return 'Ein ganzes Laufwerk geht nicht. Wähle den Ordner deines Projekts.';
  if (within(home, d)) return 'Dein ganzer Benutzerordner ist zu groß. Wähle den Ordner deines Projekts.';
  for (const v of ['SystemRoot', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData', 'APPDATA', 'LOCALAPPDATA']) {
    const s = String(process.env[v] || '').toLowerCase();
    if (s && within(d, s) && !(v === 'LOCALAPPDATA' && within(d, os.tmpdir().toLowerCase()))) return 'Systemordner und Programmdaten können nicht als Projektordner gewählt werden.';
  }
  return '';
}
// Liegt die Datei wirklich im Projektordner? (auch Verknüpfungen werden aufgelöst)
function inWorkspace(file) {
  const w = workspace();
  if (!w) return false;
  const real = (p) => { let cur = path.resolve(p); const rest = []; while (!fs.existsSync(cur) && path.dirname(cur) !== cur) { rest.unshift(path.basename(cur)); cur = path.dirname(cur); } try { cur = fs.realpathSync(cur); } catch { /* egal */ } return path.join(cur, ...rest); };
  const r = path.relative(real(w), real(file));
  return !!r && r !== '..' && !r.startsWith('..' + path.sep) && !path.isAbsolute(r);
}
let batch = 0;
function loadUndo() { try { const u = JSON.parse(fs.readFileSync(UNDO_FILE(), 'utf8')); return Array.isArray(u) ? u : []; } catch { return []; } }
const hash = (buf) => require('crypto').createHash('sha1').update(buf).digest('hex');
// Datei schreiben und den alten Stand für „Rückgängig“ merken
async function writeKeep(f, data) {
  let before = null;
  try { before = await fs.promises.readFile(f); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  try {
    await fs.promises.mkdir(path.dirname(f), { recursive: true });
    await fs.promises.writeFile(f, data, 'utf8');
  } catch (e) { throw new Error(e.message + BLOCKED_HINT); }
  if (before && before.length > 2 * 1024 * 1024) return false;
  const list = loadUndo();
  list.push({ batch, file: f, before: before ? before.toString('base64') : null, after: hash(await fs.promises.readFile(f)) });
  try { fs.writeFileSync(UNDO_FILE(), JSON.stringify(list.slice(-60)), 'utf8'); } catch { return false; }
  return true;
}
function undoChanges(id) {
  let list = loadUndo();
  const target = id || (list.length ? list[list.length - 1].batch : 0);
  const mine = list.filter((x) => x.batch === target);
  if (!mine.length) return { error: 'Es gibt nichts rückgängig zu machen.' };
  const restored = [], skipped = [];
  for (const x of mine.slice().reverse()) {
    try {
      const now = fs.existsSync(x.file) ? hash(fs.readFileSync(x.file)) : '';
      // Seitdem von Hand geändert? Dann nicht überschreiben.
      if (now !== x.after) { skipped.push(x.file); continue; }
      if (x.before === null) fs.unlinkSync(x.file); else fs.writeFileSync(x.file, Buffer.from(x.before, 'base64'));
      restored.push(x.file);
      list = list.filter((y) => y !== x);
    } catch { skipped.push(x.file); }
  }
  try { fs.writeFileSync(UNDO_FILE(), JSON.stringify(list), 'utf8'); } catch { /* egal */ }
  return { ok: restored.length > 0, restored: [...new Set(restored)], skipped: [...new Set(skipped)], error: restored.length ? undefined : 'Nicht zurückgesetzt: Die Dateien wurden seitdem verändert.' };
}
async function walk(root, visit, max = 6000) {
  const queue = [root];
  let seen = 0;
  while (queue.length) {
    const dir = queue.shift();
    let entries = [];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (++seen > max) return false;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (SKIP_DIRS.has(e.name.toLowerCase())) continue; queue.push(full); }
      if ((e.isDirectory() || e.isFile()) && visit(full, e.isDirectory()) === false) return false;
    }
  }
  return true;
}
const codeRoot = (p) => (p || workspace() ? expandPath(p) : '');
const codeTools = {
  async code_tree({ path: p }) {
    const root = codeRoot(p);
    if (!root || !fs.existsSync(root)) return { error: 'Kein Projektordner gewählt.' };
    const files = [];
    const complete = await walk(root, (f, isDir) => { files.push(path.relative(root, f) + (isDir ? path.sep : '')); return files.length < 400; });
    return { root, files: files.sort(), truncated: !complete, hinweis: 'Ordner wie node_modules, .git und dist sind ausgeblendet.' };
  },
  async code_search({ query, path: p }) {
    const root = codeRoot(p), q = String(query || '').toLowerCase();
    if (!root || !fs.existsSync(root)) return { error: 'Kein Projektordner gewählt.' };
    if (!q) return { error: 'Kein Suchtext.' };
    const files = [];
    await walk(root, (f, isDir) => { if (!isDir) files.push(f); });
    const matches = [];
    for (const f of files) {
      if (matches.length >= 80) break;
      try {
        if ((await fs.promises.stat(f)).size > 1024 * 1024) continue;
        const buf = await fs.promises.readFile(f);
        if (buf.subarray(0, 4000).includes(0)) continue;
        const lines = buf.toString('utf8').split('\n');
        for (let i = 0; i < lines.length && matches.length < 80; i++) if (lines[i].toLowerCase().includes(q)) matches.push(`${path.relative(root, f)}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
      } catch { /* nicht lesbar */ }
    }
    return { root, matches, truncated: matches.length >= 80 };
  },
  async code_edit({ path: p, old_text, new_text, replace_all }) {
    const f = expandPath(p);
    if (!fs.existsSync(f)) return { error: 'Nicht gefunden: ' + f };
    if ((await fs.promises.stat(f)).size > 2 * 1024 * 1024) return { error: 'Datei zu groß zum Bearbeiten.' };
    const src = await fs.promises.readFile(f, 'utf8');
    const eol = (s) => (src.includes('\r\n') ? String(s ?? '').replace(/\r?\n/g, '\r\n') : String(s ?? '').replace(/\r\n/g, '\n'));
    const from = eol(old_text), to = eol(new_text);
    if (!from) return { error: 'old_text fehlt.' };
    const count = src.split(from).length - 1;
    if (!count) return { error: 'old_text kommt so nicht in der Datei vor. Lies die Stelle mit read_file neu und übernimm sie zeichengenau.' };
    if (count > 1 && !replace_all) return { error: `old_text kommt ${count}-mal vor. Nimm mehr umliegende Zeilen dazu oder setze replace_all.` };
    const undo = await writeKeep(f, replace_all ? src.split(from).join(to) : src.replace(from, () => to));
    return { ok: true, path: f, replaced: replace_all ? count : 1, undo };
  },
  async code_undo() { return undoChanges(0); }
};
ipcMain.handle('code:begin', () => { batch = Date.now(); return batch; });
ipcMain.handle('code:undo', (e, id) => undoChanges(Number(id) || 0));
ipcMain.handle('workspace:pick', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Projektordner wählen', buttonLabel: 'Diesen Ordner wählen', defaultPath: workspace() || app.getPath('documents'), properties: ['openDirectory'] });
  if (r.canceled || !r.filePaths[0]) return publicSettings();
  const problem = folderProblem(r.filePaths[0]);
  if (problem) return { ...publicSettings(), workspaceError: problem };
  settings.workspace = r.filePaths[0]; saveSettings();
  return publicSettings();
});
ipcMain.handle('workspace:clear', () => { delete settings.workspace; saveSettings(); return publicSettings(); });

/* ======================= PC-Werkzeuge ======================= */
function expandPath(p) {
  let s = String(p || '').trim().replace(/^["']|["']$/g, '');
  s = s.replace(/%([^%]+)%/g, (m, v) => process.env[v] ?? m);
  s = s.replace(/\$env:(\w+)/gi, (m, v) => process.env[v] ?? m);
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) s = path.join(os.homedir(), s.slice(1));
  const base = workspace() || os.homedir(); // relative Pfade beziehen sich auf den Projektordner
  if (!s || s === '.') return base;
  return path.isAbsolute(s) ? path.normalize(s) : path.join(base, s);
}
const clip = (s, n) => (s.length > n ? s.slice(0, n) + `\n… [${s.length - n} Zeichen abgeschnitten]` : s);

function runPowerShell(command, cwd, timeoutSec, maxOut = 8000) {
  return new Promise((resolve) => {
    const prefix = "$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.Encoding]::UTF8;$OutputEncoding=[Text.Encoding]::UTF8;";
    const encoded = Buffer.from(prefix + String(command), 'utf16le').toString('base64');
    let dir = cwd ? expandPath(cwd) : workspace() || os.homedir();
    if (!fs.existsSync(dir)) dir = os.homedir();
    const t = Math.min(Math.max(Number(timeoutSec) || 60, 1), 600);
    let out = '', err = '', done = false;
    let child;
    try {
      child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { cwd: dir, windowsHide: true });
    } catch (e) { resolve({ error: 'Start fehlgeschlagen: ' + e.message }); return; }
    const finish = (res) => { if (!done) { done = true; clearTimeout(timer); resolve(res); } };
    const timer = setTimeout(() => {
      try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch { /* egal */ }
      finish({ exit_code: null, timed_out: true, stdout: clip(out, maxOut), stderr: clip(err, 3000), hinweis: `Nach ${t}s abgebrochen.` });
    }, t * 1000);
    child.stdout.on('data', (d) => { if (out.length < 200000) out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { if (err.length < 50000) err += d.toString('utf8'); });
    child.on('error', (e) => finish({ error: e.message }));
    child.on('close', (code) => finish({ exit_code: code, stdout: clip(out.trim(), maxOut), stderr: clip(err.trim(), 3000) }));
  });
}

/* ======================= Spotify ======================= */
// Steuerung über die Windows-Mediensteuerung (SMTC) – funktioniert ohne Login
const SMTC_ACTIONS = ['status', 'play', 'pause', 'toggle', 'next', 'previous'];
function smtcScript(action) {
  return [
    'Add-Type -AssemblyName System.Runtime.WindowsRuntime',
    "$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]",
    'function Await($op, [Type]$t) { $task = $asTask.MakeGenericMethod($t).Invoke($null, @($op)); $task.Wait(5000) | Out-Null; $task.Result }',
    '[void][Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]',
    '$mgr = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])',
    "$s = $mgr.GetSessions() | Where-Object { $_.SourceAppUserModelId -match 'spotify' } | Select-Object -First 1",
    "if (-not $s) { '{\"running\":false}'; exit }",
    `$a = '${action}'`,
    "switch ($a) { 'play' { Await ($s.TryPlayAsync()) ([bool]) | Out-Null } 'pause' { Await ($s.TryPauseAsync()) ([bool]) | Out-Null } 'toggle' { Await ($s.TryTogglePlayPauseAsync()) ([bool]) | Out-Null } 'next' { Await ($s.TrySkipNextAsync()) ([bool]) | Out-Null } 'previous' { Await ($s.TrySkipPreviousAsync()) ([bool]) | Out-Null } }",
    "if ($a -ne 'status') { Start-Sleep -Milliseconds 800 }",
    '$p = Await ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])',
    '@{ running = $true; status = "$($s.GetPlaybackInfo().PlaybackStatus)"; artist = $p.Artist; title = $p.Title; album = $p.AlbumTitle } | ConvertTo-Json -Compress'
  ].join('\n');
}
async function smtc(action) {
  if (!SMTC_ACTIONS.includes(action)) return { error: 'Unbekannte Aktion: ' + action };
  const r = await runPowerShell(smtcScript(action), null, 20);
  try { return JSON.parse(String(r.stdout || '').trim().split('\n').pop()); }
  catch { return { error: 'Mediensteuerung nicht erreichbar.', details: (r.stderr || r.error || '').slice(0, 300) }; }
}
async function volumeKeys(kind, times) {
  const code = kind === 'up' ? 175 : kind === 'down' ? 174 : 173;
  const n = kind === 'mute' ? 1 : Math.min(Math.max(Number(times) || 5, 1), 50);
  await runPowerShell(`$w = New-Object -ComObject WScript.Shell; 1..${n} | ForEach-Object { $w.SendKeys([char]${code}) }`, null, 15);
  return { ok: true, volume: kind, steps: n };
}

function spotifyExe() {
  const c = [path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WindowsApps', 'Spotify.exe'), path.join(process.env.APPDATA || '', 'Spotify', 'Spotify.exe')];
  for (const f of c) { try { fs.lstatSync(f); return f; } catch { /* weiter */ } }
  return '';
}
function launchSpotify(uri) {
  const exe = spotifyExe();
  if (!exe) { shell.openExternal(uri).catch(() => {}); return false; }
  try { const ch = spawn(exe, ['--uri=' + uri], { detached: true, stdio: 'ignore' }); ch.on('error', () => shell.openExternal(uri).catch(() => {})); ch.unref(); return true; }
  catch { shell.openExternal(uri).catch(() => {}); return false; }
}
// Direkte Links/URIs erkennen
function parseSpotifyRef(q) {
  const s = String(q || '').trim();
  let m = s.match(/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(track|album|playlist|artist|episode|show)\/([A-Za-z0-9]{22})/i);
  if (m) return `spotify:${m[1].toLowerCase()}:${m[2]}`;
  m = s.match(/^spotify:(track|album|playlist|artist|episode|show):([A-Za-z0-9]{22})$/i);
  return m ? `spotify:${m[1].toLowerCase()}:${m[2]}` : '';
}
let spToken = { id: '', token: '', exp: 0 };
async function spotifyToken(id, secret) {
  if (spToken.id === id && spToken.token && Date.now() < spToken.exp) return spToken.token;
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(id + ':' + secret).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(15000)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error('Spotify-Zugang abgelehnt: ' + (j.error_description || j.error || 'HTTP ' + r.status));
  spToken = { id, token: j.access_token, exp: Date.now() + ((j.expires_in || 3600) - 60) * 1000 };
  return spToken.token;
}
const spotifyCreds = () => ({ id: decSecret(settings.spotifyId), secret: decSecret(settings.spotifySecret) });
async function spotifySearch(query, type) {
  const { id, secret } = spotifyCreds();
  if (!id || !secret) return null;
  const t = ['track', 'album', 'artist', 'playlist'].includes(type) ? type : 'track';
  const token = await spotifyToken(id, secret);
  const r = await fetch(`https://api.spotify.com/v1/search?type=${t}&limit=5&market=DE&q=${encodeURIComponent(query)}`, { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Spotify-Suche fehlgeschlagen: ' + (j?.error?.message || 'HTTP ' + r.status));
  const item = (j[t + 's']?.items || []).find(Boolean);
  if (!item) return { notFound: true };
  const who = item.artists ? item.artists.map((a) => a.name).join(', ') : item.owner?.display_name || '';
  return { uri: item.uri, name: item.name, by: who, type: t };
}
async function spotifyPlay({ query, type }) {
  const q = String(query || '').trim();
  if (!q) return smtc('play');
  let uri = parseSpotifyRef(q), found = null;
  if (!uri) {
    try { found = await spotifySearch(q, type); }
    catch (e) { return { error: e.message, hint: 'Spotify-Zugang in den GPTProp-Einstellungen prüfen.' }; }
    if (found && found.notFound) return { error: `Auf Spotify nichts gefunden für „${q}“.` };
    if (found) uri = found.uri;
  }
  if (!uri) {
    launchSpotify('spotify:search:' + encodeURIComponent(q));
    return { played: false, opened_search: q, hint: 'Ohne Spotify-Zugang kann ich nur die Suche öffnen – der Nutzer muss auf Play klicken. Für automatisches Abspielen in den GPTProp-Einstellungen Spotify Client ID und Secret eintragen.' };
  }
  launchSpotify(uri);
  let st = null;
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 1200));
    st = await smtc('status');
    if (st && st.status === 'Playing' && (!found || !found.name || String(st.title || '').toLowerCase().includes(found.name.toLowerCase().slice(0, 12)))) break;
  }
  return { played: !!(st && st.status === 'Playing'), requested: found ? `${found.by} – ${found.name}` : uri, now_playing: st && st.title ? `${st.artist} – ${st.title}` : null, status: st && st.status };
}

/* ======================= App-Steuerung (UI Automation) ======================= */
// uia.ps1 liegt im App-Paket (asar); PowerShell braucht eine echte Datei mit BOM
// Skripte aus dem App-Paket als echte Dateien (mit BOM) in den Benutzerordner kopieren
function ensureScript(name) {
  try {
    const src = fs.readFileSync(path.join(__dirname, name), 'utf8').replace(/^\uFEFF/, '');
    const dst = path.join(app.getPath('userData'), name);
    let cur = '';
    try { cur = fs.readFileSync(dst, 'utf8').replace(/^\uFEFF/, ''); } catch { /* neu */ }
    if (cur !== src) fs.writeFileSync(dst, '\uFEFF' + src, 'utf8');
    return dst;
  } catch (e) { log(name + ' konnte nicht bereitgestellt werden:', e.message); return ''; }
}
let uiaPath = '';
function ensureUia() { uiaPath = ensureScript('uia.ps1'); return uiaPath; }

/* ======================= Sprachsteuerung "Hey Prop" ======================= */
// wake.ps1 lauscht offline (Windows-Spracherkennung) auf das Aktivierungswort.
// Die Aufnahme des Befehls macht das Fenster (Mikrofon-Puffer), Gemini wandelt sie in Text um.
const SENS = { low: 0.45, normal: 0.33, high: 0.27 };
let wakeProc = null, wakeWant = false, wakeTimer = null, lastWake = 0;
let voiceState = { state: 'off', error: '' };
function setVoiceState(state, error = '') {
  voiceState = { state, error };
  try { if (win && !win.isDestroyed()) win.webContents.send('voice-state', voiceState); } catch { /* egal */ }
  try { if (tray) tray.setToolTip(state === 'listening' ? 'GPTProp – hört auf „Hey Prop“' : 'GPTProp'); } catch { /* egal */ }
}
function wakeStart() {
  wakeWant = true;
  clearTimeout(wakeTimer);
  if (wakeProc) return;
  const file = ensureScript('wake.ps1');
  if (!file) { setVoiceState('error', 'Sprachdienst-Datei fehlt.'); return; }
  setVoiceState('starting');
  let errMsg = '';
  try {
    wakeProc = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, '-MinConf', String(SENS[settings.voiceSensitivity] || SENS.normal)], { windowsHide: true });
  } catch (e) { wakeProc = null; setVoiceState('error', e.message); return; }
  const proc = wakeProc;
  let buf = '';
  proc.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (line === 'READY') setVoiceState('listening');
      else if (/^WAKE/.test(line)) onWake(line);
      else if (line.startsWith('ERROR')) { errMsg = line.slice(6); log('Sprachdienst:', line); }
    }
  });
  proc.stderr.on('data', (d) => { const s = d.toString('utf8').trim(); if (s) log('Sprachdienst stderr:', s.slice(0, 300)); });
  proc.on('error', (e) => { errMsg = e.message; });
  proc.on('close', () => {
    if (wakeProc === proc) wakeProc = null;
    if (!wakeWant) { setVoiceState('off'); return; }
    setVoiceState('error', errMsg || 'Sprachdienst wurde beendet – starte neu…');
    wakeTimer = setTimeout(() => { if (wakeWant) wakeStart(); }, errMsg ? 30000 : 3000);
  });
}
function wakeStop() {
  wakeWant = false;
  clearTimeout(wakeTimer);
  if (wakeProc) { try { wakeProc.kill(); } catch { /* egal */ } wakeProc = null; }
  setVoiceState('off');
}
function onWake(line) {
  if (Date.now() - lastWake < 2500) return;
  lastWake = Date.now();
  log('Aktivierungswort erkannt', line.split(' ')[1] || '');
  if (!win || win.isDestroyed()) return;
  if (!win.isVisible() || win.isMinimized()) { if (win.isMinimized()) win.restore(); win.showInactive(); }
  win.webContents.send('voice-wake');
}
function applyVoice() { if (settings.voice) wakeStart(); else wakeStop(); }

async function transcribe(b64) {
  if (typeof b64 !== 'string' || !b64 || b64.length > 12e6) return { ok: false, error: 'Ungültige Aufnahme.' };
  const r = await generate({
    contents: [{ role: 'user', parts: [
      { inlineData: { mimeType: 'audio/wav', data: b64 } },
      { text: 'Transkribiere diese deutsche Sprachaufnahme wörtlich. Lass ein Aktivierungswort wie "Hey Prop" am Anfang weg. Gib NUR den gesprochenen Befehl als Text zurück, ohne Anführungszeichen und ohne Erklärung. Wenn nichts Verständliches gesagt wurde, antworte genau: NICHTS' }
    ] }],
    generationConfig: { temperature: 0, maxOutputTokens: 400 }
  });
  if (!r.ok) return r;
  let t = (r.data?.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join('').trim();
  t = t.replace(/^["„“']+|["“”']+$/g, '').trim();
  if (/^NICHTS\.?$/i.test(t)) t = '';
  return { ok: true, text: t };
}
const UIA_ACTIONS = ['windows', 'launch', 'snapshot', 'click', 'type', 'keys', 'click_at', 'discord_message'];
// Dauerhaft laufender Steuerungsdienst (spart pro Aktion 1–2 Sekunden PowerShell-Start)
let uiaProc = null, uiaSeq = 0, uiaChain = Promise.resolve();
const uiaPending = new Map();
function uiaStop() { if (uiaProc) { try { uiaProc.kill(); } catch { /* egal */ } uiaProc = null; } }
function uiaStart() {
  if (uiaProc) return uiaProc;
  const file = uiaPath || ensureUia();
  if (!file) return null;
  const proc = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', file, '-Server'], { windowsHide: true });
  uiaProc = proc;
  let buf = '';
  proc.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith('GP:')) continue;
      try { const j = JSON.parse(line.slice(3)); const done = uiaPending.get(j.id); if (done) { delete j.id; done(j); } } catch { /* unvollständig */ }
    }
  });
  proc.stderr.on('data', (d) => log('Steuerungsdienst:', d.toString('utf8').trim().slice(0, 300)));
  proc.stdin.on('error', () => { /* Prozess weg */ });
  const gone = () => { if (uiaProc === proc) uiaProc = null; for (const done of [...uiaPending.values()]) done({ error: 'Steuerungsdienst wurde beendet.' }); };
  proc.on('error', gone); proc.on('close', gone);
  return proc;
}
function uiaRequest(action, args, wait) {
  return new Promise((resolve) => {
    const proc = uiaStart();
    if (!proc) { resolve({ error: 'App-Steuerung nicht verfügbar.' }); return; }
    const id = String(++uiaSeq);
    const finish = (res) => { clearTimeout(timer); uiaPending.delete(id); resolve(res); };
    const timer = setTimeout(() => { uiaStop(); finish({ error: 'Zeitüberschreitung bei der App-Steuerung.' }); }, (wait + 30) * 1000);
    uiaPending.set(id, finish);
    const b64 = Buffer.from(JSON.stringify({ ...args, wait_seconds: wait }), 'utf8').toString('base64');
    proc.stdin.write(`${id}|${action}|${b64}\n`);
  });
}
async function uia(action, args = {}) {
  if (!UIA_ACTIONS.includes(action)) return { error: 'Unbekannte Aktion.' };
  const wait = Math.min(Math.max(Number(args.wait_seconds ?? 6) || 0, 0), 60);
  // Ob Maus/Tastatur benutzt werden dürfen, bestimmt nur die Einstellung – nie die KI
  const safe = { ...args, allow_takeover: settings.takeover === true, allow_keys: settings.focusTyping !== false };
  const run = uiaChain.then(() => uiaRequest(action, safe, wait));
  uiaChain = run.catch(() => {});
  return run;
}

// Manche Modelle schreiben Zeilenumbrüche als zwei Zeichen "\n" – dann umwandeln
function messageText(t) { const s = String(t ?? ''); return !s.includes('\n') && /\\n\\n/.test(s) ? s.replace(/(?:\\r)?\\n/g, '\n') : s; }
// Zugangsdaten werden nie verschickt
const SECRET_FILE = /(^|[\\/])(\.env[^\\/]*|id_rsa[^\\/]*|[^\\/]*\.(pem|key|pfx|p12|kdbx))$|[\\/][^\\/]*Lizenz-PRIVAT([\\/]|$)/i;
const MAX_ATTACH = 10 * 1024 * 1024; // Discord ohne Nitro
function attachmentProblem(f) {
  if (!fs.existsSync(f)) return 'Nicht gefunden: ' + f;
  const own = path.relative(app.getPath('userData'), f);
  if (SECRET_FILE.test(f) || (!own.startsWith('..') && !path.isAbsolute(own))) return 'Diese Datei enthält möglicherweise Zugangsdaten und wird nicht verschickt.';
  if (fs.statSync(f).isDirectory()) return folderProblem(f);
  return fs.statSync(f).size > MAX_ATTACH ? 'Die Datei ist größer als 10 MB.' : '';
}
// Datei direkt, Ordner als ZIP (ohne node_modules, .git und Zugangsdaten)
async function prepareAttachment(p) {
  const f = expandPath(p);
  const problem = attachmentProblem(f);
  if (problem) return { error: problem };
  if (!fs.statSync(f).isDirectory()) return { file: f };
  const name = path.basename(f).replace(/[^\w.-]+/g, '_') || 'Ordner';
  const base = path.join(os.tmpdir(), 'gptprop-senden'), stage = path.join(base, 'inhalt', name), zip = path.join(base, name + '.zip');
  await fs.promises.rm(base, { recursive: true, force: true });
  let total = 0;
  await fs.promises.cp(f, stage, { recursive: true, filter: (src) => {
    if (/[\\/](node_modules|\.git)$/i.test(src) || SECRET_FILE.test(src)) return false;
    try { const st = fs.statSync(src); if (st.isFile()) total += st.size; } catch { return false; }
    return total <= 100 * 1024 * 1024;
  } });
  if (total > 100 * 1024 * 1024) return { error: 'Der Ordner ist zu groß zum Verschicken.' };
  const q = (s) => "'" + s.replace(/'/g, "''") + "'";
  const r = await runPowerShell(`Compress-Archive -LiteralPath ${q(stage)} -DestinationPath ${q(zip)} -Force`, base, 90);
  if (r.exit_code !== 0 || !fs.existsSync(zip)) return { error: 'ZIP konnte nicht erstellt werden: ' + (r.stderr || r.error || '') };
  if (fs.statSync(zip).size > MAX_ATTACH) return { error: 'Die ZIP-Datei ist größer als 10 MB.' };
  return { file: zip };
}
const TOOLS = {
  async app_launch({ name }) { return uia('launch', { name }); },
  async discord_message(a) {
    let file = '';
    if (a.file) { const p = await prepareAttachment(a.file); if (p.error) return p; file = p.file; }
    return uia('discord_message', { to: a.to, text: messageText(a.text), file, wait_seconds: 10 });
  },
  async ui_windows() { return uia('windows', {}); },
  async ui_snapshot(a) { return uia('snapshot', { window: a.window, filter: a.filter, wait_seconds: a.wait_seconds ?? 8 }); },
  async ui_click(a) { return uia('click', { window: a.window, name: a.name, type: a.type, index: a.index, mouse: a.mouse, right: a.right, double: a.double, wait_seconds: a.wait_seconds ?? 8 }); },
  async ui_type(a) { return uia('type', { window: a.window, field: a.field, text: a.text, press_enter: a.press_enter, append: a.append, wait_seconds: a.wait_seconds ?? 8 }); },
  async ui_keys(a) { return uia('keys', { window: a.window, keys: a.keys, wait_seconds: a.wait_seconds ?? 5 }); },
  async ui_click_at(a) { return uia('click_at', { window: a.window, x: a.x, y: a.y, right: a.right, double: a.double, wait_seconds: 3 }); },
  async spotify_play(a) { return spotifyPlay(a); },
  async spotify_control({ action, steps }) {
    const act = String(action || 'status').toLowerCase();
    if (act === 'volume_up') return volumeKeys('up', steps);
    if (act === 'volume_down') return volumeKeys('down', steps);
    if (act === 'mute') return volumeKeys('mute');
    const r = await smtc(act);
    if (r && r.running === false && act !== 'status') {
      if (act === 'play') { launchSpotify('spotify:'); return { ok: true, hint: 'Spotify wurde gestartet.' }; }
      return { error: 'Spotify läuft gerade nicht.' };
    }
    return r;
  },
  async run_command({ command, cwd, timeout_seconds }) {
    if (!command) return { error: 'Kein Befehl angegeben.' };
    return runPowerShell(command, cwd, timeout_seconds);
  },
  ...codeTools,
  async read_file({ path: p, max_chars, start_line, end_line }) {
    const f = expandPath(p);
    const st = await fs.promises.stat(f);
    if (st.isDirectory()) return { error: 'Das ist ein Ordner. Nutze list_directory.' };
    if (st.size > 20 * 1024 * 1024) return { error: `Datei zu groß (${st.size} Bytes).` };
    const buf = await fs.promises.readFile(f);
    if (buf.subarray(0, 8000).includes(0)) return { path: f, size: st.size, error: 'Binärdatei – Inhalt kann nicht als Text gelesen werden.' };
    let text = buf.toString('utf8');
    const lines = text.split('\n').length;
    if (start_line || end_line) text = text.split('\n').slice(Math.max(0, (Number(start_line) || 1) - 1), Number(end_line) || undefined).join('\n');
    return { path: f, size: st.size, lines, content: clip(text, Math.min(Number(max_chars) || 30000, 100000)) };
  },
  async write_file({ path: p, content, append }) {
    const f = expandPath(p);
    let text = String(content ?? '');
    if (append) { try { text = (await fs.promises.readFile(f, 'utf8')) + text; } catch (e) { if (e.code !== 'ENOENT') throw e; } }
    const undo = await writeKeep(f, text);
    return { ok: true, path: f, undo };
  },
  async list_directory({ path: p }) {
    const d = expandPath(p);
    const entries = await fs.promises.readdir(d, { withFileTypes: true });
    const items = [];
    for (const e of entries.slice(0, 400)) {
      const full = path.join(d, e.name);
      let size, modified;
      try { const st = await fs.promises.stat(full); size = e.isDirectory() ? undefined : st.size; modified = st.mtime.toISOString().slice(0, 16); } catch { /* egal */ }
      items.push({ name: e.name, type: e.isDirectory() ? 'ordner' : 'datei', size, modified });
    }
    return { path: d, count: entries.length, items, truncated: entries.length > 400 };
  },
  async open_item({ target }) {
    const t = String(target || '').trim();
    if (!t) return { error: 'Kein Ziel angegeben.' };
    if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^[a-z]:[\\/]/i.test(t)) {
      if (/^(javascript|data|vbscript):/i.test(t)) return { error: 'Dieses Protokoll ist nicht erlaubt.' };
      await shell.openExternal(t);
      return { ok: true, opened: t };
    }
    const f = expandPath(t);
    if (!fs.existsSync(f)) return { error: `Nicht gefunden: ${f}. Für Programme nutze run_command mit Start-Process.` };
    const e = await shell.openPath(f);
    return e ? { error: e } : { ok: true, opened: f };
  },
  async delete_item({ path: p }) {
    const f = expandPath(p);
    if (!fs.existsSync(f)) return { error: 'Nicht gefunden: ' + f };
    await shell.trashItem(f);
    return { ok: true, moved_to_recycle_bin: f };
  },
  async system_info() {
    return {
      os: `${os.type()} ${os.release()} (${os.arch()})`, host: os.hostname(), user: os.userInfo().username,
      home: os.homedir(), desktop: app.getPath('desktop'), documents: app.getPath('documents'), downloads: app.getPath('downloads'),
      cpu: `${os.cpus()[0]?.model || '?'} (${os.cpus().length} Threads)`,
      ram_gb: { total: +(os.totalmem() / 1073741824).toFixed(1), free: +(os.freemem() / 1073741824).toFixed(1) },
      uptime_h: +(os.uptime() / 3600).toFixed(1), local_time: new Date().toString()
    };
  },
  async clipboard_read() { return { text: clip(clipboard.readText(), 20000) }; },
  async clipboard_write({ text }) { clipboard.writeText(String(text ?? '')); return { ok: true }; }
};

/* ======================= Schutz: riskante Aktionen, Nachrichten, Spam ======================= */
const CHAT_APPS = /discord|whatsapp|telegram|signal|teams|messenger|instagram|snapchat|outlook|gmail|e-?mail|skype|slack/i;
const SEND_NAME = /^\s*(senden|send|absenden|nachricht senden|send message)\b/i;
const RISKY_CMD = [
  /(^|[;|&{(\n]\s*)(remove-item|rm|ri|del|erase|rmdir|rd|clear-content)\b/i,
  /\b(clear-recyclebin|format-volume|clear-disk|remove-partition|diskpart|vssadmin|bcdedit|remove-itemproperty|uninstall-package|remove-appxpackage|remove-localuser|set-executionpolicy)\b/i,
  /\bformat(\.com)?\s+[a-z]:/i, /\breg(\.exe)?\s+(delete|add)\b/i, /\bwinget\s+(uninstall|remove)\b/i, /\bmsiexec(\.exe)?\s+\/(x|uninstall)\b/i,
  /\bnet(\.exe)?\s+user\b/i, /\bschtasks(\.exe)?\s+\/delete\b/i, /(::delete|\.delete)\s*\(/i, /\b(set-itemproperty|new-itemproperty)\b[^\n]*hklm/i, /-encodedcommand\b/i
];
// Tastatur-Eingaben per Skript umgehen die Spam-Sperre – dafür gibt es ui_type
const SCRIPT_KEYS = /sendkeys|sendwait|keybd_event|sendinput/i;
const SEND_LIMIT = 3, SEND_LIMIT_PLUS = 20, SEND_WINDOW = 60e3, SAME_LIMIT = 2, SAME_WINDOW = 10 * 60e3;
let sentLog = [];
// Ist das ein Absenden in einer Chat-/Mail-App? Liefert { target, text, count }
function sendInfo(name, a) {
  const win = String(a.window || '');
  if (name === 'discord_message') return { target: `Discord: ${String(a.to || '?')}`, text: [a.file ? `[Anhang: ${a.file}]` : '', messageText(a.text)].filter(Boolean).join('\n'), count: 1 };
  if (name === 'ui_type') {
    if (a.press_enter && (!win || CHAT_APPS.test(win))) return { target: win || 'dem aktiven Fenster', text: String(a.text || ''), count: 1 };
    return null;
  }
  if (name === 'ui_keys') {
    if (win && !CHAT_APPS.test(win)) return null;
    let count = 0;
    for (const m of String(a.keys || '').matchAll(/\{ENTER(?: (\d+))?\}|~/gi)) count += m[1] ? +m[1] : 1;
    return count ? { target: win || 'dem aktiven Fenster', text: '', count } : null;
  }
  if (name === 'ui_click' && CHAT_APPS.test(win) && SEND_NAME.test(String(a.name || ''))) return { target: win, text: '', count: 1 };
  return null;
}
function spamBlock(name, a) {
  if (name === 'run_command' && SCRIPT_KEYS.test(String(a.command || ''))) return 'Blockiert: Tastatureingaben per Skript sind nicht erlaubt. Nutze ui_type bzw. ui_keys.';
  const s = sendInfo(name, a);
  if (!s) return '';
  const now = Date.now();
  sentLog = sentLog.filter((x) => now - x.at < SAME_WINDOW);
  const limit = planInfo().plus ? SEND_LIMIT_PLUS : SEND_LIMIT;
  if (s.count > 1 || sentLog.filter((x) => now - x.at < SEND_WINDOW).length >= limit) return `Spam-Schutz: höchstens ${limit} Nachrichten pro Minute, nie mehrere auf einmal. Nicht erneut versuchen.`;
  const norm = s.text.replace(/\s+/g, ' ').trim().toLowerCase();
  if (norm && sentLog.filter((x) => x.text === norm).length >= SAME_LIMIT) return 'Spam-Schutz: Dieselbe Nachricht wurde schon zweimal gesendet. Nicht erneut versuchen.';
  return '';
}
function noteSend(name, a) {
  const s = sendInfo(name, a);
  if (!s) return null;
  const entry = { at: Date.now(), text: s.text.replace(/\s+/g, ' ').trim().toLowerCase() };
  sentLog.push(entry);
  return entry;
}
// Fehlversuche (nichts abgeschickt) zählen nicht. Bei unklarem Ausgang bleibt der Eintrag stehen.
const nothingSent = (res) => !!(res && res.error && res.sent === undefined && !/Zeitüberschreitung|beendet/.test(res.error));
const forgetSend = (entry) => { if (entry) sentLog = sentLog.filter((x) => x !== entry); };
// Muss vorher nachgefragt werden?
function confirmFor(name, a) {
  const s = sendInfo(name, a);
  // Anhänge werden immer vorher gezeigt, auch wenn die Nachrichten-Vorschau aus ist
  if (s && name === 'discord_message' && a.file) {
    const f = expandPath(a.file);
    return { title: `Datei an ${s.target} senden?`, body: [fs.existsSync(f) && fs.statSync(f).isDirectory() ? `Ordner (als ZIP): ${f}` : `Datei: ${f}`, messageText(a.text)].filter(Boolean).join('\n\n'), yes: 'Senden' };
  }
  if (s && settings.confirmMessages !== false) return { title: `Nachricht an ${s.target} absenden?`, body: s.text || '(der Text, der gerade im Eingabefeld steht)', yes: 'Senden' };
  if (settings.confirmRisky === false) return null;
  if (name === 'delete_item') return { title: 'Wirklich in den Papierkorb verschieben?', body: String(a.path || ''), yes: 'Verschieben' };
  if (name === 'run_command' && RISKY_CMD.some((re) => re.test(String(a.command || '')))) return { title: 'Dieser Befehl kann etwas löschen oder am System ändern', body: String(a.command || ''), yes: 'Ausführen' };
  if (name === 'write_file' && !a.append) { try { const f = expandPath(a.path); if (fs.existsSync(f) && !inWorkspace(f)) return { title: 'Vorhandene Datei überschreiben?', body: f, yes: 'Überschreiben' }; } catch { /* egal */ } }
  // Im selbst gewählten Projektordner ohne Rückfrage (mit „Rückgängig“), außerhalb nachfragen
  if (name === 'code_edit') { try { const f = expandPath(a.path); if (!inWorkspace(f)) return { title: 'Datei außerhalb des Projektordners ändern?', body: f, yes: 'Ändern' }; } catch { /* egal */ } }
  return null;
}
ipcMain.handle('tool:check', (e, name, a) => {
  a = a && typeof a === 'object' ? a : {};
  const block = spamBlock(name, a) || (name === 'discord_message' && a.file ? attachmentProblem(expandPath(a.file)) : '');
  return block ? { block } : { confirm: confirmFor(name, a) };
});

/* ======================= IPC ======================= */
function publicSettings() {
  const key = getKey();
  return {
    hasKey: !!key, keyMasked: mask(key), model: settings.model || 'auto', confirmActions: settings.confirmActions !== false,
    workspace: workspace(), autostart: app.getLoginItemSettings().openAtLogin, version: app.getVersion(), logFile: LOG_FILE(),
    hasSpotify: !!(spotifyCreds().id && spotifyCreds().secret), spotifyIdMasked: mask(spotifyCreds().id),
    confirmRisky: settings.confirmRisky !== false, confirmMessages: settings.confirmMessages !== false, takeover: settings.takeover === true, focusTyping: settings.focusTyping !== false, autoUpdate: settings.autoUpdate !== false, update: updState,
    hotkeyOpen: hk('hotkeyOpen'), hotkeyVoice: hk('hotkeyVoice'), hotkeyStatus: { ...hotkeyStatus }, hotkeyDefaults: HOTKEY_DEFAULTS,
    voice: !!settings.voice, voiceSpeak: settings.voiceSpeak !== false, ttsVoice: settings.ttsVoice || '', ttsRate: settings.ttsRate || 1.25, voiceSensitivity: settings.voiceSensitivity || 'normal', voiceState, lastModel: lastModel.replace(/^models\//, ''),
    env: { user: os.userInfo().username, home: os.homedir(), desktop: app.getPath('desktop'), downloads: app.getPath('downloads'), documents: app.getPath('documents'), os: `${os.type()} ${os.release()}` }
  };
}

ipcMain.handle('settings:get', () => publicSettings());
ipcMain.handle('settings:set', (e, s = {}) => {
  if (typeof s.apiKey === 'string') { delete settings.deadModels; setKey(s.apiKey); modelCache = { key: '', at: 0, list: [] }; cooldown.clear(); }
  if (typeof s.spotifyId === 'string') { settings.spotifyId = encSecret(s.spotifyId); spToken = { id: '', token: '', exp: 0 }; }
  if (typeof s.spotifySecret === 'string') { settings.spotifySecret = encSecret(s.spotifySecret); spToken = { id: '', token: '', exp: 0 }; }
  if (typeof s.model === 'string') settings.model = s.model || 'auto';
  if (typeof s.confirmActions === 'boolean') settings.confirmActions = s.confirmActions;
  if (typeof s.autostart === 'boolean') { try { app.setLoginItemSettings({ openAtLogin: s.autostart }); } catch { /* egal */ } }
  if (typeof s.voiceSpeak === 'boolean') settings.voiceSpeak = s.voiceSpeak;
  if (typeof s.ttsVoice === 'string') settings.ttsVoice = s.ttsVoice.slice(0, 200);
  if (typeof s.ttsRate === 'number' && isFinite(s.ttsRate)) settings.ttsRate = Math.min(Math.max(s.ttsRate, 0.7), 2);
  if (typeof s.voiceSensitivity === 'string' && SENS[s.voiceSensitivity]) {
    const changed = settings.voiceSensitivity !== s.voiceSensitivity;
    settings.voiceSensitivity = s.voiceSensitivity;
    if (changed && settings.voice) { wakeStop(); setTimeout(applyVoice, 300); }
  }
  if (typeof s.voice === 'boolean') { settings.voice = s.voice; applyVoice(); }
  if (typeof s.takeover === 'boolean') settings.takeover = s.takeover;
  if (typeof s.confirmRisky === 'boolean') settings.confirmRisky = s.confirmRisky;
  if (typeof s.confirmMessages === 'boolean') settings.confirmMessages = s.confirmMessages;
  if (typeof s.focusTyping === 'boolean') settings.focusTyping = s.focusTyping;
  if (typeof s.autoUpdate === 'boolean') { settings.autoUpdate = s.autoUpdate; scheduleUpdates(); }
  // Tastenkürzel: prüfen, registrieren; schlägt es fehl, altes Kürzel behalten
  const hotkeyError = {};
  for (const name of ['hotkeyOpen', 'hotkeyVoice']) {
    if (typeof s[name] !== 'string') continue;
    const a = s[name].trim();
    if (!validAccel(a)) { hotkeyError[name] = 'Ungültige Kombination – bitte mit Strg, Alt, Umschalt oder Win kombinieren.'; continue; }
    const old = hk(name);
    settings[name] = a;
    registerHotkeys();
    if (a && hotkeyStatus[name]) { hotkeyError[name] = hotkeyStatus[name]; settings[name] = old; registerHotkeys(); }
  }
  saveSettings();
  return { ...publicSettings(), hotkeyError };
});
ipcMain.handle('gemini:test', async (e, key) => {
  const k = String(key || '').trim() || getKey();
  if (!k) return { ok: false, error: 'Kein Key eingegeben.' };
  try { const list = await fetchModels(k, true); return { ok: true, count: list.length, best: list[0]?.name.replace(/^models\//, '') || '' }; }
  catch (err) { return { ok: false, error: err.message, status: err.status || 0 }; }
});
// Während in den Einstellungen ein neues Kürzel aufgenommen wird, globale Kürzel pausieren
ipcMain.handle('update:check', () => checkForUpdates(true));
ipcMain.handle('update:install', () => installUpdate());
ipcMain.handle('hotkeys:pause', () => { try { globalShortcut.unregisterAll(); } catch { /* egal */ } return true; });
ipcMain.handle('hotkeys:resume', () => { registerHotkeys(); return { ...hotkeyStatus }; });
ipcMain.handle('voice:transcribe', async (e, b64) => {
  try { return await transcribe(b64); } catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('spotify:test', async (e, id, secret) => {
  const c = spotifyCreds();
  id = String(id || '').trim() || c.id; secret = String(secret || '').trim() || c.secret;
  if (!id || !secret) return { ok: false, error: 'Client ID und Client Secret eingeben.' };
  try { spToken = { id: '', token: '', exp: 0 }; await spotifyToken(id, secret); return { ok: true }; }
  catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('gemini:models', async (e, force) => {
  const k = getKey();
  if (!k) return { ok: false, error: 'Kein Key.' };
  try { const list = await fetchModels(k, !!force); return { ok: true, models: list.map((m) => ({ name: m.name, label: m.label })) }; }
  catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('gemini:generate', async (e, body, opts) => {
  try { return await generate(body, { code: !!(opts && opts.code) }); }
  catch (err) { return { ok: false, code: 'ERROR', error: err.message }; }
});
ipcMain.handle('tool:run', async (e, name, args) => {
  const fn = Object.prototype.hasOwnProperty.call(TOOLS, name) ? TOOLS[name] : null;
  if (!fn) return { error: 'Unbekanntes Werkzeug: ' + name };
  const block = spamBlock(name, args || {});
  if (block) { log('Blockiert:', name); return { error: block }; }
  const entry = noteSend(name, args || {});
  try {
    const res = await fn(args || {});
    if (nothingSent(res)) forgetSend(entry);
    if (res && res.error) log('Werkzeug', name, 'Fehler:', String(res.error).slice(0, 200));
    return res;
  }
  catch (err) { return { error: err.message }; }
});

/* ======================= Fenster & Tray ======================= */
function show() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  win.webContents.executeJavaScript("document.getElementById('userInput')&&document.getElementById('userInput').focus()").catch(() => {});
}

function create() {
  win = new BrowserWindow({
    width: 860, height: 900, minWidth: 420, minHeight: 520,
    backgroundColor: '#212224', title: 'GPTProp', show: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#191a1c', symbolColor: '#d0d1d5', height: 52 },
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false }
  });
  win.loadFile('index.html');
  win.once('ready-to-show', () => win.show());
  const external = (url) => { if (!/^(javascript|data|file|vbscript):/i.test(url)) shell.openExternal(url).catch(() => {}); };
  win.webContents.setWindowOpenHandler(({ url }) => { external(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('file:')) { e.preventDefault(); external(url); } });
  win.on('close', (e) => { if (!quitting) { e.preventDefault(); win.hide(); } });
}

function openSettings() { show(); win.webContents.send('open-settings'); }

/* ======================= GPTProp Plus (Lizenz & Tageslimits) ======================= */
// Plus-Codes sind mit Ed25519 signiert. Nur der Besitzer des privaten Schlüssels kann gültige Codes erzeugen.
const LICENSE_PUBKEY = '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEADUIWVxY2Yna2NuUwgdSvo8ZNhQb2WCdZmgVJzThmLn8=\n-----END PUBLIC KEY-----\n';
const PLUS_CFG = (() => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'plus-config.json'), 'utf8')); } catch { return {}; } })();
const FREE_LIMITS = { req: Number(PLUS_CFG.freeRequestsPerDay) || 50, img: Number(PLUS_CFG.freeImagesPerDay) || 5 };
const fromB64u = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
function verifyLicense(raw) {
  const code = String(raw || '').replace(/\s+/g, '');
  const m = code.match(/^GPTP1-([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/);
  if (!m) return { ok: false, error: 'Das ist kein gültiger GPTProp-Plus-Code.' };
  let ok = false;
  try { ok = require('crypto').verify(null, Buffer.from(m[1]), LICENSE_PUBKEY, fromB64u(m[2])); } catch { ok = false; }
  if (!ok) return { ok: false, error: 'Der Code ist ungültig (Signatur stimmt nicht).' };
  let p;
  try { p = JSON.parse(fromB64u(m[1]).toString('utf8')); } catch { return { ok: false, error: 'Der Code ist beschädigt.' }; }
  if (p.v !== 1 || p.p !== 'plus') return { ok: false, error: 'Unbekannter Code-Typ.' };
  const exp = Number(p.exp) || 0;
  return { ok: true, id: String(p.id || ''), name: String(p.n || ''), exp, expired: !!exp && exp < Date.now(), code };
}
const today = () => { const d = new Date(); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
function usageToday() {
  if (!settings.usage || settings.usage.day !== today()) settings.usage = { day: today(), req: 0, img: 0 };
  return settings.usage;
}
/* ---------- Online-Keys (Polar): ein Key pro Käufer, an diesen PC gebunden ---------- */
// plus-config.json -> "online": { "organizationId": "…", "sandbox": false }. Leer = noch nicht eingerichtet.
const ONLINE = PLUS_CFG.online || {};
const ONLINE_GRACE = 7 * 24 * 3600e3; // so lange gilt Plus ohne Internet nach der letzten Prüfung
const isOnlineKey = (c) => /^[A-Za-z0-9_-]{16,100}$/.test(c) && !c.startsWith('GPTP1-');
async function polar(action, body) {
  const host = ONLINE.sandbox ? 'https://sandbox-api.polar.sh' : 'https://api.polar.sh';
  const r = await fetch(`${host}/v1/customer-portal/license-keys/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'Polar-Version': '2026-10' },
    body: JSON.stringify({ ...body, organization_id: ONLINE.organizationId }), signal: AbortSignal.timeout(15000)
  });
  const j = r.status === 204 ? {} : await r.json().catch(() => ({}));
  return { status: r.status, ok: r.ok, j };
}
const keyBad = (k) => !k || ['revoked', 'disabled'].includes(k.status) || (k.expires_at && Date.parse(k.expires_at) < Date.now());
function onlineValid(o) {
  return !!(o && o.ok && Date.now() - (o.checkedAt || 0) < ONLINE_GRACE && (!o.expires || o.expires > Date.now()));
}
async function activateOnline(key) {
  if (!ONLINE.organizationId) return { ok: false, error: 'Online-Keys sind noch nicht eingerichtet.' };
  const old = settings.online;
  if (old && decSecret(old.key) === key && onlineValid(old)) return { ok: true };
  const label = 'GPTProp-' + require('crypto').randomBytes(4).toString('hex'); // bewusst ohne PC- oder Benutzernamen
  let r;
  try { r = await polar('activate', { key, label }); }
  catch { return { ok: false, error: 'Keine Verbindung – bitte Internet prüfen und erneut versuchen.' }; }
  if (r.status === 403) return { ok: false, error: 'Dieser Key ist schon auf einem anderen Gerät aktiv oder nicht mehr gültig. Entferne ihn dort zuerst („Code entfernen“).' };
  if (r.status === 404 || r.status === 422) return { ok: false, error: 'Diesen Key gibt es nicht. Bitte genau kopieren.' };
  if (!r.ok || !r.j.id) return { ok: false, error: 'Aktivierung fehlgeschlagen (Fehler ' + r.status + '). Bitte später erneut versuchen.' };
  const k = r.j.license_key || {};
  if (keyBad(k)) return { ok: false, error: 'Dieser Key ist nicht mehr gültig.' };
  if (old && old.activationId) { try { await polar('deactivate', { key: decSecret(old.key), activation_id: old.activationId }); } catch { /* alter Platz bleibt belegt */ } }
  settings.online = { key: encSecret(key), activationId: r.j.id, ok: true, expires: k.expires_at ? Date.parse(k.expires_at) : 0, checkedAt: Date.now(), reason: '' };
  delete settings.license;
  saveSettings();
  log('Plus online aktiviert');
  return { ok: true };
}
async function revalidateOnline() {
  const o = settings.online;
  if (!o || !ONLINE.organizationId) return;
  try {
    const r = await polar('validate', { key: decSecret(o.key), activation_id: o.activationId });
    if (settings.online !== o) return;
    if (r.ok && !keyBad(r.j)) Object.assign(o, { ok: true, checkedAt: Date.now(), expires: r.j.expires_at ? Date.parse(r.j.expires_at) : 0, reason: '' });
    else if (r.ok || r.status === 404) Object.assign(o, { ok: false, reason: 'Dein Abo ist beendet oder der Key wurde auf diesem Gerät entfernt.' });
    else return; // Serverproblem: Schonfrist läuft weiter
    saveSettings();
    try { win.webContents.send('plan-changed'); } catch { /* egal */ }
  } catch { /* offline */ }
}
async function removeOnline() {
  const o = settings.online;
  if (!o) return '';
  try {
    const r = await polar('deactivate', { key: decSecret(o.key), activation_id: o.activationId });
    if (!r.ok && r.status !== 404) return 'Der Key konnte gerade nicht freigegeben werden. Bitte später erneut versuchen.';
  } catch { return 'Keine Verbindung – der Key bleibt aktiv, damit der Geräteplatz nicht verloren geht.'; }
  delete settings.online; saveSettings();
  return '';
}

/* ---------- Aktivierungs-Link: gptprop://aktivieren?key=… ---------- */
let pendingLink = '';
function keyFromArgs(argv) {
  const url = (argv || []).find((a) => typeof a === 'string' && a.toLowerCase().startsWith('gptprop://'));
  if (!url) return '';
  try {
    const u = new URL(url);
    if (u.hostname.toLowerCase() !== 'aktivieren') return '';
    const k = (u.searchParams.get('key') || '').trim();
    return /^[A-Za-z0-9_.-]{16,700}$/.test(k) ? k : '';
  } catch { return ''; }
}
// Der Link aktiviert nichts von selbst: der Key wird nur eingetragen, der Nutzer bestätigt per Klick
function offerKey(key) {
  if (!key || !win || win.isDestroyed()) return;
  show();
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', () => setTimeout(() => win.webContents.send('plan-link', key), 600));
  else win.webContents.send('plan-link', key);
}

function planInfo() {
  const lic = settings.license ? verifyLicense(settings.license) : null;
  const o = settings.online;
  const plus = !!(lic && lic.ok && !lic.expired) || onlineValid(o);
  const u = usageToday();
  return {
    plus, limits: FREE_LIMITS, usage: { req: u.req, img: u.img },
    license: o ? { online: true, name: '', exp: o.expires || 0, expired: !onlineValid(o), reason: o.reason || (onlineValid(o) ? '' : 'Plus konnte seit über 7 Tagen nicht online geprüft werden.') }
      : lic && lic.ok ? { id: lic.id, name: lic.name, exp: lic.exp, expired: lic.expired } : null,
    price: PLUS_CFG.priceLabel || '3,99 € / Monat', buyUrl: PLUS_CFG.buyUrl || ''
  };
}
ipcMain.handle('plan:get', () => planInfo());
// Vor jeder KI-Anfrage: prüfen & zählen (Plus = unbegrenzt)
ipcMain.handle('plan:consume', (e, want = {}) => {
  const req = Math.max(0, Math.min(10, Number(want.req) || 0));
  const img = Math.max(0, Math.min(10, Number(want.img) || 0));
  const info = planInfo();
  if (info.plus) return { ok: true, info };
  const u = usageToday();
  if (u.req + req > FREE_LIMITS.req) return { ok: false, reason: 'req', info };
  if (u.img + img > FREE_LIMITS.img) return { ok: false, reason: 'img', info };
  u.req += req; u.img += img; saveSettings();
  return { ok: true, info: planInfo() };
});
ipcMain.handle('plan:activate', async (e, code) => {
  const clean = String(code || '').replace(/\s+/g, '');
  if (isOnlineKey(clean)) { const x = await activateOnline(clean); return { ...x, info: planInfo() }; }
  const r = verifyLicense(clean);
  if (!r.ok) return { ok: false, error: r.error, info: planInfo() };
  if (r.expired) return { ok: false, error: `Dieser Code ist am ${new Date(r.exp).toLocaleDateString('de-DE')} abgelaufen.`, info: planInfo() };
  if (settings.online) await removeOnline();
  settings.license = r.code; saveSettings();
  log('Plus aktiviert, Code-ID', r.id);
  return { ok: true, info: planInfo() };
});
ipcMain.handle('plan:remove', async () => { const removeError = await removeOnline(); delete settings.license; saveSettings(); return { ...planInfo(), removeError }; });
ipcMain.handle('plan:buy', () => {
  if (!PLUS_CFG.buyUrl) return { ok: false };
  shell.openExternal(PLUS_CFG.buyUrl).catch(() => {});
  return { ok: true };
});

/* ======================= Chatverlauf (lokal gespeichert) ======================= */
// Jeder Chat = eine JSON-Datei in %APPDATA%\gptprop\chats, dazu ein Index für die Seitenleiste
const CHAT_DIR = () => path.join(app.getPath('userData'), 'chats');
const CHAT_INDEX = () => path.join(CHAT_DIR(), 'index.json');
const validChatId = (id) => typeof id === 'string' && /^[a-z0-9]{6,40}$/.test(id);
let chatIndex = null;
function writeAtomic(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, data, 'utf8');
  fs.renameSync(tmp, file);
}
function loadChatIndex() {
  if (chatIndex) return chatIndex;
  try { fs.mkdirSync(CHAT_DIR(), { recursive: true }); } catch { /* egal */ }
  try { chatIndex = JSON.parse(fs.readFileSync(CHAT_INDEX(), 'utf8')); if (!Array.isArray(chatIndex)) throw new Error('kaputt'); }
  catch {
    // Index fehlt/kaputt: aus den Chat-Dateien neu aufbauen
    chatIndex = [];
    try {
      for (const f of fs.readdirSync(CHAT_DIR())) {
        if (!/^[a-z0-9]{6,40}\.json$/.test(f)) continue;
        try { const c = JSON.parse(fs.readFileSync(path.join(CHAT_DIR(), f), 'utf8')); chatIndex.push({ id: c.id, title: c.title || 'Chat', updated: c.updated || 0, created: c.created || 0 }); } catch { /* überspringen */ }
      }
    } catch { /* egal */ }
    saveChatIndex();
  }
  return chatIndex;
}
function saveChatIndex() {
  try { writeAtomic(CHAT_INDEX(), JSON.stringify(chatIndex || [])); } catch (e) { log('Chat-Index nicht gespeichert:', e.message); }
}
ipcMain.handle('chats:list', () => [...loadChatIndex()].sort((a, b) => b.updated - a.updated));
ipcMain.handle('chats:load', (e, id) => {
  if (!validChatId(id)) return null;
  try { return JSON.parse(fs.readFileSync(path.join(CHAT_DIR(), id + '.json'), 'utf8')); } catch { return null; }
});
ipcMain.handle('chats:save', (e, chat) => {
  if (!chat || !validChatId(chat.id) || !Array.isArray(chat.items)) return { ok: false, error: 'Ungültiger Chat.' };
  const title = String(chat.title || 'Neuer Chat').slice(0, 120);
  const data = JSON.stringify({ ...chat, title });
  if (data.length > 60 * 1024 * 1024) return { ok: false, error: 'Chat zu groß.' };
  try {
    fs.mkdirSync(CHAT_DIR(), { recursive: true });
    writeAtomic(path.join(CHAT_DIR(), chat.id + '.json'), data);
    const idx = loadChatIndex();
    const entry = { id: chat.id, title, updated: Number(chat.updated) || Date.now(), created: Number(chat.created) || Date.now() };
    const i = idx.findIndex((x) => x.id === chat.id);
    if (i >= 0) idx[i] = entry; else idx.push(entry);
    saveChatIndex();
    return { ok: true };
  } catch (err) { return { ok: false, error: err.message }; }
});
ipcMain.handle('chats:rename', (e, id, title) => {
  if (!validChatId(id)) return false;
  title = String(title || '').trim().slice(0, 120) || 'Chat';
  const f = path.join(CHAT_DIR(), id + '.json');
  try { const c = JSON.parse(fs.readFileSync(f, 'utf8')); c.title = title; writeAtomic(f, JSON.stringify(c)); } catch { return false; }
  const idx = loadChatIndex(); const it = idx.find((x) => x.id === id); if (it) it.title = title; saveChatIndex();
  return true;
});
ipcMain.handle('chats:delete', (e, id) => {
  if (id === '*') {
    try { for (const f of fs.readdirSync(CHAT_DIR())) if (/\.json$/.test(f)) fs.unlinkSync(path.join(CHAT_DIR(), f)); } catch { /* egal */ }
    chatIndex = []; saveChatIndex(); return true;
  }
  if (!validChatId(id)) return false;
  try { fs.unlinkSync(path.join(CHAT_DIR(), id + '.json')); } catch { /* schon weg */ }
  chatIndex = loadChatIndex().filter((x) => x.id !== id); saveChatIndex();
  return true;
});

/* ======================= Automatische Updates (GitHub-Releases) ======================= */
const REPO = { owner: 'kohlerphillevi-alt', repo: 'GPTProp' };
const RELEASES_URL = `https://github.com/${REPO.owner}/${REPO.repo}/releases/latest`;
let autoUpdater = null;
try { ({ autoUpdater } = require('electron-updater')); } catch (e) { log('electron-updater nicht verfügbar:', e.message); }
const isPortable = !!process.env.PORTABLE_EXECUTABLE_FILE;
let updState = { state: 'idle', version: '', percent: 0, error: '', portable: isPortable, url: RELEASES_URL, checkedAt: 0 };
let updTimer = null, updInit = false;
function setUpd(patch) {
  updState = { ...updState, ...patch };
  try { if (win && !win.isDestroyed()) win.webContents.send('update-state', updState); } catch { /* egal */ }
  try { if (tray) tray.setContextMenu(trayMenu()); } catch { /* egal */ }
}
// "2.10.0" > "2.9.1"?
function newerVersion(a, b) {
  const p = (v) => String(v || '').replace(/^v/, '').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  const x = p(a), y = p(b);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); }
  return false;
}
async function checkPortableUpdate() {
  const r = await fetch(`https://api.github.com/repos/${REPO.owner}/${REPO.repo}/releases/latest`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'GPTProp-Updater' }, signal: AbortSignal.timeout(15000) });
  if (r.status === 404) { setUpd({ state: 'none', checkedAt: Date.now() }); return; }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.message || 'HTTP ' + r.status);
  const v = String(j.tag_name || '').replace(/^v/, '');
  if (v && newerVersion(v, app.getVersion())) setUpd({ state: 'available', version: v, url: j.html_url || RELEASES_URL, checkedAt: Date.now() });
  else setUpd({ state: 'none', checkedAt: Date.now() });
}
async function checkForUpdates(manual) {
  if (!app.isPackaged) { setUpd({ state: 'error', error: 'Updates gibt es nur in der installierten App.' }); return updState; }
  if (['checking', 'downloading', 'ready'].includes(updState.state)) return updState;
  setUpd({ state: 'checking', error: '' });
  try {
    if (isPortable || !autoUpdater) await checkPortableUpdate();
    else await autoUpdater.checkForUpdates();
  } catch (e) {
    const msg = String(e && e.message || e);
    // Noch kein Release veröffentlicht -> kein Fehler, einfach "aktuell"
    if (/404|latest\.yml|No published versions|Cannot find/i.test(msg)) setUpd({ state: 'none', checkedAt: Date.now() });
    else { setUpd({ state: 'error', error: msg.split('\n')[0].slice(0, 200) }); if (manual) log('Update-Prüfung fehlgeschlagen:', msg.slice(0, 300)); }
  }
  return updState;
}
function initUpdater() {
  if (updInit || !app.isPackaged) return;
  updInit = true;
  if (autoUpdater && !isPortable) {
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.logger = { info: () => {}, warn: (m) => log('Updater:', String(m).slice(0, 200)), error: (m) => log('Updater-Fehler:', String(m).slice(0, 300)), debug: () => {} };
    autoUpdater.on('checking-for-update', () => setUpd({ state: 'checking' }));
    autoUpdater.on('update-available', (i) => setUpd({ state: 'downloading', version: i.version, percent: 0 }));
    autoUpdater.on('update-not-available', () => setUpd({ state: 'none', checkedAt: Date.now() }));
    autoUpdater.on('download-progress', (p) => setUpd({ state: 'downloading', percent: Math.round(p.percent || 0) }));
    autoUpdater.on('update-downloaded', (i) => {
      setUpd({ state: 'ready', version: i.version, percent: 100, checkedAt: Date.now() });
      log('Update bereit:', i.version);
      autoInstallAfterStart(i.version);
    });
    autoUpdater.on('error', (e) => {
      const msg = String(e && e.message || e);
      if (/404|latest\.yml|No published versions/i.test(msg)) setUpd({ state: 'none', checkedAt: Date.now() });
      else setUpd({ state: 'error', error: msg.split('\n')[0].slice(0, 200) });
    });
  }
  scheduleUpdates();
}
function scheduleUpdates() {
  clearInterval(updTimer); updTimer = null;
  if (settings.autoUpdate === false || !app.isPackaged) return;
  setTimeout(() => { if (settings.autoUpdate !== false) checkForUpdates(false); }, 3000);
  updTimer = setInterval(() => { if (settings.autoUpdate !== false) checkForUpdates(false); }, 4 * 3600e3);
}
// Direkt nach dem App-Start: fertig geladenes Update ohne Klick installieren und neu starten.
// Nur in den ersten 3 Minuten, nur wenn gerade nichts läuft, und je Version nur einmal (keine Endlosschleife).
const APP_STARTED = Date.now();
const START_WINDOW = 3 * 60 * 1000;
async function autoInstallAfterStart(version) {
  if (settings.autoUpdate === false || Date.now() - APP_STARTED > START_WINDOW) return;
  if (settings.autoInstalledVersion === version) return;
  let idle = false;
  try {
    idle = await win.webContents.executeJavaScript(
      "!(busy || V.cap || pendingImages.length || userInput.value.trim() || drawer.classList.contains('open'))");
  } catch { idle = false; }
  if (!idle) return; // Knopf bleibt sichtbar; beim Beenden wird ohnehin installiert
  settings.autoInstalledVersion = version; saveSettings();
  log('Installiere Update automatisch nach dem Start:', version);
  installUpdate();
}
function installUpdate() {
  if (updState.state !== 'ready' || !autoUpdater) { if (updState.state === 'available') shell.openExternal(updState.url).catch(() => {}); return false; }
  quitting = true;
  wakeStop();
  uiaStop();
  setImmediate(() => { try { autoUpdater.quitAndInstall(true, true); } catch (e) { log('Update-Installation fehlgeschlagen:', e.message); quitting = false; } });
  return true;
}

/* ======================= Tastenkürzel (frei belegbar) ======================= */
const HOTKEY_DEFAULTS = { hotkeyOpen: 'Control+Space', hotkeyVoice: 'Control+Shift+Space' };
let hotkeyStatus = { hotkeyOpen: '', hotkeyVoice: '' }; // '' = ok, sonst Fehlertext
const hk = (name) => (typeof settings[name] === 'string' ? settings[name] : HOTKEY_DEFAULTS[name]);
function startVoiceHotkey() { show(); try { win.webContents.send('voice-ptt'); } catch { /* egal */ } }
// Gültiges Electron-Kürzel? (mind. eine Zusatztaste, außer F-Tasten)
function validAccel(a) {
  if (!a) return true; // leer = aus
  const parts = String(a).split('+');
  const key = parts[parts.length - 1];
  const mods = parts.slice(0, -1);
  if (!key || parts.length > 4) return false;
  if (!mods.every((m) => ['Control', 'Alt', 'Shift', 'Super'].includes(m))) return false;
  if (!/^(F([1-9]|1[0-9]|2[0-4])|[A-Z0-9]|Space|Tab|Enter|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Up|Down|Left|Right|Plus|[,.\-;/'`[\]\\=])$/.test(key)) return false;
  return mods.length > 0 || /^F\d+$/.test(key);
}
function registerHotkeys() {
  try { globalShortcut.unregisterAll(); } catch { /* egal */ }
  const map = { hotkeyOpen: show, hotkeyVoice: startVoiceHotkey };
  const used = new Set();
  for (const name of Object.keys(map)) {
    const a = hk(name);
    hotkeyStatus[name] = '';
    if (!a) continue;
    if (used.has(a)) { hotkeyStatus[name] = 'Doppelt belegt'; continue; }
    let ok = false;
    try { ok = globalShortcut.register(a, map[name]); } catch { ok = false; }
    if (ok) used.add(a); else hotkeyStatus[name] = 'Von einem anderen Programm belegt';
  }
  try { if (tray) tray.setContextMenu(trayMenu()); } catch { /* egal */ }
}
// Electron-Kürzel lesbar machen: "Control+Shift+Space" -> "Strg+Umschalt+Leertaste"
function accelLabel(a) {
  if (!a) return 'aus';
  const t = { Control: 'Strg', Alt: 'Alt', Shift: 'Umschalt', Super: 'Win', Space: 'Leertaste', Up: '↑', Down: '↓', Left: '←', Right: '→', Delete: 'Entf', Insert: 'Einfg', Home: 'Pos1', End: 'Ende', PageUp: 'Bild↑', PageDown: 'Bild↓', Backspace: 'Rück', Enter: 'Enter', Plus: '+' };
  return a.split('+').map((p) => t[p] || p).join('+');
}

function createTray() {
  const img = nativeImage.createFromPath(path.join(__dirname, 'icon.png')).resize({ width: 16, height: 16 });
  tray = new Tray(img);
  tray.setToolTip('GPTProp');
  tray.setContextMenu(trayMenu());
  tray.on('click', show);
  tray.on('right-click', () => tray.setContextMenu(trayMenu()));
}
function trayMenu() {
  return Menu.buildFromTemplate([
    { label: `GPTProp öffnen${hk('hotkeyOpen') ? ` (${accelLabel(hk('hotkeyOpen'))})` : ''}`, click: show },
    { label: `Spracheingabe${hk('hotkeyVoice') ? ` (${accelLabel(hk('hotkeyVoice'))})` : ''}`, click: startVoiceHotkey },
    ...(updState.state === 'ready' ? [{ label: `⬆ Update ${updState.version} installieren & neu starten`, click: installUpdate }] : []),
    ...(updState.state === 'available' ? [{ label: `⬆ Version ${updState.version} herunterladen`, click: installUpdate }] : []),
    { label: 'Einstellungen', click: openSettings },
    { label: 'Sprachsteuerung „Hey Prop“', type: 'checkbox', checked: !!settings.voice,
      click: (i) => { settings.voice = i.checked; saveSettings(); applyVoice(); try { win.webContents.send('settings-changed'); } catch { /* egal */ } } },
    { label: 'Mit Windows starten', type: 'checkbox', checked: app.getLoginItemSettings().openAtLogin,
      click: (i) => app.setLoginItemSettings({ openAtLogin: i.checked }) },
    { type: 'separator' },
    { label: 'Beenden', click: () => { quitting = true; app.quit(); } }
  ]);
}

// Signaltöne/Vorlesen ohne vorherigen Klick erlauben (Sprachsteuerung aus dem Hintergrund)
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.setAppUserModelId('de.gptprop.app');
  app.on('second-instance', (e, argv) => { const k = keyFromArgs(argv); if (k) offerKey(k); else show(); });
  app.whenReady().then(() => {
    loadSettings();
    ensureUia();
    setTimeout(uiaStart, 1500); // vorwärmen, damit die erste Aktion sofort läuft
    // Mikrofon (Sprachsteuerung) und Benachrichtigungen erlauben
    const allowed = ['media', 'notifications', 'speaker-selection'];
    session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(allowed.includes(perm)));
    session.defaultSession.setPermissionCheckHandler((wc, perm) => allowed.includes(perm));
    create();
    applyVoice();
    createTray();
    registerHotkeys();
    initUpdater();
    if (app.isPackaged && !process.env.PORTABLE_EXECUTABLE_FILE) app.setAsDefaultProtocolClient('gptprop');
    offerKey(keyFromArgs(process.argv));
    revalidateOnline();
    setInterval(revalidateOnline, 6 * 3600e3);
    // Modellliste vorab laden, damit die erste Nachricht nicht warten muss
    const k = getKey();
    if (k) fetchModels(k).catch((e) => log('Vorab-Laden der Modelle fehlgeschlagen:', e.message));
  });
}
app.on('before-quit', () => { quitting = true; wakeStop(); uiaStop(); });
app.on('will-quit', () => globalShortcut.unregisterAll());
