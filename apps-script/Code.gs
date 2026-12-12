/**
 * Food Log API — bound to the Food_Log Google Sheet (open the sheet > Extensions > Apps Script).
 * Deploy > Manage deployments > edit > New version (Execute as: Me, Who has access: Anyone).
 *
 * Keys (never in this repo): Script Properties, made by running newKeys() from the editor.
 *   KEYS      {"<key>": {"p": "Josh", "t": "<made>"}}  app keys; the person comes from the key, not the request
 *   HAE_KEYS  same shape; Health Auto Export only (haeWorkouts), nothing else
 *   API_KEY   old shared key, still accepted until dropOldKeys() runs (sets LEGACY_OFF)
 * Rotate: newKeys() -> open the new links on each device / paste new HAE URLs -> dropOldKeys().
 * No key configured = every call refused.
 */

const TABS = { profiles: 'Profiles', foods: 'Foods', meals: 'Meals', log: 'Log',
  exercise: 'Exercise', days: 'Days', body: 'Body', plan: 'Plan' };
const LOG_DAYS = 365;      // history sent to the app for suggestions
const TZ = SpreadsheetApp.getActive().getSpreadsheetTimeZone() || 'America/New_York';

function doGet(e) { return handle_(e.parameter || {}); }
function doPost(e) {
  let body = {};
  try { body = JSON.parse(e.postData.contents || '{}'); } catch (err) { return out_({ ok: false, error: 'bad json' }); }
  // Health Auto Export (iPhone) can't send our JSON shape, so its key/person ride in the URL: ?source=hae&person=Josh&key=...
  const q = (e && e.parameter) || {};
  if (q.source === 'hae') return handle_({ action: 'haeWorkouts', key: q.key, person: q.person, hae: body });
  return handle_(body);
}

// ---------- keys ----------
const PEOPLE = ['Josh', 'Michelle'];
const APP_URL = 'https://joshdouglasfl-byte.github.io/food-log/';
// The deployed web app (same as config.js). Not ScriptApp.getService().getUrl(): run from the editor it gives the /dev test URL.
const EXEC_URL = 'https://script.google.com/macros/s/AKfycbx1Z0lkyHaiQ8n0kCC9TMqATaGZDWtippwscqGsdmSHhXTvDwDencxqDCjdFlsaqbp5Ug/exec';
function keyMap_(name) {
  try { return JSON.parse(PropertiesService.getScriptProperties().getProperty(name) || '{}'); } catch (e) { return {}; }
}
/** -> {person, hae, legacy} or null. Fails closed: no key configured means nobody gets in. */
function auth_(p) {
  const k = String(p.key || ''); if (!k) return null;
  const props = PropertiesService.getScriptProperties();
  const app = keyMap_('KEYS')[k];
  if (app && PEOPLE.indexOf(app.p) >= 0) return { person: app.p, hae: false, legacy: false };
  const hae = keyMap_('HAE_KEYS')[k];
  if (hae && PEOPLE.indexOf(hae.p) >= 0) return { person: hae.p, hae: true, legacy: false };
  const old = props.getProperty('API_KEY');
  if (old && !props.getProperty('LEGACY_OFF') && k === old) {
    return PEOPLE.indexOf(p.person) >= 0 ? { person: p.person, hae: false, legacy: true } : { person: null, hae: false, legacy: true };
  }
  return null;
}
function newKey_() { return (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, ''); }   // 64 hex chars
/** Run from the editor: adds a fresh app key and HAE key for each person (old keys keep working) and logs the new links. */
function newKeys() {
  const props = PropertiesService.getScriptProperties(), t = new Date().toISOString();
  const keys = keyMap_('KEYS'), hae = keyMap_('HAE_KEYS'), url = EXEC_URL;
  PEOPLE.forEach(person => {
    const a = newKey_(), h = newKey_();
    keys[a] = { p: person, t: t }; hae[h] = { p: person, t: t };
    Logger.log(`${person} setup link (open on each of ${person}'s devices, then Add to Home Screen):\n${APP_URL}${person.toLowerCase()}/#k=${a}`);
    Logger.log(`${person} Health Auto Export URL (paste into the REST API automation on ${person}'s iPhone):\n${url}?source=hae&person=${person}&key=${h}`);
  });
  props.setProperty('KEYS', JSON.stringify(keys)); props.setProperty('HAE_KEYS', JSON.stringify(hae));
}
/** Run from the editor once every device uses the new links: keeps only each person's newest keys and turns the old shared key off. */
function dropOldKeys() {
  const props = PropertiesService.getScriptProperties();
  ['KEYS', 'HAE_KEYS'].forEach(name => {
    const m = keyMap_(name), newest = {};
    Object.keys(m).forEach(k => { const o = m[k]; if (!newest[o.p] || o.t > m[newest[o.p]].t) newest[o.p] = k; });
    const keep = {}; Object.keys(newest).forEach(person => { keep[newest[person]] = m[newest[person]]; });
    props.setProperty(name, JSON.stringify(keep));
  });
  props.deleteProperty('API_KEY'); props.setProperty('LEGACY_OFF', '1');
  Logger.log('Old keys removed. Kept: ' + Object.values(keyMap_('KEYS')).map(o => o.p + ' ' + o.t).join(', '));
}

// ---------- what each action may touch ----------
// Generic actions only reach these tabs. Per-person tabs (with a Person column) are limited to the caller's rows.
const GENERIC_TABS = {
  read: ['Exercise', 'Exercises', 'Log', 'Coach Notes', 'Servings', 'Body', 'Day Plans'],
  append: ['Servings', 'Meals', 'Exercises', 'Feedback', 'Day Plans', 'Sync Log'],
  update: ['Coach Notes', 'Foods', 'Meals', 'Exercise', 'Log', 'Day Plans'],
  delete: ['Meals', 'Day Plans'],
  updateWhere: ['Log']
};
const CREATABLE_TABS = ['Day Plans', 'Sync Log'];   // append may create these if missing
const API = 2;   // the app uses sync/history/batch once bootstrap or sync reports API >= 2
// Actions that only read: no lock (except read/readWB, as before) and no change stamp
const READS = ['bootstrap', 'sync', 'history', 'foodSearch', 'read', 'readWB'];
const NO_LOCK = ['bootstrap', 'sync', 'history', 'foodSearch'];
const SYNC_LOG_MAX = 20000;   // Sync Log keeps the newest rows

let REQ_ = null;   // this request's section timer (see timer_); write functions call lap_ at their main steps
const lap_ = k => { if (REQ_) REQ_.lap(k); };
function handle_(p) {
  REQ_ = timer_();
  const a = auth_(p);
  lap_('auth');
  if (!a) return out_({ ok: false, error: 'unauthorized' });
  if (a.hae !== (p.action === 'haeWorkouts') && !a.legacy) return out_({ ok: false, error: 'unauthorized' });
  if (!a.person) return out_({ ok: false, error: 'person required' });
  p.person = a.person;   // never trust a person sent by the caller
  if (!tabOk_(p)) return out_({ ok: false, error: 'tab not allowed' });
  const lock = LockService.getScriptLock();
  try {
    if (NO_LOCK.indexOf(p.action) < 0) { lock.waitLock(20000); lap_('lock'); }   // search reads nothing from the sheet
    const r = dispatch_(p);
    lap_('work');
    if (writes_(p)) { markChanged_(); lap_('mark'); }
    if (r && typeof r === 'object' && !r.t) r.t = REQ_.total();   // saves report where their time went (reads have their own t)
    return out_(r);
  } catch (err) {
    return out_({ ok: false, error: String(err) });
  } finally {
    try { lock.releaseLock(); } catch (e) {}
  }
}
function tabOk_(p) { return !GENERIC_TABS[p.action] || GENERIC_TABS[p.action].indexOf(p.tab) >= 0; }
// true when the call may have changed what the app shows (Sync Log rows don't count)
function writes_(p) {
  if (p.action === 'batch') return (p.jobs || []).some(j => writes_({ action: j.action, tab: (j.body || {}).tab }));
  return READS.indexOf(p.action) < 0 && !(p.action === 'append' && p.tab === 'Sync Log');
}
function dispatch_(p) {
  switch (p.action) {
    case 'bootstrap': return bootstrap_(p.person);
    case 'sync': return sync_(p);
    case 'history': return history_(p);
    case 'batch': return batch_(p);
    case 'addLog': return addLog_(p);
    case 'updateLog': return updateLog_(p);
    case 'deleteLog': return deleteLog_(p);
    case 'addFood': return addFood_(p);
    case 'addExercise': return addExercise_(p);
    case 'deleteExercise': return deleteExercise_(p);
    case 'setDay': return setDay_(p);
    case 'saveSettings': return saveSettings_(p);
    case 'addFeedback': return addFeedback_(p);
    case 'haeWorkouts': return haeWorkouts_(p);
    case 'foodSearch': return foodSearch_(p);
    // generic actions: new features use these, so the script rarely needs redeploying
    case 'read': return gRead_(p);
    case 'readWB': return wbRead_(p);
    case 'append': return gAppend_(p);
    case 'update': return gUpdate_(p);
    case 'delete': return gDelete_(p);
    case 'updateWhere': return gUpdateWhere_(p);
    default: return { ok: false, error: 'unknown action' };
  }
}

