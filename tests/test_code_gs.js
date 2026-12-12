// Code.gs sync/history/batch/stamp/archive against a small SpreadsheetApp mock. Usage: node tests/test_code_gs.js <repo>
const fs = require('fs'), vm = require('vm'), path = require('path'), crypto = require('crypto');
const repo = process.argv[2] || '.';
let fails = 0; const check = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const CDate = vm.runInNewContext('Date', (global.__c = vm.createContext({})));   // dates must come from the script's realm
const day = n => { const d = new CDate(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + n); return d; };

class Range {
  constructor(sh, r, c, nr, nc) { Object.assign(this, { sh, r, c, nr, nc }); }
  getValues() { const o = []; for (let i = 0; i < this.nr; i++) { const row = []; for (let j = 0; j < this.nc; j++) { const v = (this.sh.v[this.r - 1 + i] || [])[this.c - 1 + j]; row.push(v === undefined ? '' : (typeof v === 'string' && v[0] === '=' ? this.sh.calc(v) : v)); } o.push(row); } return o; }
  getFormulas() { const o = []; for (let i = 0; i < this.nr; i++) { const row = []; for (let j = 0; j < this.nc; j++) { const v = (this.sh.v[this.r - 1 + i] || [])[this.c - 1 + j]; row.push(typeof v === 'string' && v[0] === '=' ? v : ''); } o.push(row); } return o; }
  setValues(vals) { vals.forEach((row, i) => row.forEach((v, j) => { const R = this.r - 1 + i; while (this.sh.v.length <= R) this.sh.v.push([]); this.sh.v[R][this.c - 1 + j] = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? new CDate(v + 'T00:00:00') : v; })); return this; }
  setValue(v) { return this.setValues([[v]]); }
  getValue() { return this.getValues()[0][0]; }
  setNumberFormat() { return this; } setFontWeight() { return this; } setFontColor() { return this; } setBackground() { return this; }
  createTextFinder(t) { const self = this; return { matchEntireCell() { return this; }, findNext() { const v = self.getValues(); for (let i = 0; i < v.length; i++) if (String(v[i][0]) === t) return { getRow: () => self.r + i }; return null; }, findAll() { return []; } }; }
}
class Sheet {
  constructor(name, v) { this.name = name; this.v = v; }
  getName() { return this.name; }
  getLastRow() { let n = this.v.length; while (n && !this.v[n - 1].some(x => x !== '' && x !== undefined)) n--; return n; }
  getLastColumn() { return Math.max(0, ...this.v.map(r => r.length)); }
  getMaxColumns() { return Math.max(26, this.getLastColumn()); }
  insertColumnsAfter() {}
  getRange(r, c, nr = 1, nc = 1) { return new Range(this, r, c, nr, nc); }
  getDataRange() { return new Range(this, 1, 1, this.getLastRow(), this.getLastColumn()); }
  deleteRows(r, n) { this.v.splice(r - 1, n); } deleteRow(r) { this.v.splice(r - 1, 1); }
  setFrozenRows() {} setColumnWidth() {} appendRow(row) { this.v.push(row); }
  calc(f) {   // =SUMIFS(Log!$I:$I,Log!$A:$A,A5,Log!$C:$C,B5)
    const m = f.match(/^=SUMIFS\(Log!\$I:\$I,Log!\$A:\$A,A(\d+),Log!\$C:\$C,B(\d+)\)$/); if (!m) return 0;
    const me = this.v[+m[1] - 1], L = ss.getSheetByName('Log').v.slice(1);
    return L.filter(r => r[0] instanceof CDate && ymd(r[0]) === ymd(me[0]) && r[2] === me[1]).reduce((a, r) => a + (Number(r[8]) || 0), 0);
  }
}
const LOGH = ['Date', 'Time', 'Person', 'FoodID', 'Meal', 'Food', 'Qty', 'Unit', 'Calories', 'Protein', 'Fiber', 'Carbs', 'Fat', 'Estimate', 'EntryID', 'Planned'];
const logRows = [LOGH];
for (let d = 500; d >= -3; d -= 1) for (const p of ['Josh', 'Michelle']) logRows.push([day(-d), '', p, 'F1', 'Breakfast', 'Oatmeal', 1, 'Serving', 150, 5, 4, 27, 3, 'No', `L${p[0]}${d}`, d < 0 ? 'Yes' : '']);
const daysRows = [['Date', 'Person', 'Budget', 'Eaten', 'Exercise', 'Left', 'Done', 'Water']];
for (const d of [450, 400, 200, 30, 1]) { const r = daysRows.length + 1; daysRows.push([day(-d), 'Josh', 2000, `=SUMIFS(Log!$I:$I,Log!$A:$A,A${r},Log!$C:$C,B${r})`, 0, 0, 'No', '']); }
const sheets = {
  Log: new Sheet('Log', logRows),
  Exercise: new Sheet('Exercise', [['Date', 'Person', 'Activity', 'Minutes', 'Calories', 'Source', 'EntryID', 'Planned', 'Estimate'], [day(-2), 'Josh', 'Bike ride', 45, 400, 'Apple Watch', 'AW1', 'No', ''], [day(-60), 'Josh', 'Walk', 30, 120, 'Manual', 'X1', '', 'Yes']]),
  Profiles: new Sheet('Profiles', [['Person', 'Birthday'], ['Josh', new CDate('1975-06-01T00:00:00')]]),
  Foods: new Sheet('Foods', [['FoodID', 'Name'], ['F1', 'Oatmeal']]),
  Meals: new Sheet('Meals', [['MealID', 'Name', 'Items (FoodID x qty)', 'Calories']]),
  Days: new Sheet('Days', daysRows),
  Body: new Sheet('Body', [['Date', 'Person', 'Weight (lb)', 'Body fat (%)', 'Fat mass (lb)'], [day(-1), 'Josh', 209, 25, 52]]),
  Plan: new Sheet('Plan', [['Date', 'Person', 'Target', 'Meals', 'Notes']]),
  Exercises: new Sheet('Exercises', [['ExerciseID', 'Activity', 'Josh cal/min'], ['EX1', 'Bike ride', 9]]),
  'Coach Notes': new Sheet('Coach Notes', [['Date', 'Time', 'Person', 'From', 'Message', 'Status', 'EntryID'], [day(0), '3:00', 'Josh', 'Dietitian', 'hi', 'New', 'CN1'], [day(0), '3:00', 'Michelle', 'Dietitian', 'hers', 'New', 'CN2']]),
  Servings: new Sheet('Servings', [['FoodID', 'Unit', 'Grams', 'EntryID'], ['F1', 'Serving', 40, 'S1']]),
};
const ss = {
  getSheetByName: n => sheets[n] || null, getSheets: () => Object.values(sheets), getSpreadsheetTimeZone: () => 'America/New_York',
  insertSheet: n => (sheets[n] = new Sheet(n, [])),
};
const props = { KEYS: JSON.stringify({ kJ: { p: 'Josh', t: 'x' } }) };
const triggers = [];
const ctx = global.__c; Object.assign(ctx, {
  SpreadsheetApp: { getActive: () => ss, openById: () => ss },
  Utilities: {
    formatDate: (d, tz, f) => { const s = ymd(d); return f === 'yyyy-MM-dd' ? s : f === 'HH:mm' ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : s; },
    getUuid: () => crypto.randomUUID(), DigestAlgorithm: { MD5: 'md5' },
    computeDigest: (a, s) => [...crypto.createHash('md5').update(s).digest()], base64Encode: b => Buffer.from(b.map(x => x & 255)).toString('base64'),
  },
  PropertiesService: { getScriptProperties: () => ({ getProperty: k => props[k] || null, setProperty: (k, v) => { props[k] = v; }, deleteProperty: k => { delete props[k]; } }) },
  LockService: { getScriptLock: () => ({ waitLock() {}, releaseLock() {} }) },
  ContentService: { createTextOutput: s => ({ s, setMimeType() { return JSON.parse(s); } }), MimeType: { JSON: 1 } },
  Logger: { log: m => { ctx.last = m; } },
  ScriptApp: { getProjectTriggers: () => triggers, deleteTrigger() {}, newTrigger: h => ({ timeBased: () => ({ onMonthDay: () => ({ atHour: () => ({ create: () => triggers.push(h) }) }) }) }) },
  CacheService: {}, UrlFetchApp: {}, console,
});
vm.runInContext(fs.readFileSync(path.join(repo, 'apps-script/Code.gs'), 'utf8') + '\nthis.handle_ = handle_; this.archiveLog = archiveLog; this.setupArchive = setupArchive;', ctx);
const call = b => ctx.handle_(Object.assign({ key: 'kJ' }, b));

