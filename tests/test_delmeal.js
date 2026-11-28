// jsdom test: Delete meal button + "Are you sure?" pop-up. Usage: node tests/test_delmeal.js <repo> (needs jsdom on NODE_PATH)
// Used where a Playwright browser can't be downloaded; drives the real click handlers with the API stubbed.
const fs = require('fs'), path = require('path');
const { JSDOM } = require('jsdom');
const REPO = process.argv[2] || path.join(__dirname, '..');
const API = 'https://script.google.com/macros/s/AKfycbx1Z0lkyHaiQ8n0kCC9TMqATaGZDWtippwscqGsdmSHhXTvDwDencxqDCjdFlsaqbp5Ug/exec';
const pad = n => String(n).padStart(2, '0');
const nyToday = () => { const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()); return p; };
const D = n => { const d = new Date(nyToday() + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const FOODS = [['F1', 'Oatmeal', 150], ['F2', 'Turkey Sandwich', 350], ['F3', 'Apple', 95], ['F4', 'Chips', 160], ['F5', 'Pizza slice', 285], ['F6', 'Side Salad', 150]];
const fb = Object.fromEntries(FOODS.map(f => [f[0], f]));
const e = (id, fid, meal, date, qty = 1) => ({ id, date, time: '', food: fid, meal, name: fb[fid][1], qty, unit: 'Each', cal: fb[fid][2] * qty, pro: 1, fib: 1, carb: 1, fat: 1, est: false });
function boot(person) {
  const log = [
    e('L1', 'F1', 'Breakfast', D(0)), { ...e('', 'F3', 'Breakfast', D(0)), id: '' },             // legacy row with no EntryID
    e('L2', 'F2', 'Lunch', D(0)), e('L3', 'F3', 'Lunch', D(0)), e('L4', 'F4', 'Lunch', D(0)),
    e('L5', 'F5', 'Dinner', D(0), 2), e('L6', 'F6', 'Dinner', D(0)),
    e('L7', 'F5', 'Dinner', D(1), 2), e('L8', 'F6', 'Dinner', D(1)), e('L9', 'F2', 'Lunch', D(1)),
    e('L10', 'F2', 'Lunch', D(-1)),
  ];
  return { ok: true, person, profile: { Person: person, Birthday: '1975-06-01', Sex: 'Male', 'Height (in)': 70, 'Activity level': 'Sedentary', 'Weekly goal (lb/week)': -0.5,
    'Manual adjustment (cal)': -300, 'Meal slots': 'Early Snacks, Breakfast, Lunch, Dinner, Snacks', 'Track water': 'No', 'Show target first': 'No' },
    foods: FOODS.map(f => ({ id: f[0], name: f[1], brand: '', unit: 'Each', per: 1, cal: f[2], pro: 1, fib: 1, carb: 1, fat: 1, barcode: '', est: false })),
    meals: [], log, exercise: [], days: [], body: [{ date: D(-2), weight: 210, fatPct: 25, fatLb: 52 }], plan: [], serverTime: new Date().toISOString() };
}
let fails = 0; const check = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fails++; };
const wait = ms => new Promise(r => setTimeout(r, ms));

async function page(person) {
  const calls = [];
  const dom = new JSDOM(`<!DOCTYPE html><html><head></head><body><div id="app"></div></body></html>`,
    { url: `https://joshdouglasfl-byte.github.io/food-log/${person.toLowerCase()}/#k=test`, runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window, errs = [];
  w.addEventListener('error', ev => errs.push(String(ev.error || ev.message)));
  w.FL_PERSON = person; w.matchMedia = () => ({ matches: false, addListener() {}, addEventListener() {} }); w.scrollTo = () => {};
  w.fetch = async (url, opt = {}) => {
    const ok = b => ({ ok: true, json: async () => b });
    if (String(url).includes('version.json')) return ok(JSON.parse(fs.readFileSync(path.join(REPO, 'version.json'))));
    if (String(url).includes('changelog.json')) return ok(JSON.parse(fs.readFileSync(path.join(REPO, 'changelog.json'))));
    if (!String(url).startsWith(API)) throw new Error('unexpected fetch ' + url);
    const b = JSON.parse(opt.body || '{}');
    if (b.action === 'bootstrap') return ok(boot(person));
    calls.push(b);
    return ok({ ok: true, rows: [] });
  };
  w.eval(fs.readFileSync(path.join(REPO, 'config.js'), 'utf8'));
  w.eval(fs.readFileSync(path.join(REPO, 'app.js'), 'utf8'));
  await wait(400);
  return { w, d: w.document, calls, errs };
}
const slotCard = (d, slot) => [...d.querySelectorAll('section.card')].find(s => (s.querySelector('h2') || {}).firstChild && s.querySelector('h2').firstChild.textContent.trim() === slot);
const names = (d, slot) => { const c = slotCard(d, slot); return c ? [...c.querySelectorAll('.entry .nm > div')].map(x => x.textContent.replace('🕒 ', '').trim()) : []; };
const stored = w => JSON.parse(w.localStorage.getItem(Object.keys(w.localStorage).find(k => k.endsWith('data')))).log;

(async () => {
  for (const person of ['Josh', 'Michelle']) {
    const { w, d, calls, errs } = await page(person), T = `${person}`;
    check(!!d.querySelector('nav.tabs'), `${T}: app loaded`);
    // button sits next to Add food, only on meals that have items
    for (const slot of ['Breakfast', 'Lunch', 'Dinner']) {
      const btns = slotCard(d, slot).querySelector('.meal-btns');
      check(btns && btns.children[0].matches('[data-addslot]') && btns.children[1] && btns.children[1].matches(`[data-delmeal="${slot}"]`) && btns.children[1].textContent === 'Delete meal', `${T}: ${slot} has Delete meal right after Add food`);
    }
    check(!slotCard(d, 'Snacks').querySelector('[data-delmeal]'), `${T}: empty Snacks has no Delete meal`);
    // Cancel does nothing
    slotCard(d, 'Lunch').querySelector('[data-delmeal]').click(); await wait(50);
    const sheet = d.querySelector('#overlay .sheet');
    check(sheet && sheet.textContent.includes('This will delete the entire meal. Are you sure?'), `${T}: pop-up asks "This will delete the entire meal. Are you sure?"`);
    check(sheet && /3 items · 605 cal · Lunch · Today/.test(sheet.textContent), `${T}: pop-up says 3 items, 605 cal (${sheet && sheet.querySelector('.sub').textContent})`);
    d.querySelector('[data-m="close"].btn').click(); await wait(50);
    check(!d.querySelector('#overlay'), `${T}: Cancel closes the pop-up`);
    check(names(d, 'Lunch').length === 3 && !calls.some(c => c.action === 'deleteLog'), `${T}: Cancel deleted nothing`);
    // Yes deletes the whole meal, only that meal and day
    const before = stored(w).length;
    slotCard(d, 'Lunch').querySelector('[data-delmeal]').click(); await wait(50);
    d.querySelector('[data-m="delmealgo"]').click(); await wait(300);
    check(names(d, 'Lunch').length === 0, `${T}: Lunch is empty after Yes`);
    check(!slotCard(d, 'Lunch').querySelector('[data-delmeal]'), `${T}: Delete meal hides once the meal is empty`);
    const dels = calls.filter(c => c.action === 'deleteLog').map(c => c.id).sort();
    check(JSON.stringify(dels) === JSON.stringify(['L2', 'L3', 'L4']), `${T}: deleteLog sent for exactly L2, L3, L4 (${dels})`);
    check(calls.filter(c => c.action === 'deleteLog').every(c => c.person === person), `${T}: deletes carry ${person}'s page`);
    const left = stored(w);
    check(left.length === before - 3 && ['L1', 'L5', 'L6', 'L7', 'L8', 'L9', 'L10'].every(id => left.some(l => l.id === id)), `${T}: other meals and days untouched`);
    check(names(d, 'Dinner').length === 2 && names(d, 'Breakfast').length === 2, `${T}: Dinner and Breakfast still showing`);
    check(d.querySelector('#toast') && /Deleted Lunch \(3 items\)/.test(d.querySelector('#toast').textContent), `${T}: toast confirms with Undo`);
    // Undo puts the items back
    d.querySelector('#toast .toast-btn').click(); await wait(300);
    check(names(d, 'Lunch').sort().join() === 'Apple,Chips,Turkey Sandwich', `${T}: Undo restores the 3 items (${names(d, 'Lunch')})`);
    const add = calls.filter(c => c.action === 'addLog').pop();
    check(add && add.entries.length === 3 && add.entries.every(x => x.meal === 'Lunch' && x.date === D(0)), `${T}: Undo re-adds them to today's Lunch`);
    // a legacy row with no EntryID stays and the pop-up says so
    slotCard(d, 'Breakfast').querySelector('[data-delmeal]').click(); await wait(50);
    check(/1 older item from Lose It! can't be deleted here/.test(d.querySelector('#overlay .sheet').textContent), `${T}: pop-up notes the older item that stays`);
    d.querySelector('[data-m="delmealgo"]').click(); await wait(300);
    check(names(d, 'Breakfast').join() === 'Apple', `${T}: only the deletable Breakfast item went`);
    // a future planned meal
    d.querySelector('[data-act="next"]').click(); await wait(100);
    check(names(d, 'Dinner').length === 2, `${T}: tomorrow's planned Dinner shows 2 items`);
    const n0 = calls.filter(c => c.action === 'deleteLog').length;
    slotCard(d, 'Dinner').querySelector('[data-delmeal]').click(); await wait(50);
    check(/Tomorrow|Sun|Mon|Tue|Wed|Thu|Fri|Sat/.test(d.querySelector('#overlay .sheet .sub').textContent), `${T}: pop-up names tomorrow (${d.querySelector('#overlay .sheet .sub').textContent})`);
    d.querySelector('[data-m="delmealgo"]').click(); await wait(300);
    const dels2 = calls.filter(c => c.action === 'deleteLog').slice(n0).map(c => c.id).sort();
    check(JSON.stringify(dels2) === '["L7","L8"]', `${T}: tomorrow's Dinner L7, L8 deleted (${dels2})`);
    check(names(d, 'Lunch').length === 1 && stored(w).some(l => l.id === 'L5'), `${T}: tomorrow's Lunch and today's Dinner kept`);
    check(!errs.length, `${T}: no page errors ${errs.join(' | ')}`);
    w.close();
  }
  console.log(fails ? `${fails} FAILED` : 'ALL PASSED'); process.exit(fails ? 1 : 0);
})();