// ---------- faster sync (API 2) ----------
/** batch: {jobs:[{action, body}]} -> runs the app's queued saves in order under one lock, in one request.
 *  Stops at the first refusal; results line up with jobs (shorter when it stopped). */
const BATCH_OK = ['addLog', 'updateLog', 'deleteLog', 'addFood', 'addExercise', 'deleteExercise', 'setDay', 'saveSettings',
  'addFeedback', 'append', 'update', 'delete', 'updateWhere'];
function batch_(p) {
  const jobs = (p.jobs || []).slice(0, 50), results = [];
  for (let i = 0; i < jobs.length; i++) {
    const j = jobs[i], q = Object.assign({}, j.body || {}, { action: j.action, person: p.person });
    let r;
    if (BATCH_OK.indexOf(j.action) < 0) r = { ok: false, error: 'not allowed in batch: ' + j.action };
    else if (!tabOk_(q)) r = { ok: false, error: 'tab not allowed' };
    else { try { r = dispatch_(q); } catch (err) { r = { ok: false, error: String(err) }; } }
    lap_('j' + j.action);
    results.push(r);
    if (!r.ok) break;
  }
  return { ok: true, results };
}
// Change stamp: bumped by every write through this script; the tabs' row counts catch rows others add (dietitian, Sheets).
// tabs whose row count the change check watches (the app's other tabs only change through this script, or wait for the 10-minute full pull)
const STAMP_TABS = ['Log', 'Exercise', 'Days', 'Body', 'Coach Notes', 'Foods'];
function markChanged_() { try { PropertiesService.getScriptProperties().setProperty('CHANGED', String(Date.now())); } catch (e) {} }
function stamp_() {
  const parts = [PropertiesService.getScriptProperties().getProperty('CHANGED') || ''];
  let counts = null;
  if (typeof Sheets !== 'undefined') {
    try {   // one call: how many cells column A has in each watched tab
      const res = Sheets.Spreadsheets.Values.batchGet(SpreadsheetApp.getActive().getId(), { ranges: STAMP_TABS.map(n => "'" + n + "'!A:A"), majorDimension: 'COLUMNS' });
      counts = (res.valueRanges || []).map(vr => ((vr.values || [])[0] || []).length);
    } catch (e) { counts = null; }
  }
  if (counts) STAMP_TABS.forEach((n, k) => parts.push(n + ':' + counts[k]));
  else { const ss = SpreadsheetApp.getActive(); STAMP_TABS.forEach(n => { const s = ss.getSheetByName(n); parts.push(n + ':' + (s ? s.getLastRow() : '-')); }); }
  return Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, parts.join('|')));
}
const isYmd_ = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
/** sync: {stamp?, full?, from} -> {same: true} when nothing changed since `stamp` (and full isn't asked),
 *  else everything the app shows in one go: bootstrap data with Log/Exercise from `from` on (plus their
 *  Planned/Estimate flags), and the tabs the app used to read one by one (Exercises, Coach Notes, Servings, Body). */
// section timer: lap('log') records ms since the previous lap into t (sent back so the app can log where the time goes)
function timer_() { const t = {}, t0 = Date.now(); let last = t0; return { t, lap: k => { const n = Date.now(); t[k] = (t[k] || 0) + n - last; last = n; }, total: () => { t.total = Date.now() - t0; return t; } }; }
function sync_(p) {
  const T = timer_();
  const stamp = stamp_(); T.lap('stamp');
  if (!p.full && p.stamp && p.stamp === stamp) return { ok: true, api: API, same: true, stamp, t: T.total() };
  const from = isYmd_(p.from) ? p.from : ymd_(new Date(new Date().getFullYear(), new Date().getMonth() - 1, 1));
  const S = src_(DATA_TABS.concat(['Exercises', 'Coach Notes']), from);
  const d = data_(p.person, from, null, true, T, true, S);
  const rd = (tab, k, extra) => { try { return objRows_(S.get(tab), p.person, extra && extra.limit); } catch (e) { return null; } finally { T.lap(k); } };
  // Body comes from data_'s own read; Servings come with the once-a-day history call
  d.extras = { exLib: rd('Exercises', 'xExercises'), coach: rd('Coach Notes', 'xCoach', { limit: 30 }), body: d.bodyRows || null };
  delete d.bodyRows;
  d.from = from; d.stamp = stamp; d.t = T.total();
  return d;
}
/** history: {from, to} -> this person's Log and Exercise rows with from <= date < to (the app keeps them on the device) */
function history_(p) {
  if (!isYmd_(p.from) || !isYmd_(p.to)) return { ok: false, error: 'from and to required' };
  const S = src_([TABS.log, TABS.exercise, TABS.days, 'Servings'], p.from);
  const d = data_(p.person, p.from, p.to, false, null, false, S);
  let servings = null; try { servings = objRows_(S.get('Servings'), p.person); } catch (e) {}
  return { ok: true, api: API, from: p.from, to: p.to, log: d.log, exercise: d.exercise, days: days_(p.person, p.from, p.to, S), servings };
}
/** {header, rows} -> row objects like the generic read gives (Person filter with blank = Josh, last `limit` rows) */
function objRows_(R, person, limit) {
  const h = R.header.map(String), pi = h.indexOf('Person');
  let rows = R.rows.filter(r => r.some(x => x !== ''));
  if (pi >= 0) rows = rows.filter(r => (String(r[pi]).trim() || 'Josh') === person);
  if (limit) rows = rows.slice(-limit);
  return rows.map(r => Object.fromEntries(h.map((k, i) => [k, gOut_(r[i])])));
}
/** Days rows for a person (all, or from <= date < to; a from without to reads only the recent end of the tab) */
function days_(person, from, to, S) {
  const D = S ? S.get(TABS.days, from && !to) : from && !to ? tailRows_(TABS.days, from) : rows_(TABS.days);
  return D.rows.filter(r => r[1] === person && r[0] instanceof Date && (!from || ymd_(r[0]) >= from) && (!to || ymd_(r[0]) < to)).map(r => ({
    date: ymd_(r[0]), budget: num_(r[2]), eaten: num_(r[3]), ex: num_(r[4]), done: r[6] === 'Yes', water: num_(r[7])
  }));
}

// ---------- archive: Log keeps 13 months, older rows move to Log Archive ----------
/** Run setupArchive() once from the editor: it adds a monthly trigger (1st, around 3 AM) and archives now. */
function setupArchive() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'archiveLog').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('archiveLog').timeBased().onMonthDay(1).atHour(3).create();
  archiveLog();
}
/** Moves Log rows dated before the first of the month 12 months ago (this month + 12 = 13 months kept) to Log Archive.
 *  Days rows for those dates keep their Food total as a plain number first, since their SUMIFS reads Log. */