// bootstrap: api 2 + stamp + flags
let r = call({ action: 'bootstrap' });
check(r.ok && r.api === 2 && r.stamp && r.log.length === 369 && r.log.every(l => 'pl' in l), `bootstrap api 2, 365 days, pl fields (${r.log.length})`);
// sync full from last month
const from = ymd(new Date(new Date().getFullYear(), new Date().getMonth() - 1, 1));
r = call({ action: 'sync', full: true, from });
check(r.ok && r.from === from && r.log.every(l => l.date >= from) && r.log.some(l => l.pl === 'Yes'), 'sync: log from window with Planned');
check(r.extras.coach.length === 1 && r.extras.coach[0].Message === 'hi' && r.extras.exLib[0].Activity === 'Bike ride' && !r.extras.servings && r.extras.body.length === 1 && r.extras.body[0]['Weight (lb)'] === 209, 'sync: extras (Body from one read, no Servings), coach filtered to caller');
{ const want = sheets.Log.v.slice(1).filter(x => x[2] === 'Josh' && ymd(x[0]) >= from).length; check(r.log.length === want && want > 0, `sync: bottom-up Log read finds every recent row (${r.log.length}/${want})`); }
check(r.days.every(d => d.date >= from) && r.days.length === 2, `sync: Days from the window only (${r.days.length})`);
check(r.exercise.length === 1 && r.exercise[0].pl === 'No', 'sync: exercise window + flags');
check(r.t && ['stamp', 'log', 'exercise', 'foods', 'days', 'body', 'xCoach', 'total'].every(k => typeof r.t[k] === 'number'), `sync: server timing ${JSON.stringify(r.t)}`);
const st = r.stamp;
r = call({ action: 'sync', stamp: st, from });
check(r.same === true && !r.log, 'sync: same stamp -> same');
call({ action: 'append', tab: 'Sync Log', headers: ['EntryID', 'Date', 'Person', 'Total ms'], rows: [{ EntryID: 'S1', Date: ymd(day(0)), Person: 'Michelle', 'Total ms': 900 }] });
check(sheets['Sync Log'] && sheets['Sync Log'].v[1][2] === 'Josh', 'Sync Log created, Person stamped by key');
call({ action: 'append', tab: 'Sync Log', rows: [{ EntryID: 'S3', Date: ymd(day(0)), 'Total ms': 1 }, { EntryID: 'S4', Date: ymd(day(0)), 'Total ms': 2 }, { EntryID: 'S3', 'Total ms': 9 }] });
check(sheets['Sync Log'].getLastRow() === 4 && sheets['Sync Log'].v[3][0] === 'S4' && sheets['Sync Log'].v[3][3] === 2, 'append writes several rows at once, skipping repeat IDs');
r = call({ action: 'sync', stamp: st, from });
check(r.same === true, 'Sync Log append does not change the stamp');
call({ action: 'setDay', date: ymd(day(0)), done: true });
r = call({ action: 'sync', stamp: st, from });
check(!r.same && r.log, 'a write through the script changes the stamp');
const st2 = r.stamp;
sheets.Log.v.push([day(0), '', 'Josh', 'F1', 'Lunch', 'Oatmeal', 1, 'Serving', 150, 5, 4, 27, 3, 'No', 'LX', '']);   // dietitian via Sheets API
r = call({ action: 'sync', stamp: st2, from });
check(!r.same, 'a row added outside the script changes the stamp');
// history
r = call({ action: 'history', from: ymd(day(-365)), to: from });
check(r.ok && r.log.length && r.log.every(l => l.date >= ymd(day(-365)) && l.date < from) && r.log.every(l => l.food === 'F1'), 'history range, caller only');
check(r.servings.length === 1 && r.days.length === 1 && r.days[0].date < from, `history brings Servings and older Days (${r.days.length})`);
check(call({ action: 'history' }).ok === false, 'history needs from/to');
// batch
const n0 = sheets.Log.getLastRow();
r = call({ action: 'batch', jobs: [{ action: 'addLog', body: { entries: [{ date: ymd(day(0)), meal: 'Snacks', name: 'A', qty: 1, unit: 'Each', cal: 10, id: 'LB1' }] } },
  { action: 'addFood', body: { food: { name: 'Kiwi', unit: 'Each', cal: 42 } } },
  { action: 'update', body: { tab: 'Profiles', id: 'x', values: {} } },
  { action: 'addLog', body: { entries: [{ date: ymd(day(0)), meal: 'Snacks', name: 'B', qty: 1, unit: 'Each', cal: 10, id: 'LB2' }] } }] });