function archiveLog() {
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    const now = new Date(), cutoff = ymd_(new Date(now.getFullYear(), now.getMonth() - 12, 1));
    const s = sh_(TABS.log), v = s.getDataRange().getValues(), h = v[0];
    const old = [];
    for (let i = 1; i < v.length; i++) if (v[i][0] instanceof Date && ymd_(v[i][0]) < cutoff) old.push(i);
    if (!old.length) { Logger.log('Nothing to archive before ' + cutoff); return 0; }
    // 1. freeze Days food totals for archived dates
    const D = sh_(TABS.days), dn = D.getLastRow() - 1;
    if (dn > 0) {
      const dates = D.getRange(2, 1, dn, 1).getValues(), rg = D.getRange(2, 4, dn, 1), f = rg.getFormulas(), val = rg.getValues();
      let touched = false;
      const out = f.map((row, i) => {
        if (row[0] && dates[i][0] instanceof Date && ymd_(dates[i][0]) < cutoff) { touched = true; return [val[i][0]]; }
        return [row[0] || val[i][0]];
      });
      if (touched) rg.setValues(out);
    }
    // 2. copy to Log Archive (same columns)
    const ss = SpreadsheetApp.getActive();
    let a = ss.getSheetByName('Log Archive');
    if (!a) {
      a = ss.insertSheet('Log Archive');
      a.getRange(1, 1, 1, h.length).setValues([h]).setFontWeight('bold').setFontColor('#FFFFFF').setBackground('#2F5D50');
      a.setFrozenRows(1);
    }
    const rows = old.map(i => v[i]), start = a.getLastRow() + 1;
    if (a.getMaxColumns() < h.length) a.insertColumnsAfter(a.getMaxColumns(), h.length - a.getMaxColumns());
    a.getRange(start, 1, rows.length, h.length).setValues(rows);
    a.getRange(start, 1, rows.length, 1).setNumberFormat('yyyy-mm-dd');
    // 3. delete from Log, bottom-up in runs (rows others append at the bottom are never touched)
    for (let k = old.length - 1; k >= 0;) {
      let j = k; while (j > 0 && old[j - 1] === old[j] - 1) j--;
      s.deleteRows(old[j] + 1, k - j + 1);   // v index i = sheet row i + 1
      k = j - 1;
    }
    markChanged_();
    Logger.log(`Archived ${old.length} Log rows dated before ${cutoff} to Log Archive`);
    return old.length;
  } finally { lock.releaseLock(); }
}

function out_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

// ---------- helpers ----------
// Sheet objects and header rows are cached for one request (each lookup is a round trip to the sheet).
const SH_ = {}, HDR_ = {};
function sh_(name) { return SH_[name] || (SH_[name] = SpreadsheetApp.getActive().getSheetByName(name)); }
// Day of a date as yyyy-MM-dd. Utilities.formatDate is slow (it was ~2.5 s of a sync over a few thousand rows),
// so days from batchRead_ (noon UTC) are formatted in plain JS, and every result is cached per timestamp.
const ymdCache_ = {};
const pad2_ = n => (n < 10 ? '0' : '') + n;
function ymd_(d) {
  if (!(d instanceof Date)) return String(d || '');
  const t = d.getTime(); let s = ymdCache_[t];
  if (s) return s;
  if (d.getUTCHours() === 12 && !d.getUTCMinutes() && !d.getUTCSeconds() && !d.getUTCMilliseconds())
    s = d.getUTCFullYear() + '-' + pad2_(d.getUTCMonth() + 1) + '-' + pad2_(d.getUTCDate());
  else s = Utilities.formatDate(d, TZ, 'yyyy-MM-dd');
  return (ymdCache_[t] = s);
}
// Dates are written as 'yyyy-mm-dd' text, which the sheet parses in its own time zone.
// (A Date object built here would use the script's time zone and can land on the previous day.)
function toDate_(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s)) ? String(s) : s; }
/** Rows dated from `from` on, read from the bottom up in chunks (new rows go at the bottom, so recent ones sit at the end).
 *  Stops once a chunk reaches dates two weeks before `from`; returns {header, rows} in sheet order (caller still filters). */
const TAIL_CHUNK = 300, TAIL_MARGIN_DAYS = 14;
function tailRows_(name, from) {
  const s = sh_(name), last = s.getLastRow(), nc = s.getLastColumn();
  const header = s.getRange(1, 1, 1, nc).getValues()[0];
  const stop = new Date(from + 'T00:00:00'); stop.setDate(stop.getDate() - TAIL_MARGIN_DAYS);
  const stopYmd = ymd_(stop), parts = [];
  for (let end = last; end >= 2;) {
    const start = Math.max(2, end - TAIL_CHUNK + 1), v = s.getRange(start, 1, end - start + 1, nc).getValues();
    parts.unshift(v);
    if (v.some(r => r[0] instanceof Date && ymd_(r[0]) < stopYmd)) break;
    end = start - 1;
  }
  return { sheet: s, header, rows: [].concat(...parts) };
}
// ---------- one-call reads (Advanced Service "Google Sheets API", identifier Sheets) ----------
/** Reads whole tabs in ONE Sheets API call. Returns {name: {header, rows}} with rows padded to the header and dates
 *  as Date objects (noon UTC, so ymd_ gives the right day in any time zone) like getValues; null when the service
 *  isn't switched on (then callers fall back to one SpreadsheetApp read per tab). */
function batchRead_(names) {
  if (typeof Sheets === 'undefined') return null;
  try {
    const res = Sheets.Spreadsheets.Values.batchGet(SpreadsheetApp.getActive().getId(),
      { ranges: names.map(n => "'" + n.replace(/'/g, "''") + "'"), valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'SERIAL_NUMBER' });
    const out = {};
    (res.valueRanges || []).forEach((vr, k) => {
      const v = vr.values || [], h = (v[0] || []).map(String), n = v.reduce((m, r) => Math.max(m, r.length), h.length);
      const dc = h.map(x => /^date$|\bdate$|birthday|^updated$/i.test(x)), tc = h.map(x => /^time$/i.test(x));
      const rows = v.slice(1).map(r => {
        const o = new Array(n);
        for (let i = 0; i < n; i++) {
          let x = i < r.length ? r[i] : '';
          if (typeof x === 'number' && dc[i] && x > 20000) x = serialDate_(x);
          else if (typeof x === 'number' && tc[i] && x >= 0 && x < 1) x = serialTime_(x);
          o[i] = x;
        }
        return o;
      }).filter(r => r.some(x => x !== ''));
      out[names[k]] = { header: v[0] || [], rows };
    });
    return out;
  } catch (e) { return null; }   // service off or refused: fall back
}
/** Run once from the editor after adding the Sheets service, so Google asks for its permission (does nothing else). */
function authorizeSheets() { Logger.log(Sheets.Spreadsheets.get(SpreadsheetApp.getActive().getId(), { fields: 'spreadsheetId' }).spreadsheetId ? 'Sheets service OK' : 'no reply'); }
const serialDate_ = x => { const d = new Date(Math.round((Math.floor(x) - 25569) * 86400000)); d.setUTCHours(12); return d; };
const serialTime_ = x => { const m = Math.round(x * 1440); return ('0' + Math.floor(m / 60) % 24).slice(-2) + ':' + ('0' + m % 60).slice(-2); };
/** Source of tab rows for one request: the one-call batch when available, else per-tab reads (Exercise/Days bottom-up). */
function src_(names, from) {
  const b = batchRead_(names);
  return {
    batch: !!b,
    get(name, tail) {
      if (b && b[name]) return b[name];
      return tail && from ? tailRows_(name, from) : rows_(name);
    }
  };
}
function rows_(name) {
  const s = sh_(name); const v = s.getDataRange().getValues();
  const h = v.shift(); return { sheet: s, header: h, rows: v };
}
function col_(header, name) {
  const i = header.indexOf(name); if (i < 0) throw new Error('missing column ' + name); return i;
}
function newId_(prefix) { return prefix + Utilities.getUuid().slice(0, 8); }
/** Row r (1-based) belongs to person, or the tab has no Person column (shared tab). Blank Person counts as Josh. */
function ownsRow_(s, r, person) {
  const pi = gHeader_(s).indexOf('Person'); if (pi < 0) return true;
  const ix = IDX_[s.getName()];
  if (ix) for (const v of ix.rows.values()) if (v.row === r) return v.person === person;
  return (String(s.getRange(r, pi + 1).getValue()).trim() || 'Josh') === person;
}
/** Typed text is stored as text: a value starting with = + @ (or - not followed by a number) would otherwise run as a formula. */
function safe_(v) {
  return typeof v === 'string' && /^(=|\+|@|-(?![\d.]))/.test(v) ? "'" + v : v;
}
const safeRow_ = row => row.map(safe_);

/** Ensure Log/Exercise have an ID column for app-written rows. */
function ensureIdCol_(name, colName) {
  const s = sh_(name); const h = gHeader_(s);
  let i = h.indexOf(colName);
  if (i < 0) {
    i = h.length;
    if (i + 1 > s.getMaxColumns()) s.insertColumnsAfter(s.getMaxColumns(), 1);
    s.getRange(1, i + 1).setValue(colName)
      .setFontWeight('bold').setFontColor('#FFFFFF').setBackground('#2F5D50');
    h.push(colName);   // keep the cached header in step
  }
  return i + 1; // 1-based
}

function findRowById_(name, colName, id) {
  ensureIdCol_(name, colName);
  const hit = tabIdx_(sh_(name)).rows.get(String(id));
  return hit ? hit.row : 0;
}

// ---------- bootstrap ----------
function bootstrap_(person) {
  if (!person) return { ok: false, error: 'person required' };
  const since = new Date(); since.setDate(since.getDate() - LOG_DAYS);
  const T = timer_();
  const d = data_(person, ymd_(since), null, true, T);
  d.stamp = stamp_(); T.lap('stamp'); d.t = T.total();
  return d;
}
/** Everything the app shows; Log/Exercise only from <= date (< to, when given). withRest = profile, foods, days etc. too.
 *  Log rows carry pl (Planned), Exercise rows pl and es (Estimate) as written in the sheet. */
const DATA_TABS = [TABS.log, TABS.exercise, TABS.profiles, TABS.foods, TABS.meals, TABS.days, TABS.body, TABS.plan];
function data_(person, from, to, withRest, T, recent, S) {
  if (!person) return { ok: false, error: 'person required' };
  const lap = T ? T.lap : () => {};
  S = S || src_(withRest ? DATA_TABS : [TABS.log, TABS.exercise], from);
  if (T) { T.lap('read'); T.t.oneCall = S.batch ? 1 : 0; }
  const inRange = r => r[0] instanceof Date && ymd_(r[0]) >= from && (!to || ymd_(r[0]) < to);
  const out = { ok: true, api: API, person };

  const L = S.get(TABS.log), lPl = L.header.indexOf('Planned');
  out.log = L.rows.filter(r => r[2] === person && inRange(r)).map(r => ({
    date: ymd_(r[0]), time: r[1] instanceof Date ? Utilities.formatDate(r[1], TZ, 'HH:mm') : String(r[1] || ''),
    food: r[3], meal: r[4], name: r[5], qty: num_(r[6]), unit: r[7], cal: num_(r[8]),
    pro: num_(r[9]), fib: num_(r[10]), carb: num_(r[11]), fat: num_(r[12]), est: r[13] === 'Yes', id: r[14] || '',
    pl: lPl >= 0 ? String(r[lPl] || '') : ''
  }));
  lap('log');

  const E = S.get(TABS.exercise, recent), ePl = E.header.indexOf('Planned'), eEs = E.header.indexOf('Estimate'), eMi = E.header.indexOf(DIST_COL);
  out.exercise = E.rows.filter(r => r[1] === person && inRange(r)).map(r => ({
    date: ymd_(r[0]), name: r[2], min: num_(r[3]), cal: num_(r[4]), source: r[5], id: r[6] || '',
    pl: ePl >= 0 ? String(r[ePl] || '') : '', es: eEs >= 0 ? String(r[eEs] || '') : '',
    mi: eMi >= 0 ? num_(r[eMi]) : 0
  }));
  lap('exercise');
  if (!withRest) return out;

  const P = S.get(TABS.profiles);
  const pr = P.rows.find(r => r[0] === person);
  out.profile = pr ? Object.fromEntries(P.header.map((h, i) => [h, h === 'Birthday' ? ymd_(pr[i]) : pr[i]])) : null;
  lap('profiles');

  const F = S.get(TABS.foods);
  out.foods = F.rows.filter(r => r[0]).map(r => ({
    id: r[0], name: r[1], brand: r[2], unit: r[3], per: Number(r[4]) || 1, cal: Number(r[5]) || 0,
    pro: num_(r[6]), fib: num_(r[7]), carb: num_(r[8]), fat: num_(r[9]), barcode: r[10], est: r[12] === 'Yes'
  }));
  lap('foods');

  const M = S.get(TABS.meals);
  out.meals = M.rows.filter(r => r[0]).map(r => ({ id: r[0], name: r[1], items: r[2], cal: num_(r[3]) }));
  lap('meals');

  out.days = days_(person, recent ? from : null, null, S);
  lap('days');

  const B = S.get(TABS.body);
  out.body = B.rows.filter(r => r[1] === person && r[0] instanceof Date).slice(-60).map(r => ({
    date: ymd_(r[0]), weight: num_(r[2]), fatPct: num_(r[3]), fatLb: num_(r[4])
  }));
  if (recent) out.bodyRows = objRows_(B, person);
  lap('body');

  const PL = S.get(TABS.plan);
  out.plan = PL.rows.filter(r => r[1] === person && r[0] instanceof Date).map(r => ({
    date: ymd_(r[0]), target: num_(r[2]), meals: r[3], notes: r[4]
  }));
  lap('plan');
  out.serverTime = new Date().toISOString();
  return out;
}
function num_(v) { return v === '' || v === null || v === undefined || isNaN(Number(v)) ? null : Number(v); }

// ---------- days ----------
/** Make sure a Days row exists for person+date; returns its 1-based row. */
let DAYS_ = null;   // this request's Days A:B (one read; rows added here are appended to it)
/** Days A:B as [day number, person] rows: one Sheets-service call with dates as plain serial numbers (no slow
 *  date formatting); without the service, getValues with each date turned into the same day number. */
function daysKeys_(s) {
  const n = Math.max(s.getLastRow() - 1, 1);
  if (typeof Sheets !== 'undefined') {
    try {
      const res = Sheets.Spreadsheets.Values.get(SpreadsheetApp.getActive().getId(), "'" + TABS.days + "'!A2:B" + (n + 1),
        { valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'SERIAL_NUMBER' });
      const v = res.values || [], out = new Array(n);
      for (let i = 0; i < n; i++) { const r = v[i] || []; out[i] = [typeof r[0] === 'number' ? Math.floor(r[0]) : null, r[1] || '']; }
      return out;
    } catch (e) {}
  }
  return s.getRange(2, 1, n, 2).getValues().map(r => [r[0] instanceof Date ? daySerial_(ymd_(r[0])) : null, r[1]]);
}
const daySerial_ = ymd => { const m = String(ymd).match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000 + 25569 : null; };
function ensureDay_(person, date, budget) {
  const s = sh_(TABS.days);
  const v = DAYS_ || (DAYS_ = daysKeys_(s)), want = daySerial_(date);
  for (let i = v.length - 1; i >= 0; i--) {   // recent days sit at the bottom, so this usually stops early
    if (v[i][0] === want && v[i][1] === person) return i + 2;
  }
  const r = s.getLastRow() + 1;
  v[r - 2] = [want, person];
  const b = budget || lastBudget_(person);
  s.getRange(r, 1, 1, 8).setValues([[toDate_(date), person, b,
    `=SUMIFS(Log!$I:$I,Log!$A:$A,A${r},Log!$C:$C,B${r})`,
    `=SUMIFS(Exercise!$E:$E,Exercise!$A:$A,A${r},Exercise!$B:$B,B${r})`,
    `=C${r}+E${r}-D${r}`, 'No', '']]);
  s.getRange(r, 1).setNumberFormat('yyyy-mm-dd');
  return r;
}
function lastBudget_(person) {
  const s = sh_(TABS.days); const v = s.getRange(2, 1, Math.max(s.getLastRow() - 1, 1), 3).getValues();
  for (let i = v.length - 1; i >= 0; i--) if (v[i][1] === person && v[i][2]) return v[i][2];
  return 2000;
}

function setDay_(p) {
  const r = ensureDay_(p.person, p.date, p.budget);
  const s = sh_(TABS.days);
  if (p.done !== undefined) s.getRange(r, 7).setValue(p.done ? 'Yes' : 'No');
  if (p.water !== undefined) s.getRange(r, 8).setValue(p.water);
  if (p.budget) s.getRange(r, 3).setValue(p.budget);
  return { ok: true };
}

// ---------- log ----------
function addLog_(p) {
  const c = ensureIdCol_(TABS.log, 'EntryID');
  const s = sh_(TABS.log);
  const ids = [];
  const vals = (p.entries || []).map(e => {
    const id = e.id || newId_('L'); ids.push(id);
    const row = [toDate_(e.date), e.time || '', p.person, e.food || '', e.meal, e.name, e.qty, e.unit, e.cal,
      e.pro, e.fib, e.carb, e.fat, e.est ? 'Yes' : 'No'];
    while (row.length < c - 1) row.push('');
    row.push(id); return safeRow_(row);
  });
  if (!vals.length) return { ok: true, ids };
  // skip entries already written (retries from the offline queue)
  lap_('aHeader');
  // the row index when this request already built it (a batch), else just the ID column (cheaper than the whole tab)
  const existing = IDX_[TABS.log] ? IDX_[TABS.log].rows
    : new Set(s.getRange(2, c, Math.max(s.getLastRow() - 1, 1), 1).getValues().flat().filter(String).map(String));
  lap_('aIds');
  const fresh = vals.filter(r => !existing.has(String(r[r.length - 1])));
  if (fresh.length) {
    const start = s.getLastRow() + 1;
    s.getRange(start, 1, fresh.length, fresh[0].length).setValues(fresh);
    s.getRange(start, 1, fresh.length, 1).setNumberFormat('yyyy-mm-dd');
    dropIdx_(TABS.log);
  }
  lap_('aWrite');
  [...new Set((p.entries || []).map(e => e.date))].forEach(d => ensureDay_(p.person, d, p.budget));
  lap_('aDay');
  return { ok: true, ids };
}

function updateLog_(p) {
  const r = findRowById_(TABS.log, 'EntryID', p.id);
  if (!r || !ownsRow_(sh_(TABS.log), r, p.person)) return { ok: false, error: 'not found' };
  const e = p.entry, s = sh_(TABS.log);
  s.getRange(r, 5, 1, 10).setValues([safeRow_([e.meal, e.name, e.qty, e.unit, e.cal, e.pro, e.fib, e.carb, e.fat, e.est ? 'Yes' : 'No'])]);
  if (e.food !== undefined) s.getRange(r, 4).setValue(safe_(e.food));
  return { ok: true };
}

function deleteLog_(p) {
  const r = findRowById_(TABS.log, 'EntryID', p.id);
  if (r && ownsRow_(sh_(TABS.log), r, p.person)) { sh_(TABS.log).deleteRow(r); rowDeleted_(TABS.log, r); }
  return { ok: true };
}

// ---------- foods ----------
function addFood_(p) {
  const s = sh_(TABS.foods); const f = p.food;
  const ids = s.getRange(2, 1, Math.max(s.getLastRow() - 1, 1), 1).getValues().flat();
  if (f.id && ids.indexOf(f.id) >= 0) return { ok: true, id: f.id };
  const max = ids.reduce((m, x) => Math.max(m, Number(String(x).slice(1)) || 0), 0);
  const id = 'F' + String(max + 1).padStart(5, '0');
  const r = s.getLastRow() + 1;
  s.getRange(r, 1, 1, 15).setValues([safeRow_([id, f.name, f.brand || '', f.unit, f.per || 1, f.cal, f.pro, f.fib, f.carb, f.fat,
    f.barcode || '', f.source || 'App', f.est ? 'Yes' : 'No', 0, ''])]);
  // Times used / Last used are plain values (formulas slowed the sheet); the app works these out from Log.
  return { ok: true, id };
}

// ---------- exercise ----------
function addExercise_(p) {
  const c = ensureIdCol_(TABS.exercise, 'EntryID'); const s = sh_(TABS.exercise); const e = p.entry;
  const id = e.id || newId_('X');
  if (findRowById_(TABS.exercise, 'EntryID', id)) return { ok: true, id };
  const row = [toDate_(e.date), p.person, e.name, e.min || '', e.cal, e.source || 'Manual'];
  while (row.length < c - 1) row.push('');
  row.push(id);
  const r = s.getLastRow() + 1;
  s.getRange(r, 1, 1, row.length).setValues([safeRow_(row)]); s.getRange(r, 1).setNumberFormat('yyyy-mm-dd');
  if (e.mi > 0) s.getRange(r, ensureIdCol_(TABS.exercise, DIST_COL)).setValue(Math.round(e.mi * 100) / 100);
  dropIdx_(TABS.exercise);
  ensureDay_(p.person, e.date, p.budget);
  return { ok: true, id };
}
const DIST_COL = 'Distance (mi)';
// ---------- Apple Watch workouts from Health Auto Export ----------
// Watch workout name -> Food Log activity. Names not listed are kept as the watch names them.
const HAE_ACTIVITY = {
  'Traditional Strength Training': 'Weight Lifting', 'Functional Strength Training': 'Weight Lifting',
  'Outdoor Cycle': 'Bicycling', 'Indoor Cycle': 'Bicycling', 'Outdoor Cycling': 'Bicycling', 'Indoor Cycling': 'Bicycling', 'Cycling': 'Bicycling',
  'Golf': 'Golf', 'Outdoor Walk': 'Walking', 'Indoor Walk': 'Walking', 'Outdoor Walking': 'Walking', 'Indoor Walking': 'Walking', 'Walking': 'Walking',
  'Elliptical': 'Elliptical', 'Outdoor Run': 'Run neighborhood', 'Outdoor Running': 'Run neighborhood', 'Running': 'Run neighborhood',
  'Core Training': 'Core Fusion', 'Bowling': 'Bowling', 'Fishing': 'Fishing'
};
// Watch workouts dated before this are never added: those days already came in from Lose It! history and Workout Buddy.
const HAE_SINCE = { Josh: '2026-11-21' };
/** Health Auto Export REST payload {data:{workouts:[...]}} -> Exercise rows (Source 'Apple Watch', id AW-<start>).
 *  Skipped: repeats, zero-length entries other apps write, days before HAE_SINCE, and workouts already logged another way. */
function haeWorkouts_(p) {
  if (p.person !== 'Josh' && p.person !== 'Michelle') return { ok: false, error: 'person must be Josh or Michelle' };
  const ws = (p.hae && p.hae.data && p.hae.data.workouts) || [];
  let added = 0, skipped = 0;
  const notes = [];
  let others = null;   // read once, only when needed
  ws.forEach(w => {
    const start = haeDate_(w.start), end = haeDate_(w.end);
    const cal = Math.round(haeKcal_(w.activeEnergyBurned) || haeKcal_(w.activeEnergy) || 0);
    const raw = String(w.name || '').trim();
    const mi = haeMiles_(w.distance);
    const note = `${raw} | ${w.start} | ${w.end} | ${w.duration} | ${cal}` + (mi ? ` | ${mi} mi` : '');
    const skip = why => { skipped++; notes.push(note + ' | ' + why); };
    if (!start || cal <= 0) return skip('no start or calories');
    // Lose It! (and similar apps) write logged exercise into Health as zero-length workouts at 23:59:59: not watch data
    if (!end || end <= start) return skip('zero-length (another app)');
    const secs = Number(w.duration) || (end ? (end - start) / 1000 : 0);
    const min = Math.max(1, Math.round(secs / 60));
    const local = haeLocal_(w.start, start);   // the workout's own local date/time (not the sheet's time zone)
    if (HAE_SINCE[p.person] && local.date < HAE_SINCE[p.person]) return skip('before ' + HAE_SINCE[p.person]);
    // Josh keeps AW-<stamp>; anyone else gets a -<initial> suffix so two people starting in the same minute don't collide
    const id = 'AW-' + local.stamp + (p.person === 'Josh' ? '' : '-' + p.person.charAt(0));
    const name = HAE_ACTIVITY[raw] || raw || 'Workout';
    const have = findRowById_(TABS.exercise, 'EntryID', id);
    if (have) {   // fill distance on watch rows that came in before distance was kept
      if (mi > 0) { const dc = ensureIdCol_(TABS.exercise, DIST_COL), s = sh_(TABS.exercise);
        if (!num_(s.getRange(have, dc).getValue())) { s.getRange(have, dc).setValue(mi); return skip('already added (distance filled)'); } }
      return skip('already added');
    }
    if (p.person !== 'Josh' && haeLegacyRow_(p.person, 'AW-' + local.stamp)) return skip('already added (old id)');   // added before 2026-11-22 without the suffix
    if (!others) others = haeOtherRows_(p.person);
    const dup = haeMatch_(others, local.date, name, min, cal);
    if (dup) { dup.used = true; return skip('already logged as ' + dup.id); }
    addExercise_({ person: p.person, entry: { id, date: local.date, name, min, cal, mi, source: 'Apple Watch' } });
    notes.push(note + ' | added');
    added++;
  });
  haeLog_(p.person, ws.length, added, notes);
  return { ok: true, received: ws.length, added, skipped };
}
// Done exercise this person logged some other way (Workout Buddy, Lose It! history, typed in): not watch rows, not planned rows
function haeOtherRows_(person) {
  const s = sh_(TABS.exercise); if (s.getLastRow() < 2) return [];
  const h = gHeader_(s), v = s.getRange(2, 1, s.getLastRow() - 1, h.length).getValues();
  const ix = k => h.indexOf(k);
  const iD = ix('Date'), iP = ix('Person'), iA = ix('Activity'), iM = ix('Minutes'), iC = ix('Calories'), iS = ix('Source'), iE = ix('EntryID'), iPl = ix('Planned');
  const today = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
  return v.filter(r => r[iP] === person).map(r => {
    const src = String(r[iS] || ''), pl = iPl < 0 ? '' : String(r[iPl] || ''), date = ymd_(r[iD]);
    const planned = pl === 'Yes' || (pl === '' && (date > today || /plan/i.test(src)));
    return { date, key: haeKey_(r[iA], src), min: num_(r[iM]), cal: num_(r[iC]), id: String(r[iE] || ''), skip: src === 'Apple Watch' || planned };
  }).filter(o => !o.skip && o.cal);
}
// Activities that count as the same thing (Workout Buddy sessions are lifting; golf variants are golf)
function haeKey_(activity, source) {
  const a = String(activity || '').toLowerCase();
  if (source === 'Workout Buddy' || /weight|strength|lift/.test(a)) return 'lift';
  if (/golf/.test(a) && !/range/.test(a)) return 'golf';
  if (/cycl|bik/.test(a)) return 'bike';
  if (/walk/.test(a)) return 'walk';
  if (/run/.test(a)) return 'run';
  return a;
}
// One existing row per watch workout: same day, same activity, calories within 10% (at least 10), minutes within 20% (at least 5)
function haeMatch_(others, date, name, min, cal) {
  const key = haeKey_(name, ''); let best = null, bestD = 1e9;
  others.forEach(o => {
    if (o.used || o.date !== date || o.key !== key) return;
    const dc = Math.abs(o.cal - cal);
    if (dc > Math.max(10, cal * 0.1)) return;
    if (o.min && Math.abs(o.min - min) > Math.max(5, min * 0.2)) return;
    if (dc < bestD) { best = o; bestD = dc; }
  });
  return best;
}
// true when this person already has a row with the old (unsuffixed) id
function haeLegacyRow_(person, id) {
  const s = sh_(TABS.exercise); const c = ensureIdCol_(TABS.exercise, 'EntryID');
  const hits = s.getRange(2, c, Math.max(s.getLastRow() - 1, 1), 1).createTextFinder(id).matchEntireCell(true).findAll();
  return hits.some(h => s.getRange(h.getRow(), 2).getValue() === person);
}
// Date and yyyyMMddHHmm as written in the workout's own time ("2026-11-21 08:09:00 -0500"), else in Eastern time
function haeLocal_(s, d) {
  const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/);
  if (m) return { date: `${m[1]}-${m[2]}-${m[3]}`, stamp: m[1] + m[2] + m[3] + m[4] + m[5] };
  return { date: Utilities.formatDate(d, 'America/New_York', 'yyyy-MM-dd'), stamp: Utilities.formatDate(d, 'America/New_York', 'yyyyMMddHHmm') };
}
// Troubleshooting: one row per Health Auto Export post in HAE_Log (kept to the last 200)
function haeLog_(person, n, added, notes) {
  try {
    const ss = SpreadsheetApp.getActive();
    const s = ss.getSheetByName('HAE_Log') || ss.insertSheet('HAE_Log');
    if (s.getLastRow() === 0) s.appendRow(['Received', 'Person', 'Workouts', 'Added', 'Name | start | end | duration | kcal']);
    s.appendRow(safeRow_([Utilities.formatDate(new Date(), 'America/New_York', 'yyyy-MM-dd HH:mm:ss'), person, n, added, notes.join('\n').slice(0, 45000)]));
    if (s.getLastRow() > 201) s.deleteRows(2, s.getLastRow() - 201);
  } catch (e) {}
}
// "2026-11-21 10:05:00 -0500" (or ISO) -> Date
function haeDate_(s) {
  if (!s) return null;
  const m = String(s).match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)\s*([+-]\d{2}):?(\d{2})?$/);
  const d = m ? new Date(`${m[1]}T${m[2].length === 5 ? m[2] + ':00' : m[2]}${m[3]}:${m[4] || '00'}`) : new Date(s);
  return isNaN(d) ? null : d;
}
// {qty, units} distance (mi, km, m, yd, ft) -> miles to 2 places; 0 when missing
function haeMiles_(v) {
  if (!v || typeof v !== 'object') return 0;
  const q = Number(v.qty) || 0, u = String(v.units || 'mi').toLowerCase();
  const f = /^km/.test(u) ? 0.621371 : /^m$|^meter/.test(u) ? 0.000621371 : /^yd|^yard/.test(u) ? 1 / 1760 : /^ft|^feet|^foot/.test(u) ? 1 / 5280 : 1;
  return Math.round(q * f * 100) / 100;
}
// {qty, units} (kcal or kJ), or a list of samples to add up
function haeKcal_(v) {
  if (!v) return 0;
  if (Array.isArray(v)) return v.reduce((t, x) => t + haeKcal_(x), 0);
  const q = Number(v.qty) || 0;
  return /kj/i.test(String(v.units || '')) ? q / 4.184 : q;
}

function deleteExercise_(p) {
  const r = findRowById_(TABS.exercise, 'EntryID', p.id);
  if (r && ownsRow_(sh_(TABS.exercise), r, p.person)) { sh_(TABS.exercise).deleteRow(r); rowDeleted_(TABS.exercise, r); }
  return { ok: true };
}

// ---------- settings ----------
function saveSettings_(p) {
  const P = rows_(TABS.profiles);
  const i = P.rows.findIndex(r => r[0] === p.person);
  if (i < 0) return { ok: false, error: 'no profile' };
  Object.entries(p.settings || {}).forEach(([k, v]) => {
    const c = P.header.indexOf(k);
    if (c >= 0 && k !== 'Person') P.sheet.getRange(i + 2, c + 1).setValue(safe_(v));
  });
  return { ok: true };
}

// ---------- feedback ("Tell my dietitian" / "Tell my developer") ----------
function addFeedback_(p) {
  const ss = SpreadsheetApp.getActive();
  let s = ss.getSheetByName('Feedback');
  if (!s) {
    s = ss.insertSheet('Feedback');
    s.getRange(1, 1, 1, 7).setValues([['Date', 'Time', 'Person', 'For', 'Message', 'Status', 'EntryID']])
      .setFontWeight('bold').setFontColor('#FFFFFF').setBackground('#2F5D50');
    s.setFrozenRows(1); s.setColumnWidth(5, 480);
  }
  const f = p.entry;
  const ids = s.getRange(1, 7, s.getLastRow(), 1).getValues().flat();
  if (ids.indexOf(f.id) >= 0) return { ok: true };
  const r = s.getLastRow() + 1;
  s.getRange(r, 1, 1, 7).setValues([safeRow_([toDate_(f.date), f.time, p.person, f.to, f.message, 'New', f.id])]);
  s.getRange(r, 1).setNumberFormat('yyyy-mm-dd');
  return { ok: true };
}

// ---------- generic table API ----------
// Rows are objects keyed by header name. The ID column is "EntryID", "ID", or a first column ending in "ID".
// A string value starting with "=" is written as a formula; "{r}" in it becomes the row number.
function gSheet_(tab, headers) {
  if (!tab || /[\[\]*?:\/\\]/.test(tab)) throw new Error('bad tab');
  const ss = SpreadsheetApp.getActive();
  let s = sh_(tab);
  if (!s) {
    delete SH_[tab];
    if (!headers || !headers.length) throw new Error('no such tab: ' + tab);
    s = ss.insertSheet(tab);
    s.getRange(1, 1, 1, headers.length).setValues([headers])
      .setFontWeight('bold').setFontColor('#FFFFFF').setBackground('#2F5D50');
    s.setFrozenRows(1);
  }
  return s;
}
function gHeader_(s) {
  const n = s.getName();
  return HDR_[n] || (HDR_[n] = s.getRange(1, 1, 1, Math.max(s.getLastColumn(), 1)).getValues()[0].map(String));
}
/** One read of a tab per request: header (shared with gHeader_), and for each ID its sheet row and Person.
 *  Writes that add or remove rows in that tab call dropIdx_ so the next lookup reads again. */
const IDX_ = {};
function tabIdx_(s) {
  const n = s.getName(); if (IDX_[n]) return IDX_[n];
  const v = s.getDataRange().getValues(), h = HDR_[n] || (HDR_[n] = (v[0] || []).map(String));
  const ic = gIdCol_(h), pi = h.indexOf('Person'), rows = new Map();
  if (ic >= 0) for (let i = 1; i < v.length; i++) { const id = v[i][ic]; if (id !== '' && !rows.has(String(id))) rows.set(String(id), { row: i + 1, person: pi >= 0 ? (String(v[i][pi]).trim() || 'Josh') : null }); }
  return (IDX_[n] = { header: h, ic, rows });
}
const dropIdx_ = name => { delete IDX_[name]; };
/** After deleting sheet row r of a tab: shift the cached index instead of reading the tab again */
function rowDeleted_(name, r) {
  const ix = IDX_[name]; if (!ix) return;
  for (const [id, v] of ix.rows) { if (v.row === r) ix.rows.delete(id); else if (v.row > r) v.row--; }
}
/** Sheet row of an ID owned by `person` (0 when missing or someone else's) */
function ownedRow_(s, id, person) {
  const hit = tabIdx_(s).rows.get(String(id));
  return hit && (hit.person === null || hit.person === person) ? hit.row : 0;
}
function gIdCol_(h) {
  let i = h.indexOf('EntryID'); if (i < 0) i = h.indexOf('ID');
  if (i < 0 && /ID$/.test(h[0])) i = 0;
  return i; // 0-based, -1 if none
}
function gAddCols_(s, h, keys) {
  keys.filter(k => h.indexOf(k) < 0).forEach(k => {
    if (h.length + 1 > s.getMaxColumns()) s.insertColumnsAfter(s.getMaxColumns(), 1);
    s.getRange(1, h.length + 1).setValue(k).setFontWeight('bold').setFontColor('#FFFFFF').setBackground('#2F5D50');
    h.push(k);
  });
  return h;
}
// A formula must be sent as {f: '=...'} ("{r}" becomes the row); plain strings starting with = are stored as text.
// Formulas that reach the web (IMPORT*, IMAGE, HYPERLINK) are refused.
function gCell_(v, r) {
  if (v && typeof v === 'object' && typeof v.f === 'string' && v.f.charAt(0) === '=') {
    if (/IMPORT|IMAGE|HYPERLINK|WEBSERVICE/i.test(v.f)) throw new Error('formula not allowed');
    return v.f.replace(/\{r\}/g, r);
  }
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) return toDate_(v);
  return v === null || v === undefined ? '' : safe_(v);
}
function gOut_(v) {
  if (!(v instanceof Date)) return v;
  if (v.getUTCHours() === 12 && !v.getUTCMinutes() && !v.getUTCSeconds() && !v.getUTCMilliseconds()) return ymd_(v);   // a day from batchRead_ (fast path in ymd_)
  return v.getHours() || v.getMinutes() ? Utilities.formatDate(v, TZ, "yyyy-MM-dd'T'HH:mm") : ymd_(v);
}