check(r.ok && r.results.length === 3 && r.results[0].ok && r.results[1].id === 'F00002' && r.results[2].error === 'tab not allowed', `batch runs in order, stops at refusal ${JSON.stringify(r.results)}`);
check(sheets.Log.getLastRow() === n0 + 1 && sheets.Log.v[n0][2] === 'Josh', 'batch: only the first addLog written, Person from key');
r = call({ action: 'batch', jobs: [{ action: 'haeWorkouts', body: {} }] });
check(r.results[0].ok === false, 'batch refuses haeWorkouts');
r = call({ action: 'batch', jobs: [{ action: 'append', body: { tab: 'Sync Log', rows: [{ EntryID: 'S2' }] } }] });
check(r.results[0].ok, 'batch append to an allowed tab');

// saves use one read per tab per request (index), staying right across deletes and adds in a batch
{
  const L = sheets.Log, rowOf = id => L.v.findIndex(r => r[14] === id) + 1;
  const n0 = L.getLastRow();
  const r = call({ action: 'batch', jobs: [
    { action: 'addLog', body: { entries: [{ date: ymd(day(0)), meal: 'Snacks', name: 'X1', qty: 1, unit: 'Each', cal: 5, id: 'IX1' }, { date: ymd(day(1)), meal: 'Snacks', name: 'X2', qty: 1, unit: 'Each', cal: 6, id: 'IX2' }] } },
    { action: 'update', body: { tab: 'Log', id: 'IX1', values: { Planned: 'Yes' } } },
    { action: 'deleteLog', body: { id: 'LJ2' } },
    { action: 'update', body: { tab: 'Log', id: 'IX2', values: { Planned: 'No' } } },
    { action: 'deleteLog', body: { id: 'IX1' } },
    { action: 'update', body: { tab: 'Log', id: 'IX2', values: { Food: 'X2b' } } },
  ] });
  check(r.ok && r.results.every(x => x.ok), `batch of adds, updates and deletes all ok ${JSON.stringify(r.results.map(x => x.ok))}`);
  check(rowOf('LJ2') === 0 && rowOf('IX1') === 0 && rowOf('IX2') > 0, 'deleted rows gone, added row kept');
  const ix2 = L.v[rowOf('IX2') - 1];
  check(ix2[15] === 'No' && ix2[5] === 'X2b', `updates after deletes hit the right row (${ix2[5]}, ${ix2[15]})`);
  check(L.getLastRow() === n0, `row count: +2 added, -2 deleted (${L.getLastRow()} vs ${n0})`);
  check(r.t && typeof r.t.uRead === 'number' && r.t.uFind === undefined, 'save timing shows one read (uRead), no per-row find');
  const mich = L.v.find(x => x[2] === 'Michelle' && x[14]);
  const r2 = call({ action: 'update', tab: 'Log', id: mich[14], values: { Planned: 'Yes' } });
  check(r2.ok === false && mich[15] !== 'Yes', "can't update someone else's row");
  const r3 = call({ action: 'deleteLog', id: mich[14] });
  check(rowOf(mich[14]) > 0, "can't delete someone else's row");
  const d0 = sheets.Days.getLastRow();
  call({ action: 'batch', jobs: [{ action: 'addLog', body: { entries: [{ date: ymd(day(3)), meal: 'Snacks', name: 'D1', qty: 1, unit: 'Each', cal: 1, id: 'DD1' }] } },
    { action: 'addLog', body: { entries: [{ date: ymd(day(3)), meal: 'Lunch', name: 'D2', qty: 1, unit: 'Each', cal: 1, id: 'DD2' }] } }] });
  check(sheets.Days.getLastRow() === d0 + 1, 'two adds for a new day in one batch make one Days row');
}
// one-call reads (Sheets advanced service) give the same data as per-tab reads
{
  const strip = o => JSON.parse(JSON.stringify(o, (k, v) => (k === 't' || k === 'stamp' || k === 'serverTime') ? undefined : v));
  const a1 = strip(call({ action: 'sync', full: true, from })), h1 = strip(call({ action: 'history', from: ymd(day(-365)), to: from }));
  ss.getId = () => 'SHEET';
  const toSerial = v => v instanceof CDate ? (Date.UTC(v.getFullYear(), v.getMonth(), v.getDate()) / 86400000 + 25569) : v;
  let calls = 0;
  ctx.Sheets = { Spreadsheets: { Values: { batchGet: (id, o) => { calls++; return { valueRanges: o.ranges.map(r => {
    const m = r.match(/^'(.+)'(?:!A:A)?$/), name = m[1].replace(/''/g, "'"), sh = sheets[name];
    if (!sh) throw new Error('no tab ' + name);
    const n = sh.getLastRow(), vals = sh.getDataRange().getValues().slice(0, n).map(row => { const out = row.map(toSerial); while (out.length && out[out.length - 1] === '') out.pop(); return out; });
    if (/!A:A$/.test(r)) return { values: [vals.map(x => x[0]).filter((x, i) => x !== undefined && x !== '' )] };
    return { values: vals };
  }) }; } } } };
  ctx.Sheets.Spreadsheets.Values.get = (id, range, o) => {
    const m = range.match(/^'(.+)'!A2:B(\d+)$/), sh = sheets[m[1]], n = +m[2];
    return { values: sh.v.slice(1, n).map(r => [toSerial(r[0]), r[1]]) };
  };
  calls = 0;
  const b1raw = call({ action: 'sync', full: true, from });
  check(calls === 2 && b1raw.t.oneCall === 1, `sync with the Sheets service: ${calls} calls (stamp + data)`);
  const b1 = strip(b1raw), d1 = strip(call({ action: 'history', from: ymd(day(-365)), to: from }));
  for (const k of ['log', 'exercise', 'days', 'foods', 'meals', 'profile', 'body', 'plan', 'extras']) check(JSON.stringify(b1[k]) === JSON.stringify(a1[k]), `one call matches per-tab reads: ${k}` + (JSON.stringify(b1[k]) === JSON.stringify(a1[k]) ? '' : `\n   ${JSON.stringify(a1[k]).slice(0, 300)}\n   ${JSON.stringify(b1[k]).slice(0, 300)}`));
  for (const k of ['log', 'exercise', 'days', 'servings']) check(JSON.stringify(d1[k]) === JSON.stringify(h1[k]), `history one call matches: ${k}`);
  {
    const d0 = sheets.Days.getLastRow();
    call({ action: 'addLog', entries: [{ date: ymd(day(-1)), meal: 'Snacks', name: 'S1', qty: 1, unit: 'Each', cal: 1, id: 'SV1' }] });
    check(sheets.Days.getLastRow() === d0, 'Sheets service: an existing day is found (no new Days row)');
    call({ action: 'addLog', entries: [{ date: ymd(day(9)), meal: 'Snacks', name: 'S2', qty: 1, unit: 'Each', cal: 1, id: 'SV2' }] });
    call({ action: 'addLog', entries: [{ date: ymd(day(9)), meal: 'Lunch', name: 'S3', qty: 1, unit: 'Each', cal: 1, id: 'SV3' }] });
    check(sheets.Days.getLastRow() === d0 + 1, 'Sheets service: a new day gets one Days row');
  }
  const s1 = call({ action: 'sync', full: true, from }).stamp;
  check(call({ action: 'sync', stamp: s1, from }).same === true, 'stamp from one call is stable');
  sheets.Log.v.push([day(0), '', 'Josh', 'F1', 'Lunch', 'Oatmeal', 1, 'Serving', 150, 5, 4, 27, 3, 'No', 'LY', '']);
  check(!call({ action: 'sync', stamp: s1, from }).same, 'stamp from one call sees a new row');
  delete ctx.Sheets;
}
// Health Auto Export distance -> Exercise 'Distance (mi)', shown in sync; fills older watch rows once
{
  props.HAE_KEYS = JSON.stringify({ hJ: { p: 'Josh', t: 'x' } });
  const d = ymd(day(0)), w = (hm, mins, dist, name) => ({ name: name || 'Outdoor Cycle', start: `${d} ${hm}:00 -0500`, end: `${d} ${hm.slice(0, 2)}:${pad(+hm.slice(3) + mins)}:00 -0500`, duration: mins * 60, activeEnergyBurned: { qty: 200 + mins, units: 'kcal' }, distance: dist });
  sheets.Exercise.v.push([day(0), 'Josh', 'Bicycling', 20, 120, 'Apple Watch', 'AW-' + d.replace(/-/g, '') + '0600', 'No', '']);
  const r1 = ctx.handle_({ action: 'haeWorkouts', key: 'hJ', hae: { data: { workouts: [w('07:01', 30, { qty: 8.456, units: 'mi' }), w('08:01', 20, { qty: 10, units: 'km' }), w('09:01', 15, null, 'Outdoor Walk'), w('06:00', 20, { qty: 5.2, units: 'mi' })] } } });
  const E = sheets.Exercise.v, h = E[0], c = h.indexOf('Distance (mi)'), row = id => E.find(x => x[6] === id);
  const id = hm => 'AW-' + d.replace(/-/g, '') + hm;
  check(r1.ok && r1.added === 3 && c > 0, `HAE adds workouts and a Distance (mi) column (${JSON.stringify(r1)})`);
  check(row(id('0701'))[c] === 8.46 && row(id('0801'))[c] === 6.21 && !row(id('0901'))[c], 'distance in miles (km converted, walk without distance blank)');
  check(row(id('0600'))[c] === 5.2, 'older watch row gets its distance filled');
  const r2 = ctx.handle_({ action: 'haeWorkouts', key: 'hJ', hae: { data: { workouts: [w('07:01', 30, { qty: 9, units: 'mi' })] } } });
  check(r2.added === 0 && row(id('0701'))[c] === 8.46, 'repeat send keeps the stored distance');
  const sx = call({ action: 'sync', full: true, from });
  const ex = sx.exercise.find(x => x.id === id('0701'));
  check(ex && ex.mi === 8.46 && !sx.exercise.find(x => x.id === id('0901')).mi, 'sync sends mi');
}
// archive
const cutoff = ymd(new Date(new Date().getFullYear(), new Date().getMonth() - 12, 1));
const before = sheets.Log.v.slice(1), oldN = before.filter(x => x[0] instanceof CDate && ymd(x[0]) < cutoff).length;
const eaten450 = sheets.Days.getRange(2, 4).getValue();
ctx.setupArchive();
check(triggers.includes('archiveLog'), 'setupArchive adds the monthly trigger');
const after = sheets.Log.v.slice(1), arch = sheets['Log Archive'].v;
check(after.every(x => !(x[0] instanceof CDate) || ymd(x[0]) >= cutoff) && after.length === before.length - oldN, `Log keeps ${after.length} rows from ${cutoff} on`);
check(arch.length === oldN + 1 && arch[0].join() === LOGH.join() && arch.slice(1).every(x => ymd(x[0]) < cutoff), `Log Archive has the ${oldN} older rows with the same header`);
check(after.some(x => x[14] === 'LX') && after.some(x => x[14] === 'LB1'), 'recent rows untouched');
check(sheets.Days.getRange(2, 4).getFormulas()[0][0] === '' && sheets.Days.getRange(2, 4).getValue() === eaten450 && eaten450 === 150, `Days food total frozen for archived dates (${eaten450})`);
check(/^=SUMIFS/.test(sheets.Days.getRange(4, 4).getFormulas()[0][0]), 'Days formulas kept for recent dates');
check(ctx.archiveLog() === 0, 'second run moves nothing');
console.log(fails ? `FAILS: ${fails}` : 'ALL PASS');