/** readWB: {tab (default Sets), person?, since?, limit?} -> rows from the Workout Buddy sheet, read-only.
 *  Blank Person there means Josh. Lets Food Log show a weight session's sets without the Workout Buddy key. */
const WB_SHEET_ID = '1hmU_XKOhSxIM_eculF_hw0agBoI6TKY7EnNb10x5go0';
const WB_TABS = ['Sets', 'Progress', 'Exercises'];
function wbRead_(p) {
  const tab = p.tab || 'Sets';
  if (WB_TABS.indexOf(tab) < 0) return { ok: false, error: 'tab not allowed' };
  const s = SpreadsheetApp.openById(WB_SHEET_ID).getSheetByName(tab); if (!s) return { ok: true, rows: [] };
  const v = s.getDataRange().getValues(); const h = v.shift().map(String);
  const pi = h.indexOf('Person'), di = h.indexOf('Date');
  let rows = v.filter(r => r.some(x => x !== ''));
  if (p.person && pi >= 0) rows = rows.filter(r => (r[pi] || 'Josh') === p.person);
  if (p.since && di >= 0) rows = rows.filter(r => ymd_(r[di]) >= p.since);
  if (p.limit) rows = rows.slice(-p.limit);
  return { ok: true, header: h, rows: rows.map(r => Object.fromEntries(h.map((k, i) => [k, gOut_(r[i])]))) };
}

/** read: {tab, person?, since?, limit?} -> rows as objects */
function gRead_(p) {
  const s = gSheet_(p.tab); const v = s.getDataRange().getValues(); const h = v.shift().map(String);
  const pi = h.indexOf('Person'), di = h.indexOf('Date');
  let rows = v.filter(r => r.some(x => x !== ''));
  if (pi >= 0) rows = rows.filter(r => (String(r[pi]).trim() || 'Josh') === p.person);
  if (p.since && di >= 0) rows = rows.filter(r => ymd_(r[di]) >= p.since);
  if (p.limit) rows = rows.slice(-p.limit);
  return { ok: true, header: h, rows: rows.map(r => Object.fromEntries(h.map((k, i) => [k, gOut_(r[i])]))) };
}

/** append: {tab, rows:[{Header: value}], headers?: [...] (to create the tab)} ; skips IDs already present */
function gAppend_(p) {
  const rows = p.rows || []; if (!rows.length) return { ok: true, added: 0 };
  const s = gSheet_(p.tab, CREATABLE_TABS.indexOf(p.tab) >= 0 ? (p.headers || Object.keys(rows[0])) : null);
  let h = gAddCols_(s, gHeader_(s), [...new Set(rows.flatMap(Object.keys))]);
  if (h.indexOf('Person') >= 0) rows.forEach(o => { o.Person = p.person; });   // per-person tab: always the caller
  const ic = gIdCol_(h);
  const have = ic >= 0 && s.getLastRow() > 1 ? new Set(s.getRange(2, ic + 1, s.getLastRow() - 1, 1).getValues().flat().map(String)) : new Set();
  // one write for all new rows (was a write per row), then date formats per column
  const start = s.getLastRow() + 1, out = [];
  rows.forEach(o => {
    if (ic >= 0 && o[h[ic]] && have.has(String(o[h[ic]]))) return;
    if (ic >= 0 && o[h[ic]]) have.add(String(o[h[ic]]));
    out.push(h.map(k => gCell_(o[k], start + out.length)));
  });
  const added = out.length;
  if (added) {
    s.getRange(start, 1, added, h.length).setValues(out);
    dropIdx_(s.getName());
    h.forEach((k, i) => { if (rows.some(o => /^\d{4}-\d{2}-\d{2}$/.test(String(o[k] || '')))) s.getRange(start, i + 1, added, 1).setNumberFormat('yyyy-mm-dd'); });
  }
  if (p.tab === 'Sync Log' && s.getLastRow() - 1 > SYNC_LOG_MAX) s.deleteRows(2, s.getLastRow() - 1 - SYNC_LOG_MAX);
  return { ok: true, added };
}

/** update: {tab, id, values:{Header: value}} */
function gUpdate_(p) {
  const s = gSheet_(p.tab), ix = tabIdx_(s); let h = ix.header;
  if (ix.ic < 0) throw new Error('tab has no ID column');
  lap_('uRead');
  const r = ownedRow_(s, p.id, p.person);
  if (!r) return { ok: false, error: 'not found' };
  if ('Person' in (p.values || {})) return { ok: false, error: 'Person cannot be changed' };
  h = gAddCols_(s, h, Object.keys(p.values || {}));
  Object.entries(p.values || {}).forEach(([k, v]) => s.getRange(r, h.indexOf(k) + 1).setValue(gCell_(v, r)));
  lap_('uWrite');
  return { ok: true };
}

/** updateWhere: {tab, match:{Header: value}, values:{Header: value}} -> sets values on every row whose match cells all equal (as text).
 *  Writes only the value columns, in one go each. Used to rename a food across all Log rows. */
function gUpdateWhere_(p) {
  const s = gSheet_(p.tab); const h = gHeader_(s);
  const m = Object.entries(p.match || {}); if (!m.length) throw new Error('match required');
  const keys = Object.keys(p.values || {}); if (!keys.length) return { ok: true, updated: 0 };
  // only use today: rename a food on every Log row with its FoodID (both people, by Josh's choice)
  if (m.length !== 1 || m[0][0] !== 'FoodID' || !String(m[0][1]) || keys.some(k => k !== 'Food')) throw new Error('updateWhere: only {match:{FoodID}, values:{Food}}');
  const n = s.getLastRow() - 1; if (n < 1) return { ok: true, updated: 0 };
  const mc = m.map(([k, v]) => [col_(h, k), String(v)]);
  const cols = {}; mc.forEach(([c]) => { cols[c] = s.getRange(2, c + 1, n, 1).getValues(); });
  const hit = []; for (let i = 0; i < n; i++) if (mc.every(([c, v]) => String(cols[c][i][0]) === v)) hit.push(i);
  if (!hit.length) return { ok: true, updated: 0 };
  keys.forEach(k => {
    const c = col_(h, k), rg = s.getRange(2, c + 1, n, 1), vals = rg.getValues();
    hit.forEach(i => { vals[i][0] = gCell_(p.values[k], i + 2); });
    rg.setValues(vals);
  });
  return { ok: true, updated: hit.length };
}

/** delete: {tab, id} */
function gDelete_(p) {
  const s = gSheet_(p.tab), ix = tabIdx_(s);
  if (ix.ic < 0) throw new Error('tab has no ID column');
  const r = ownedRow_(s, p.id, p.person);
  if (r) { s.deleteRow(r); rowDeleted_(p.tab, r); }
  return { ok: true };
}


// ---------- USDA FoodData Central search (type-ahead in the food list) ----------
// The key lives in Script Property FDC_KEY (never in the repo). Results cached 6 h per query.
const FDC_NUM = { cal: ['208', '957', '958'], pro: ['203'], fib: ['291'], carb: ['205'], fat: ['204'] };
function foodSearch_(p) {
  const q = String(p.q || '').trim().toLowerCase().slice(0, 60);
  if (q.length < 3) return { ok: true, foods: [] };
  const cache = CacheService.getScriptCache(), ck = 'fdc:' + q;
  const hit = cache.get(ck); if (hit) return { ok: true, foods: JSON.parse(hit), cached: true };
  const key = PropertiesService.getScriptProperties().getProperty('FDC_KEY') || 'DEMO_KEY';
  const res = UrlFetchApp.fetch('https://api.nal.usda.gov/fdc/v1/foods/search?api_key=' + encodeURIComponent(key), {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    payload: JSON.stringify({ query: q, pageSize: 25, dataType: ['Foundation', 'SR Legacy', 'Survey (FNDDS)', 'Branded'] }) });
  if (res.getResponseCode() !== 200) return { ok: false, error: 'USDA search ' + res.getResponseCode() };
  const foods = fdcFoods_(JSON.parse(res.getContentText()).foods || []);
  try { cache.put(ck, JSON.stringify(foods), 21600); } catch (e) {}
  return { ok: true, foods: foods };
}
function fdcFoods_(list) {
  const out = [], seen = {};
  list.forEach(function (f) {
    const n = {};
    (f.foodNutrients || []).forEach(function (x) {
      const num = String(x.nutrientNumber || '');
      Object.keys(FDC_NUM).forEach(function (k) {
        if (n[k] == null && FDC_NUM[k].indexOf(num) >= 0 && (k !== 'cal' || String(x.unitName).toUpperCase() === 'KCAL')) n[k] = Number(x.value);
      });
    });
    if (n.cal == null) return;
    const brand = String(f.brandName || f.brandOwner || '').trim();
    const name = String(f.description || '').trim();
    const sig = (name + '|' + brand).toLowerCase(); if (seen[sig]) return; seen[sig] = 1;
    const su = String(f.servingSizeUnit || '').toLowerCase();
    out.push({ fdcId: f.fdcId, name: name, brand: brand, type: f.dataType, per100: n,   // per 100 g (or ml)
      servingG: (su === 'g' || su === 'grm' || su === 'ml' || su === 'mlt') && f.servingSize ? Number(f.servingSize) : null,
      servingText: f.householdServingFullText || '' });
  });
  return out.slice(0, 15);
}

// Run once from the editor (pick it in the function menu, then Run) so Google asks for the "connect to an external service" permission USDA search needs.
function authorizeOutsideCalls() {
  UrlFetchApp.fetch('https://api.nal.usda.gov/fdc/v1/foods/search?api_key=DEMO_KEY&query=apple&pageSize=1', { muteHttpExceptions: true });
}
