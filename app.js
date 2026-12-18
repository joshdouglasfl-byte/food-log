/* Food Log — lightweight calorie log. Data lives in the Food_Log Google Sheet via Apps Script. */
(() => {
  'use strict';
  const PERSON = window.FL_PERSON;
  const CFG = window.FL_CONFIG || {};
  const ALL_SLOTS = ['Early Snacks', 'Breakfast', 'Lunch', 'Dinner', 'Snacks'];
  const LS = k => `fl-${PERSON}-${k}`;
  const $ = s => document.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const r0 = n => Math.round(Number(n) || 0);
  const r1 = n => Math.round((Number(n) || 0) * 10) / 10;
  const fmt = n => r0(n).toLocaleString();

  // ---------- dates ----------
  const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const parse = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
  const addDays = (s, n) => { const d = parse(s); d.setDate(d.getDate() + n); return ymd(d); };
  const today = () => ymd(new Date());
  const isWeekend = s => [0, 6].includes(parse(s).getDay());
  const daysBetween = (a, b) => Math.round((parse(b) - parse(a)) / 864e5);
  const nowHM = () => { const d = new Date(); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const dayLabel = s => {
    const t = today();
    if (s === t) return 'Today'; if (s === addDays(t, -1)) return 'Yesterday'; if (s === addDays(t, 1)) return 'Tomorrow';
    return parse(s).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  };

  // ---------- storage ----------
  const load = (k, d) => { try { const v = localStorage.getItem(LS(k)); return v ? JSON.parse(v) : d; } catch (e) { return d; } };
  const save = (k, v) => { try { localStorage.setItem(LS(k), JSON.stringify(v)); } catch (e) {} };

  // API key: from the setup link's #k=... (a fragment never leaves the device: not sent to GitHub Pages, not in referrers),
  // then remembered on this device. Old ?k= links still work once and are rewritten to #k=.
  (() => {
    const u = new URL(location.href);
    const fromHash = new URLSearchParams(u.hash.slice(1)).get('k'), fromQuery = u.searchParams.get('k');
    const k = fromHash || fromQuery; if (!k) return;
    save('key', k);
    const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
    u.searchParams.delete('k');
    // in Safari keep #k= so Add to Home Screen carries it; on the Home Screen app drop it from the address
    u.hash = standalone ? '' : 'k=' + encodeURIComponent(k);
    try { history.replaceState(null, '', u.pathname + u.search + u.hash); } catch (e) {}
  })();

  const state = {
    data: load('data', null), queue: load('queue', []), view: 'day', date: today(),
    weekOf: today(), syncing: false, error: '', modal: null, macro: null, planScope: 'next'
  };
  const uid = p => p + Math.random().toString(36).slice(2, 10);

  // ---------- API ----------
  async function api(action, body = {}, ms = 30000) {
    if (!CFG.API_URL) throw new Error('API_URL not set in config.js');
    const payload = { action, key: load('key', ''), person: PERSON, ...body };
    const data = JSON.stringify(payload);
    // keepalive lets a save finish if the phone is locked right after logging (iOS suspends the page);
    // the timeout stops a request frozen by suspension from blocking the queue forever
    const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), ms);
    inflight.add(ctl);
    let j;
    try {
      const res = await fetch(CFG.API_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: data, signal: ctl.signal, keepalive: data.length < 60000 });
      j = await res.json();
    } finally { clearTimeout(tm); inflight.delete(ctl); }
    if (!j.ok) throw new Error(j.error || 'request failed');
    return j;
  }
  // editGen goes up on every local change and every save that lands. A background read that saw it change while in
  // flight may hold the sheet as it was before that change, so it is dropped instead of undoing the change on screen.
  let editGen = 0, staleRetry = null;
  // requests in flight; iOS freezes them when the app goes to the background, so they are cancelled and resent on return
  const inflight = new Set();
  const NET_ERR = /fetch|network|load failed|abort|timed out|offline/i;
  const readStale = g => g !== editGen || state.queue.length > 0;
  // saves wait a moment (SAVE_WAIT) so a burst of taps goes out as one batch; hiding the app or a sync sends them at once
  const SAVE_WAIT = 2000;
  let saveT = null;
  function enqueue(action, body, opt) { editGen++; state.queue.push({ action, body, qid: uid('q'), ...(opt && opt.optional ? { optional: true } : {}) }); save('queue', state.queue);
    clearTimeout(saveT); saveT = setTimeout(flush, SAVE_WAIT); renderSync(); }
  let flushP = null;
  function flush() {
    clearTimeout(saveT);
    if (state.syncing) return flushP;
    if (!state.queue.length) return Promise.resolve();
    flushP = flushNow(); return flushP;
  }
  // the sheet script's API level: 2 = sync/history/batch available (learned from bootstrap or sync replies)
  let apiVer = load('apiVer', 0);
  const setApi = v => { if (v !== apiVer) { apiVer = v; save('apiVer', v); } };
  const UNKNOWN = /unknown action/i;
  let lastFlush = null;
  // a refused save: retry up to 3 times (then set it aside); optional jobs are set aside at once. true = keep going
  function jobFailed(job, msg) {
    job.tries = (job.tries || 0) + 1;
    // optional jobs (e.g. one that needs a newer sheet script) are set aside quietly on a server refusal
    if (job.tries < 3 && !job.optional) { save('queue', state.queue); return false; }
    const failed = load('failed', []); failed.push({ ...job, error: msg, at: new Date().toISOString() }); save('failed', failed.slice(-20));
    state.queue.shift(); save('queue', state.queue); return true;
  }
  function jobDone(job, j) {
    if (job.action === 'addFood' && j && j.id && job.body.food.tempId) swapFoodId(job.body.food.tempId, j.id);
    state.queue.shift(); save('queue', state.queue); editGen++;
  }
  async function flushNow() {
    state.syncing = true; renderSync();
    const st = { t0: performance.now(), jobs: 0, reqs: 0, err: '', srv: null };
    // the script's own timing per request (auth, lock, each step), summed over this pass
    const addSrv = t => { if (!t) return; st.srv = st.srv || {}; for (const k in t) st.srv[k] = (st.srv[k] || 0) + (Number(t[k]) || 0); };
    try {
      while (state.queue.length) {
        // newer sheet script: send waiting saves together (up to 25; a new food ends a batch so later saves get its real id)
        if (apiVer >= 2 && state.queue.length > 1) {
          const jobs = [];
          for (const q of state.queue) { jobs.push(q); if (q.action === 'addFood' || jobs.length >= 25) break; }
          if (jobs.length > 1) {
            let j;
            try { st.reqs++; j = await api('batch', { jobs: jobs.map(q => ({ action: q.action, body: q.body })) }, 45000); addSrv(j.t); }
            catch (err) {
              const msg = String(err.message || err);
              if (UNKNOWN.test(msg)) { setApi(0); continue; }   // script rolled back: one at a time again
              throw err;
            }
            let stop = false;
            for (const r of j.results) {
              const job = state.queue[0];
              if (r && r.ok) { jobDone(job, r); st.jobs++; }
              else if (!jobFailed(job, String((r && r.error) || 'request failed'))) { stop = true; throw new Error(String((r && r.error) || 'request failed')); }
            }
            if (!stop) continue;
          }
        }
        const job = state.queue[0];
        let j;
        try { st.reqs++; j = await api(job.action, job.body); addSrv(j && j.t); }
        catch (err) {
          const msg = String(err.message || err);
          // network trouble: stop and retry later; a server refusal: retry 3 times, then set the job aside
          if (NET_ERR.test(msg)) throw err;
          if (!jobFailed(job, msg)) throw err;
          continue;
        }
        jobDone(job, j); st.jobs++;
      }
      state.error = '';
    } catch (e) { state.error = String(e.message || e); st.err = state.error; }
    state.syncing = false; renderSync();
    lastFlush = { ms: Math.round(performance.now() - st.t0), jobs: st.jobs, reqs: st.reqs, err: st.err };
    // a save on its own (not part of a sync) gets its own timing row
    if (!state.fetching && st.reqs) logSync({ why: 'save', kind: 'save', save: lastFlush.ms, total: lastFlush.ms, sent: st.jobs, reqs: st.reqs, result: st.err || 'ok', ...(st.srv ? { srv: st.srv } : {}) });
    // anything still waiting (network blip, timeout) is retried shortly instead of waiting for the next app open
    clearTimeout(retryT); if (state.queue.length && !document.hidden) retryT = setTimeout(flush, 15000);
  }
  let retryT = null;
  function swapFoodId(tmp, real) {
    const d = state.data;
    d.foods.forEach(f => { if (f.id === tmp) f.id = real; });
    d.log.forEach(l => { if (l.food === tmp) l.food = real; });
    state.queue.forEach(q => (q.body.entries || []).forEach(e => { if (e.food === tmp) e.food = real; }));
    state.queue.forEach(q => { if (q.body.entry && q.body.entry.food === tmp) q.body.entry.food = real; });
    state.queue.forEach(q => (q.body.rows || []).forEach(r => { if (r.FoodID === tmp) r.FoodID = real; }));
    state.queue.forEach(q => { if (q.action === 'update' && q.body.tab === 'Foods' && q.body.id === tmp) q.body.id = real; });
    state.queue.forEach(q => { if (q.action === 'updateWhere' && q.body.match && q.body.match.FoodID === tmp) q.body.match.FoodID = real; });
    (d.servings || []).forEach(x => { if (x.food === tmp) x.food = real; });
    if (state.modal && state.modal.food === tmp) state.modal.food = real;
    persist();
  }
  // first day of last month: with the newer script a sync sends Log/Exercise from here on; older history comes once a day
  const winFrom = () => { const d = new Date(); return ymd(new Date(d.getFullYear(), d.getMonth() - 1, 1)); };
  const FULL_EVERY = 10 * 60000;   // a background check still does a full pull this often (catches in-place edits)
  // Planned / Estimate flags as the sheet has them (sync/history/new bootstrap rows carry pl, es)
  function applyFlags(log, exercise) {
    const t = today();
    log.forEach(l => { if (!('pl' in l)) return;
      if (l.id) { if (l.date >= t) l.planned = l.pl === 'Yes'; else if (l.pl === 'Yes' || l.pl === 'No') l.planned = l.pl === 'Yes'; }
      delete l.pl; });
    exercise.forEach(e => { if (!('pl' in e)) return;
      if (e.id) { if (e.pl === 'Yes' || e.pl === 'No') e.planned = e.pl === 'Yes'; e.est = e.es === 'Yes'; }
      delete e.pl; delete e.es; });
  }
  async function refresh(manual, why) {
    why = manual ? 'manual' : (why || 'auto');
    const rec = { why, kind: 'full', script: apiVer >= 2 ? 'new' : 'old', save: 0, down: 0, extras: 0, sent: 0, reqs: 0 };
    const t0 = performance.now();
    let extrasP = null, logged = false;
    state.fetching = (state.fetching || 0) + 1; renderSync();
    try {
      const q0 = state.queue.length;
      await flush();
      if (q0 && lastFlush) { rec.save = lastFlush.ms; rec.sent = lastFlush.jobs; rec.reqs += lastFlush.reqs; }
      const gen = editGen;
      const td = performance.now();
      let j;
      const check = why === 'auto' && apiVer >= 2 && state.data && load('stamp', '') && Date.now() - load('lastFull', 0) < FULL_EVERY;
      try {
        rec.reqs++;
        // POST so the key never sits in a request URL
        j = apiVer >= 2 ? await api('sync', { stamp: check ? load('stamp', '') : '', full: !check, from: winFrom() }, 45000)
                        : await api('bootstrap', {}, 45000);
      } catch (err) {
        if (apiVer >= 2 && UNKNOWN.test(String(err.message || err))) { setApi(0); rec.script = 'old'; rec.reqs++; j = await api('bootstrap', {}, 45000); }
        else throw err;
      }
      rec.down = Math.round(performance.now() - td);
      if (j.t) rec.srv = j.t;   // the script's own timing per section
      if (j.person && j.person !== PERSON) throw new Error(`this page's key belongs to ${j.person}; open ${PERSON}'s own setup link`);
      if ((j.api || 0) >= 2) setApi(j.api);
      if (j.stamp) save('stamp', j.stamp);
      const winStart = j.from;
      if (j.same) {   // nothing changed since the last pull
        rec.kind = 'check';
        if (!state.queue.length) save('lastSync', new Date().toISOString());
        state.error = state.queue.length ? state.error : '';
        renderSync();
        if (manual) { toast('Synced ✓'); if (apiVer >= 2) loadServings(); }   // servings aren't part of the change check
        return;
      }
      const stale = state.data && readStale(gen);
      if (stale && !state.queue.length && !staleRetry) staleRetry = setTimeout(() => { staleRetry = null; refresh(false, 'retry'); }, 4000);
      if (!stale && !state.queue.length) {
        const prev = state.data || {};
        const flagged = (j.log || []).some(l => 'pl' in l) || (j.exercise || []).some(e => 'pl' in e);
        if (j.from) {   // only last month on: keep the older history already on this device
          j.log = (prev.log || []).filter(l => l.date < j.from).concat(j.log);
          j.exercise = (prev.exercise || []).filter(e => e.date < j.from).concat(j.exercise);
          j.days = (prev.days || []).filter(d => d.date < j.from).concat(j.days || []);
        }
        applyFlags(j.log, j.exercise);
        // carry over what the background loads add, so a refresh doesn't make screens flicker
        j.servings = prev.servings; j.bodyAll = prev.bodyAll;
        if (!flagged) {
          const planned = new Map((prev.log || []).filter(l => l.id && l.planned !== undefined).map(l => [l.id, l.planned]));
          j.log.forEach(l => { if (planned.has(l.id)) l.planned = planned.get(l.id); });
          const exFlags = new Map((prev.exercise || []).filter(e => e.id).map(e => [e.id, e]));
          j.exercise.forEach(e => { const o = exFlags.get(e.id); if (o) { if (o.planned !== undefined) e.planned = o.planned; if (o.est) e.est = true; } });
        }
        j.exLib = prev.exLib; j.dayPlans = prev.dayPlans; j.coach = prev.coach;
        const ex = j.extras; delete j.extras; delete j.from; delete j.stamp;
        state.data = j;
        if (ex) {   // newer script: everything came in this one reply
          if (ex.exLib) applyExLib(ex.exLib);
          if (ex.coach) applyCoach(ex.coach);
          if (ex.servings) applyServings(ex.servings);
          if (ex.body) applyBody(ex.body);
        }
        persist(); state.error = ''; syncBudgets();
        if (apiVer >= 2) save('lastFull', Date.now());
      } // don't overwrite unsynced local changes, or ones saved while this read was in flight
      state.error = state.queue.length ? state.error : '';
      if (!state.queue.length) save('lastSync', new Date().toISOString());
      if (!state.modal) bgRender(); else renderSync();
      if (manual) toast(state.queue.length ? `Synced, ${state.queue.length} change${state.queue.length === 1 ? '' : 's'} still waiting` : 'Synced ✓');
      if (apiVer >= 2) {
        loadServings();   // serving edits (here, on another device or in the sheet) show on the next sync
        if (!winStart) save('histDay', today());   // a bootstrap reply already held the whole year
        else if (load('histDay', '') !== today()) loadHistory(winStart);
      }
      else {
        const te = performance.now(); rec.reqs += 6;
        extrasP = Promise.allSettled([loadPlanned(), loadExFlags(), loadExLib(), loadBody(), loadServings(), loadCoach()])
          .then(() => { rec.extras = Math.round(performance.now() - te); });
      }
    } catch (e) { rec.result = String(e.message || e); state.error = rec.result; if (state.data) { if (manual && !state.modal) bgRender(); else renderSync(); } else render(); if (manual) toast(`Sync failed: ${state.error}`); }
    finally {
      state.fetching = Math.max(0, (state.fetching || 1) - 1); renderSync();
      rec.result = rec.result || 'ok';
      const fin = () => { rec.total = Math.round(performance.now() - t0); logSync(rec); };
      if (extrasP) extrasP.then(fin); else fin();
    }
  }
  // Older Log/Exercise history (a year back to the start of last month), fetched once a day and kept on this device
  let histBusy = false;
  async function loadHistory(to) {
    if (histBusy) return; histBusy = true;
    try {
      const from = addDays(today(), -365);
      const j = await api('history', { from, to }, 45000);
      applyFlags(j.log, j.exercise);
      state.data.log = j.log.concat(state.data.log.filter(l => l.date >= to));
      state.data.exercise = j.exercise.concat(state.data.exercise.filter(e => e.date >= to));
      // Days: keep the older years already here (streaks and badges look further back than a year)
      if (j.days) { const d = state.data.days || []; state.data.days = d.filter(x => x.date < from).concat(j.days, d.filter(x => x.date >= to)); }
      if (j.servings) applyServings(j.servings);
      persist(); save('histDay', today()); bgRender();
    } catch (e) {} finally { histBusy = false; }
  }

  // ---------- sync timing log ----------
  // Every sync is timed on this device and sent to the Sync Log tab in batches (once the sheet script allows it;
  // until then they wait here, newest 1000 kept). Josh's Claude reads the tab to see whether syncing gets slower.
  const device = () => /iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1) ? 'iPad'
    : /iPhone/.test(navigator.userAgent) ? 'iPhone' : 'Other';
  let syncUp = false;
  function logSync(rec) {
    const d = new Date(), buf = load('syncTimes', []);
    buf.push({ id: uid('S'), date: ymd(d), time: d.toTimeString().slice(0, 8), dev: device(), ...rec });
    save('syncTimes', buf.slice(-1000));
    if (apiVer >= 2 && (buf.length >= 10 || /open|resume|manual/.test(rec.why))) uploadSyncTimes();
  }
  async function uploadSyncTimes() {
    if (syncUp) return; syncUp = true;
    try {
      const buf = load('syncTimes', []).slice(0, 200); if (!buf.length) return;
      const rows = buf.map(r => ({ EntryID: r.id, Date: r.date, Time: r.time, Person: PERSON, Device: r.dev, Trigger: r.why, Kind: r.kind, Script: r.script || '',
        'Save ms': r.save || 0, 'Download ms': r.down || 0, 'Extras ms': r.extras || 0, 'Total ms': r.total || 0, 'Changes sent': r.sent || 0, Requests: r.reqs || 0, Result: String(r.result || 'ok').slice(0, 200),
        'Server ms': r.srv ? r.srv.total || 0 : '', 'Server parts': r.srv ? Object.entries(r.srv).filter(([k]) => k !== 'total').map(([k, v]) => `${k} ${v}`).join(', ') : '' }));
      await api('append', { tab: 'Sync Log', headers: Object.keys(rows[0]), rows }, 45000);
      const sent = new Set(buf.map(r => r.id));
      save('syncTimes', load('syncTimes', []).filter(r => !sent.has(r.id)));
    } catch (e) {} finally { syncUp = false; }
  }
  const persist = () => { save('data', state.data); idx = null; };
  // Redraws from background loads wait while a picker or text box is in use: redrawing the page under an open
  // iPhone picker (weekly goal, adjustment) closes it. They run when that control loses focus, and never under a sheet.
  let bgPending = false;
  function bgRender() {
    if (state.modal) return;
    const a = document.activeElement;
    if (a && /^(SELECT|INPUT|TEXTAREA)$/.test(a.tagName) && a.closest('#app')) {
      if (!bgPending) { bgPending = true; a.addEventListener('blur', () => { bgPending = false; setTimeout(() => { if (!state.modal) render(); }, 0); }, { once: true }); }
      return;
    }
    render();
  }
  // Exercise Planned/Estimate flags live in the Exercise tab; read the last 30 days and later
  async function loadExFlags() {
    try {
      const gen = editGen;
      const j = await api('read', { tab: 'Exercise', person: PERSON, since: addDays(today(), -30) });
      if (readStale(gen)) return;
      const by = new Map(j.rows.filter(r => r.EntryID).map(r => [r.EntryID, r]));
      state.data.exercise.forEach(e => { const r = e.id && by.get(e.id); if (!r) return;
        if (r.Planned === 'Yes' || r.Planned === 'No') e.planned = r.Planned === 'Yes';
        e.est = r.Estimate === 'Yes'; });
      persist(); bgRender();
    } catch (e) {}
  }
  // Shared library of regular exercises (Exercises tab), with a cal/min rate per person
  async function loadExLib() {
    try {
      applyExLib((await api('read', { tab: 'Exercises' })).rows);
    } catch (e) {}
  }
  function applyExLib(rows) {
    state.data.exLib = rows.filter(r => r.Activity).map(r => ({ id: r.ExerciseID, name: String(r.Activity).trim(), rate: Number(r[PERSON + ' cal/min']) || null }));
    persist(); if (state.modal && state.modal.type === 'ex' && !state.modal.entry && !state.modal.name) renderModal();
  }
  // Planned flags live in the Log tab's Planned column; read today and later via the generic read action
  async function loadPlanned() {
    try {
      const gen = editGen;
      const j = await api('read', { tab: 'Log', since: today() });
      if (readStale(gen)) return;
      const flag = new Map(j.rows.filter(r => r.EntryID).map(r => [r.EntryID, r.Planned === 'Yes']));
      state.data.log.forEach(l => { if (l.id && flag.has(l.id)) l.planned = flag.get(l.id); });
      persist(); bgRender();
    } catch (e) {}
  }
  // Notes from the person's dietitian (Coach Notes tab, written by Claude); Status Read once acknowledged
  async function loadCoach() {
    try {
      const gen = editGen;
      const j = await api('read', { tab: 'Coach Notes', person: PERSON, limit: 30 });
      if (readStale(gen)) return;
      applyCoach(j.rows); persist(); bgRender();
    } catch (e) {}
  }
  function applyCoach(rows) {
    state.data.coach = rows.filter(r => r.EntryID && r.Message).map(r => ({ id: String(r.EntryID), date: String(r.Date).slice(0, 10), time: String(r.Time || ''), from: String(r.From || 'Dietitian'), msg: String(r.Message), read: r.Status === 'Read' }));
  }
  const coachUnread = () => (state.data.coach || []).filter(n => !n.read);
  function coachCard() {
    const un = coachUnread(); if (!un.length || state.date !== today()) return '';
    return `<section class="card coach"><h2>💬 From your dietitian</h2>${un.slice(-3).map(n => `<div class="coach-note"><div class="coach-msg">${esc(n.msg)}</div>
      <div class="coach-foot"><small>${esc(shortDay(n.date))}</small><span><button class="link-btn" data-coachreply="1">Reply</button><button class="btn" data-coachread="${esc(n.id)}">Got it</button></span></div></div>`).join('')}</section>`;
  }
  function coachSheet() {
    const ns = (state.data.coach || []).slice().reverse();
    return head('Coach notes') + `<div class="sheet-body">${ns.length ? ns.map(n => `<div class="coach-note${n.read ? '' : ' unread'}"><div class="coach-msg">${esc(n.msg)}</div>
      <div class="coach-foot"><small>${n.read ? '' : '<b class="new-tag">New</b> '}${esc(n.from)} · ${esc(shortDay(n.date))}</small>${n.read ? '' : `<button class="btn" data-coachread="${esc(n.id)}">Got it</button>`}</div></div>`).join('') : '<div class="empty">No notes yet. Your dietitian\'s replies show up here.</div>'}
      <button class="btn big" data-m="coachreply">💬 Reply to my dietitian</button></div>`;
  }
  function coachRead(id) {
    const n = (state.data.coach || []).find(x => x.id === id); if (!n) return;
    n.read = true; persist(); enqueue('update', { tab: 'Coach Notes', id, values: { Status: 'Read' } }); render();
  }

  async function loadServings() {
    try {
      applyServings((await api('read', { tab: 'Servings' })).rows);
      persist(); bgRender();
    } catch (e) {}
  }
  function applyServings(all) {
    // every row is kept in sheet order: a later row for the same food + unit replaces an earlier one, and Grams 0 removes it (see servingsFor)
    const rows = all.filter(r => r.FoodID).map(r => ({ food: r.FoodID, unit: String(r.Unit || 'Serving'), grams: Number(r.Grams) || 0, id: r.EntryID, name: String(r.Name || '').trim() }));
    // keep servings added on this device that the sheet doesn't have yet (still queued, or the read raced the save);
    // otherwise a just-scanned food loses its Serving unit and 2 servings gets logged as 2 grams
    const have = new Set(rows.map(r => r.id)), queued = new Set(state.queue.flatMap(q => (q.body.rows || []).map(r => r.EntryID)));
    const keep = (state.data.servings || []).filter(x => x.local && !have.has(x.id) && (queued.has(x.id) || Date.now() - x.local < 30 * 60000));
    state.data.servings = rows.concat(keep);
  }
  async function loadBody() {
    try {
      applyBody((await api('read', { tab: 'Body' })).rows);
      persist(); if (state.view === 'settings') bgRender();
    } catch (e) {}
  }
  function applyBody(rows) {
    state.data.bodyAll = rows.filter(r => r.Date && r['Weight (lb)'] !== '').map(r => ({
      date: String(r.Date).slice(0, 10), weight: Number(r['Weight (lb)']) || null,
      fatPct: r['Body fat (%)'] === '' ? null : Number(r['Body fat (%)']), fatLb: r['Fat mass (lb)'] === '' ? null : Number(r['Fat mass (lb)']) }))
      .sort((a, b) => a.date < b.date ? -1 : 1);
  }
  const isPlanned = l => l.planned === true || (l.planned === undefined && l.date > today());
  // blank Planned: future rows and the dietitian's 'Lose It! plan' rows count as planned
  const isPlannedEx = e => e.planned === true || (e.planned === undefined && (e.date > today() || e.source === 'Lose It! plan'));
  // cal/min for an activity: his last 10 done entries with both minutes and calories, else the library rate
  function exRate(name) {
    const k = String(name || '').trim().toLowerCase(); if (!k) return null;
    const hist = state.data.exercise.filter(e => String(e.name).trim().toLowerCase() === k && e.min > 0 && e.cal > 0 && !e.est && !isPlannedEx(e))
      .sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0).slice(-10);
    if (hist.length) return { rate: hist.reduce((a, e) => a + e.cal, 0) / hist.reduce((a, e) => a + e.min, 0), from: `your last ${hist.length}` };
    const lib = (state.data.exLib || []).find(x => x.name.toLowerCase() === k);
    return lib && lib.rate ? { rate: lib.rate, from: 'library' } : null;
  }
  // activities to pick from: library plus anything in his history, most used lately first
  function exChoices() {
    const cnt = new Map(), last = new Map(), names = new Map();
    const add = n => { const k = String(n || '').trim().toLowerCase(); if (k && !names.has(k)) names.set(k, String(n).trim()); return k; };
    (state.data.exLib || []).forEach(x => add(x.name));
    state.data.exercise.forEach(e => { const k = add(e.name); if (!k) return; if (e.date >= addDays(today(), -90)) cnt.set(k, (cnt.get(k) || 0) + 1); if (e.date <= today() && (!last.has(k) || e.date > last.get(k))) last.set(k, e.date); });
    return [...names.entries()].sort((a, b) => (cnt.get(b[0]) || 0) - (cnt.get(a[0]) || 0) || String(last.get(b[0]) || '').localeCompare(String(last.get(a[0]) || '')) || a[1].localeCompare(b[1]))
      .map(([k, n]) => ({ name: n, last: last.get(k) }));
  }

  // ---------- derived ----------
  let idx = null; // cached lookups
  // Until the dietitian's hourly run deletes them, hide planned rows that an Apple Watch workout has already replaced,
  // using the dietitian's rule: one for one, same activity, closest minutes; near-ties go longer plan to the day's first watch workout.
  // Only watch rows the dietitian hasn't handled yet (Planned blank) count; handled ones already had their plan deleted.
  const exKey = n => { const k = String(n || '').trim().toLowerCase(); return k.startsWith('golf') ? 'golf' : k; };
  function watchReplaced(list) {
    const watch = list.filter(e => e.source === 'Apple Watch' && e.planned === undefined).sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const pool = list.filter(e => e.source !== 'Apple Watch' && isPlannedEx(e)); const hidden = [], seen = {};
    for (const w of watch) {
      const k = exKey(w.name), first = !seen[k]; seen[k] = true;
      const c = pool.filter(p => exKey(p.name) === k && !hidden.includes(p)); if (!c.length) continue;
      const diff = p => w.min && p.min ? Math.abs(p.min - w.min) : Math.abs((p.cal || 0) - (w.cal || 0)) / 8;
      c.sort((a, b) => diff(a) - diff(b));
      let pick = c[0];
      if (c[1] && diff(c[1]) - diff(c[0]) <= 10) { const two = [c[0], c[1]].sort((a, b) => (b.min || b.cal / 8 || 0) - (a.min || a.cal / 8 || 0)); pick = first ? two[0] : two[1]; }
      hidden.push(pick);
    }
    return { keep: list.filter(e => !hidden.includes(e)), hidden };
  }
  function I() {
    if (idx) return idx;
    const d = state.data;
    const foodById = new Map(d.foods.map(f => [f.id, f]));
    const logByDate = new Map(); d.log.forEach(l => { if (!logByDate.has(l.date)) logByDate.set(l.date, []); logByDate.get(l.date).push(l); });
    const exByDate = new Map(); d.exercise.forEach(x => { if (!exByDate.has(x.date)) exByDate.set(x.date, []); exByDate.get(x.date).push(x); });
    const exHidden = new Map(); exByDate.forEach((list, date) => { const r = watchReplaced(list); if (r.hidden.length) { exByDate.set(date, r.keep); exHidden.set(date, r.hidden); } });
    const dayByDate = new Map(d.days.map(x => [x.date, x]));
    const planByDate = new Map(d.plan.map(x => [x.date, x]));
    return (idx = { foodById, logByDate, exByDate, exHidden, dayByDate, planByDate });
  }
  const profile = () => state.data.profile || {};
  const visibleSlots = () => {
    const s = String(profile()['Meal slots'] || '').split(',').map(x => x.trim()).filter(Boolean);
    return s.length ? ALL_SLOTS.filter(x => s.includes(x)) : ALL_SLOTS;
  };
  const waterOn = () => profile()['Track water'] === 'Yes';
  // Profiles 'Show target first': lead the day card with the original target (Michelle's default); blank = on for Michelle only
  const targetFirst = () => { const v = profile()['Show target first']; return v ? v === 'Yes' : PERSON === 'Michelle'; };
  // ---------- plan / targets ----------
  const GOALS = [-2, -1.5, -1, -0.75, -0.5, -0.25, 0, 0.25, 0.5, 1];
  function latestWeight(date) {
    const b = (state.data.body || []).filter(x => x.weight && x.date <= date).pop() || (state.data.body || []).filter(x => x.weight).pop();
    return b ? b.weight : null;
  }
  // Future plan (This week / Next week onward toggle): Profiles 'Next plan' holds JSON {from: Monday, set: {plan fields}}.
  // Dates on or after `from` use the profile with those fields swapped in; on that Monday it becomes the current plan.
  function nextPlan() {
    try { const n = JSON.parse(profile()['Next plan'] || ''); return n && n.from && n.set && Object.keys(n.set).length ? n : null; } catch (e) { return null; }
  }
  function profileFor(date) { const p = profile(), n = nextPlan(); return n && date >= n.from ? { ...p, ...n.set } : p; }
  const nextWeekStart = () => addDays(weekStart(today()), 7);
  const scopeDate = () => state.planScope === 'this' ? today() : nextWeekStart();
  // On or after the Monday it starts, the future plan becomes the current plan (fields copied, Next plan cleared)
  function promoteNextPlan() {
    const n = nextPlan(); if (!n || today() < n.from) return false;
    const settings = { ...n.set, 'Next plan': '' };
    Object.assign(state.data.profile, settings); enqueue('saveSettings', { settings });
    return true;
  }
  function planFor(date) {
    const p = profileFor(date), wt = latestWeight(date);
    const h = Number(p['Height (in)']), bd = p['Birthday'], sex = String(p['Sex'] || '').toLowerCase();
    if (!wt || !h || !bd) return null;
    const d = parse(date), b = parse(bd);
    let age = d.getFullYear() - b.getFullYear(); if (d.getMonth() < b.getMonth() || (d.getMonth() === b.getMonth() && d.getDate() < b.getDate())) age--;
    const kg = wt * 0.453592, cm = h * 2.54;
    const bmr = 10 * kg + 6.25 * cm - 5 * age + (sex.startsWith('f') ? -161 : 5);   // Mifflin-St Jeor
    const sedentary = bmr * 1.2;                                                     // sedentary
    const manual = Number(p['Manual adjustment (cal)']) || 0;                        // like Lose It!'s manual adjustment
    const burn = sedentary + manual;
    const goal = Number(p['Weekly goal (lb/week)']) || 0;
    const daily = goal * 3500 / 7;
    const base = burn + daily;
    const sch = schedule(p);
    const target = base + sch.adj[parse(date).getDay()];
    return { age, wt, h, sex, bmr, sedentary, manual, burn, goal, daily, base, sch, target: Math.round(target) };
  }
  // Calorie schedule (like Lose It!): high days get `extra` more than low days; the weekly total is unchanged
  const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  function schedule(p) {
    let high = String(p['High days'] || '').split(',').map(x => x.trim()).filter(x => DOW.includes(x));
    let extra = Number(p['High day extra (cal)']) || 0;
    if (!high.length && Number(p['Weekend adjustment (cal)'])) {   // older weekend-extra setting
      high = ['Sat', 'Sun']; extra = Number(p['Weekend adjustment (cal)']) - (Number(p['Weekday adjustment (cal)']) || 0);
    }
    if (!high.length || high.length === 7 || !extra) return { high: [], extra: 0, adj: [0, 0, 0, 0, 0, 0, 0] };
    const lowAdj = -extra * high.length / 7;
    return { high, extra, adj: DOW.map(d => high.includes(d) ? lowAdj + extra : lowAdj) };
  }
  // Past days keep the budget they had; today and later use the plan (a dietitian Plan target overrides).
  function budgetFor(date) {
    const { dayByDate, planByDate } = I();
    if (planByDate.get(date)?.target) return planByDate.get(date).target;
    if (date >= today()) { const pl = planFor(date); if (pl) return pl.target; }
    if (dayByDate.get(date)?.budget) return dayByDate.get(date).budget;
    const prior = state.data.days.filter(x => x.date <= date && x.budget).pop() || state.data.days.filter(x => x.budget).pop();
    return prior ? prior.budget : 2000;
  }
  // Keep the sheet's Days budgets for today and later in step with the plan
  function syncBudgets() {
    promoteNextPlan();
    const t = today();
    for (const d of state.data.days) {
      if (d.date < t) continue;
      const b = budgetFor(d.date);
      if (Math.abs((d.budget || 0) - b) >= 1) { d.budget = b; enqueue('setDay', { date: d.date, budget: b }); }
    }
    persist();
  }
  function dayTotals(date) {
    const { logByDate, exByDate, dayByDate } = I();
    const log = logByDate.get(date) || [], ex = exByDate.get(date) || [];
    const eaten = log.reduce((a, l) => a + (l.cal || 0), 0);
    const burned = ex.reduce((a, x) => a + (x.cal || 0), 0);
    const budget = budgetFor(date);
    const sum = k => log.reduce((a, l) => a + (l[k] || 0), 0);
    const pro = sum('pro'), fib = sum('fib'), carb = sum('carb'), fat = sum('fat');
    const day = dayByDate.get(date) || {};
    return { log, ex, eaten, burned, budget, left: budget + burned - eaten, pro, fib, carb, fat, done: !!day.done, water: day.water || 0 };
  }
  function defaultSlot() {
    const h = new Date().getHours() + new Date().getMinutes() / 60, v = visibleSlots();
    let s = h < 6.5 ? 'Early Snacks' : h < 10.75 ? 'Breakfast' : h < 15.5 ? 'Lunch' : h < 20.5 ? 'Dinner' : 'Snacks';
    if (!v.includes(s)) s = v.includes('Breakfast') && h < 10.75 ? 'Breakfast' : v[v.length - 1];
    return s;
  }

  // Smart suggestions: how often a food is eaten in this slot, weekday vs weekend, near this hour, recently.
  function suggestions(slot, date) {
    const t = today(), wk = isWeekend(date), hr = new Date().getHours();
    const score = new Map(), lastQty = new Map(), lastDate = new Map();
    for (const l of state.data.log) {
      if (!l.food) continue;
      if (l.date <= t && !isPlanned(l) && (!lastDate.has(l.food) || l.date > lastDate.get(l.food))) lastDate.set(l.food, l.date);
      const age = Math.max(0, daysBetween(l.date, t));
      let w = Math.exp(-age / 90) * (l.meal === slot ? 3 : 0.25) * (isWeekend(l.date) === wk ? 1.5 : 1);
      if (l.time) { const lh = Number(l.time.slice(0, 2)); if (Math.abs(lh - hr) <= 2) w *= 1.4; }
      score.set(l.food, (score.get(l.food) || 0) + w);
      const prev = lastQty.get(l.food);
      if (!prev || prev.date <= l.date) lastQty.set(l.food, { date: l.date, qty: l.qty, unit: l.unit });
    }
    return { score, lastQty, lastDate };
  }
  function savedMeals() {
    return (state.data.meals || []).map(m => { let items = []; try { items = JSON.parse(m.items || '[]'); } catch (e) {} return { ...m, items }; })
      .filter(m => Array.isArray(m.items) && m.items.length);
  }
  // The saved meal whose items match these log entries (same foods), if any
  const mealSig = its => its.map(x => x.food || x.name).sort().join('+');
  // Brand / restaurant of a log entry or meal item, from its food
  const brandOf = x => { const f = x && x.food && I().foodById.get(x.food); return (f && f.brand) || ''; };
  const brandTag = b => b ? `<span class="brand">${esc(b)}</span>` : '';
  // Search text for a meal: its name plus each item's name and brand
  const mealText = (name, items) => [name || '', ...items.map(x => (x.name || '') + ' ' + brandOf(x))].join(' ').toLowerCase();
  function savedMealFor(items) { const sig = mealSig(items); return savedMeals().find(g => mealSig(g.items) === sig); }
  function pastMeals(slot, date, all) {
    const t = today(), wk = isWeekend(date), groups = new Map();
    for (const l of state.data.log) {
      if ((!all && daysBetween(l.date, t) > 120) || l.date > t || isPlanned(l)) continue;   // eaten meals only (search: the whole year loaded)
      const k = l.date + '|' + l.meal;
      if (!groups.has(k)) groups.set(k, { date: l.date, meal: l.meal, items: [] });
      groups.get(k).items.push(l);
    }
    const seen = new Map();
    for (const g of groups.values()) {
      if (g.items.length < 2) continue;
      const sig = g.items.map(i => i.food || i.name).sort().join('+');
      const w = Math.exp(-daysBetween(g.date, t) / 45) * (g.meal === slot ? 3 : 0.3) * (isWeekend(g.date) === wk ? 1.5 : 1);
      const cur = seen.get(sig);
      if (!cur) seen.set(sig, { ...g, score: w, count: 1 });
      else { cur.score += w; cur.count++; if (g.date > cur.date) { cur.date = g.date; cur.items = g.items; cur.meal = g.meal; } }
    }
    // newest first (Josh, 2026-11-22); within a day, later meals first. Repeats show once, at their latest date.
    const so = x => ALL_SLOTS.indexOf(x.meal);
    const out = [...seen.values()].sort((a, b) => String(b.date).localeCompare(String(a.date)) || so(b) - so(a));
    return all ? out : out.slice(0, 30);
  }

  // ---------- gamification ----------
  function loggedDates() { return new Set([...I().logByDate.keys()]); }
  function streak() {
    const s = loggedDates(); let d = today(); if (!s.has(d)) d = addDays(d, -1);
    let n = 0; while (s.has(d)) { n++; d = addDays(d, -1); } return n;
  }
  function bestStreak() {
    const ds = [...loggedDates()].sort(); let best = 0, cur = 0, prev = null;
    for (const d of ds) { cur = prev && addDays(prev, 1) === d ? cur + 1 : 1; best = Math.max(best, cur); prev = d; }
    return best;
  }
  function appStart() {
    let s = load('appStart', null);
    if (!s) { s = today(); save('appStart', s); }
    return s;
  }
  function rewards() {
    const start = appStart(), t = today();
    let xp = 0, under = 0, done = 0, logged = 0;
    for (let d = start; d <= t; d = addDays(d, 1)) {
      const x = dayTotals(d); if (!x.log.length) continue;
      logged++; xp += 10;
      if (x.done) { done++; xp += 10; }
      if (x.done && x.left >= 0) { under++; xp += 15; }
    }
    const st = streak(), best = bestStreak();
    xp += Math.floor(Math.min(st, daysBetween(start, t) + 1) / 7) * 25;
    let level = 1; while (xp >= 25 * level * (level + 1)) level++;
    const lo = 25 * (level - 1) * level, hi = 25 * level * (level + 1);
    const badges = [
      ['🔥', '7-day streak', best >= 7], ['🔥', '30-day streak', best >= 30], ['🏅', '100-day streak', best >= 100],
      ['🏆', '365-day streak', best >= 365], ['✅', 'First done day', done >= 1], ['📘', '10 done days', done >= 10],
      ['🎯', 'Under budget ×5', under >= 5], ['🎯', 'Under budget ×25', under >= 25], ['🥗', '50 days logged', logged >= 50],
      ['⭐', 'Level 5', level >= 5], ['🌟', 'Level 10', level >= 10], ['💧', 'Water tracked', waterOn()]
    ];
    return { xp, level, pct: Math.round((xp - lo) / (hi - lo) * 100), toNext: hi - xp, st, best, badges };
  }

  // ---------- rendering ----------
  function render() {
    if (!state.data) { $('#app').innerHTML = `<div class="wrap" style="padding-top:40px"><div class="card">${state.error ? 'Couldn’t load: ' + esc(state.error) + (state.error === 'unauthorized' ? '<div class="field" style="margin-top:12px"><label>Setup link (or key)</label><input id="keyin" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="Paste your whole setup link"></div><button class="btn big" id="keysave">Save key</button>' : '<br><br><button class="btn" onclick="location.reload()">Try again</button>') : 'Loading your log…'}</div></div>`; const ks = $('#keysave'); if (ks) ks.onclick = () => { const v = ($('#keyin').value || '').trim(), m = v.match(/[#?&]k=([^&#\s]+)/); save('key', m ? decodeURIComponent(m[1]) : v); location.reload(); };
      return; }
    const v = state.view;
    $('#app').innerHTML = header() + `<main class="wrap">${v === 'day' ? dayView() : v === 'week' ? weekView() : v === 'prefs' ? prefsView() : v === 'wiz' ? wizView() : settingsView()}</main>` + nav();
    renderSync(); bind();
    if (state.modal) renderModal();
  }
  // 📬 inbox in the header's top-right: every coach note stays here after Got it; badge = unread count
  function mailBtn() {
    const n = coachUnread().length;
    return `<button class="mail-btn${n ? ' has-new' : ''}" data-act="coachnotes" aria-label="Coach notes${n ? `, ${n} new` : ''}">✉️${n ? `<span class="badge">${n}</span>` : ''}</button>`;
  }
  const mailRow = (inline) => `<div class="mail-row${inline ? ' inline' : ''}">${mailBtn()}</div>`;
  function header() {
    if (state.view === 'day') return `<header class="top"><div class="top-row">
      <button class="icon-btn" data-act="prev">‹</button><h1>${esc(dayLabel(state.date))}</h1>
      <button class="icon-btn" data-act="next">›</button></div>${mailRow()}
      <div class="top-row" style="justify-content:center;margin-top:6px;gap:6px"><span class="chip">🔥 ${streak()} days</span><span class="chip">⭐ Lv ${rewards().level}</span></div>
      <div class="sync" id="sync"></div></header>`;
    if (state.view === 'week') return `<header class="top"><div class="top-row">
      <button class="icon-btn" data-act="wprev">‹</button><h1>Week of ${esc(parse(weekStart(state.weekOf)).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))}</h1>
      <button class="icon-btn" data-act="wnext">›</button></div>${mailRow()}<div class="sync" id="sync"></div></header>`;
    if (state.view === 'wiz') return `<header class="top"><div class="top-row"><h1>🪄 Meal Wizard</h1></div>${mailRow(1)}<div class="sync" id="sync"></div></header>`;
    return `<header class="top"><div class="top-row"><h1>${state.view === 'prefs' ? 'Settings' : `${esc(PERSON)}’s plan`}</h1></div>${mailRow(1)}<div class="sync" id="sync"></div></header>`;
  }
  // A connection hiccup (the phone paused a save in the background, a moment offline) retries on its own, so it shows
  // as "saving" and turns red only if it lasts 2 minutes. A refusal from the sheet shows straight away.
  let errSeen = '', errSince = 0;
  const ERR_GRACE = 120000;
  function renderSync() {
    const el = $('#sync'); if (!el) return;
    const n = state.queue.length;
    if (state.error !== errSeen) { errSince = state.error && errSeen ? errSince || Date.now() : state.error ? Date.now() : 0; errSeen = state.error; }
    const showErr = state.error && !(NET_ERR.test(state.error) && Date.now() - errSince < ERR_GRACE);
    el.className = 'sync' + (showErr ? ' warn' : '');
    const busy = state.syncing || state.fetching > 0;
    el.textContent = showErr ? `Not synced${n ? ` (${n} waiting)` : ''}: ${state.error}` : busy ? 'Syncing…' : n ? `${n} saving…` : '';
    // Settings > Sync card: show the sync in progress instead of the previous time, and the new time as soon as it lands
    const ls = $('#lastsync'); if (ls) ls.textContent = busy ? 'Syncing now…' : `Last sync ${lastSyncText()}`;
    const sb = $('#syncbtn'); if (sb) sb.textContent = busy ? 'Syncing…' : '⟳ Sync now';
  }
  function nav() {
    const b = (v, i, t) => `<button class="${state.view === v ? 'on' : ''}" data-view="${v}"><span class="i">${i}</span>${t}</button>`;
    return `<nav class="tabs">${b('day', '📅', 'Today')}${b('week', '📊', 'Week')}${b('settings', '🎯', 'Plan')}${b('prefs', newsUnread() ? '⚙️<i class="news-dot tab-dot"></i>' : '⚙️', 'Settings')}${b('wiz', '🪄', 'Wizard')}</nav>`;
  }

  function dayView() {
    const x = dayTotals(state.date), over = x.left < 0;
    const cap = x.budget + x.burned, pct = cap > 0 ? Math.min(100, x.eaten / cap * 100) : 0;
    const markPct = cap > 0 ? Math.min(100, x.budget / cap * 100) : 0;
    // Target first (Settings > Extras): lead with the original target; exercise shows as extra earned
    const tLeft = x.budget - x.eaten, tOver = tLeft < 0;
    const summary = targetFirst()
      ? `<div class="summary">
      <div><b>${fmt(x.budget)}</b><span>Target</span></div><div><b>${fmt(x.eaten)}</b><span>Food</span></div>
      <div><b>${x.burned ? '+' : ''}${fmt(x.burned)}</b><span>Exercise</span></div><div class="left ${tOver ? 'over' : ''}"><b>${fmt(Math.abs(tLeft))}</b><span>${tOver ? 'Over target' : 'Left'}</span></div></div>
      <div class="target-line"><b class="${tOver ? 'over' : ''}">${fmt(Math.abs(tLeft))} ${tOver ? 'over' : 'left of'} your target</b>${x.burned ? `<span class="${over ? 'over' : ''}">${fmt(Math.abs(x.left))} ${over ? 'over' : 'left'} with exercise</span>` : ''}</div>`
      : `<div class="summary">
      <div><b>${fmt(x.budget)}</b><span>Budget</span></div><div><b>${fmt(x.eaten)}</b><span>Food</span></div>
      <div><b>${fmt(x.burned)}</b><span>Exercise</span></div><div class="left ${over ? 'over' : ''}"><b>${fmt(Math.abs(x.left))}</b><span>${over ? 'Over' : 'Left'}</span></div></div>`;
    let h = coachCard() + `<section class="card">${summary}
      <div class="bar"><div class="fill ${over ? 'over' : ''}" style="width:${pct}%"></div>${x.burned ? `<div class="mark" style="left:${markPct}%"></div>` : ''}</div>
      <div class="macros">${MACROS.map(([k, lb]) => macroChip(k, lb, x)).join('')}</div>
      ${state.macro ? `<div class="mac-hint">Showing ${macroName()} for each food · ${x.log.filter(l => l[state.macro] == null).length ? `<span class="mac-miss">${x.log.filter(l => l[state.macro] == null).length} missing</span>` : 'none missing'} · tap again to hide</div>` : ''}
      <div class="macros">${x.log.some(isPlanned) ? `<span>🕒 ${fmt(x.log.filter(isPlanned).reduce((a, l) => a + l.cal, 0))} planned</span>` : ''}</div></section>`;
    for (const slot of visibleSlots()) {
      const items = x.log.filter(l => l.meal === slot);
      const tot = items.reduce((a, l) => a + (l.cal || 0), 0);
      h += `<section class="card"><h2>${slot}<small>${items.length ? fmt(tot) + ' cal' : ''}${items.length && state.macro ? ` · ${r0(items.reduce((a, l) => a + (l[state.macro] || 0), 0))} g ${macroName()}` : ''}</small></h2>
        ${items.map(l => `<div class="entry ${isPlanned(l) ? 'planned' : ''}" role="button" data-entry="${esc(l.id || '')}" data-ekey="${esc(entryKey(l))}">
          <div class="nm"><div>${isPlanned(l) ? '🕒 ' : ''}${esc(l.name)}${l.est ? '<span class="est">EST</span>' : ''}</div><small>${brandTag(brandOf(l))}${esc(qtyText(l))}${isPlanned(l) ? ' · planned' : ''}</small></div><div class="cal">${fmt(l.cal)}${macroCell(l)}</div>
          ${l.id ? `<button class="swipe-del" data-swdel="${esc(entryKey(l))}">Delete</button>` : ''}
          ${state.date <= today() && (isPlanned(l) || l.id) ? `<button class="ate-btn ${isPlanned(l) ? '' : 'on'}" data-ate="${esc(entryKey(l))}" aria-label="${isPlanned(l) ? 'Ate it' : 'Eaten, tap to move back to planned'}">✓</button>` : ''}</div>`).join('')}
        ${state.date <= today() && items.filter(isPlanned).length > 1 ? `<button class="add-line" data-confirm="${slot}">✓ Ate all ${items.filter(isPlanned).length} planned items</button>` : ''}
        <div class="meal-actions"><div class="meal-btns"><button class="add-line" data-addslot="${slot}">+ Add food</button>${items.some(l => l.id && isPlanned(l)) ? `<button class="del-line" data-delmeal="${slot}">Delete meal</button>` : ''}</div>${items.length > 1 ? (savedMealFor(items) ? `<span class="saved-meal">⭐ Saved as ${esc(savedMealFor(items).name)}</span>` : `<button class="link-btn" data-savemeal="${slot}">⭐ Save as meal</button>`) : ''}</div></section>`;
    }
    // hidden-slot entries (e.g. old Early Snacks) still show so totals make sense
    const hidden = x.log.filter(l => !visibleSlots().includes(l.meal));
    if (hidden.length) h += `<section class="card"><h2>Other<small>${fmt(hidden.reduce((a, l) => a + l.cal, 0))} cal</small></h2>${hidden.map(l => `<div class="entry"><div class="nm"><div>${esc(l.name)}</div><small>${esc(l.meal)}</small></div><div class="cal">${fmt(l.cal)}${macroCell(l)}</div></div>`).join('')}</section>`;
    const exPl = x.ex.filter(isPlannedEx).reduce((a, e) => a + (e.cal || 0), 0);
    h += `<section class="card"><h2><span>Exercise</span><small>${x.burned ? fmt(x.burned) + ' cal' : ''}${exPl ? ` · 🕒 ${fmt(exPl)} planned` : ''}</small></h2>
      ${x.ex.map((e, i) => `<div class="entry ${isPlannedEx(e) ? 'planned' : ''}" role="button" data-ex="${i}"><div class="nm"><div>${isPlannedEx(e) ? '🕒 ' : ''}${esc(e.name)}${e.est ? '<span class="est">EST</span>' : ''}</div><small>${e.min ? r0(e.min) + ' min' : ''}${e.mi > 0 ? `${e.min ? ' ' : ''}${(Math.round(e.mi * 10) / 10).toFixed(1)} mi` : ''}${isPlannedEx(e) ? ' · planned' : (e.source ? ` (${e.source === 'Apple Watch' ? 'Watch' : esc(e.source)})` : '')}</small></div><div class="cal">${fmt(e.cal)}</div>
        ${e.id ? `<button class="swipe-del" data-swexdel="${i}">Delete</button>` : ''}
        ${state.date <= today() && e.id ? `<button class="ate-btn ${isPlannedEx(e) ? '' : 'on'}" data-exdid="${i}" aria-label="${isPlannedEx(e) ? 'Did it' : 'Done, tap to move back to planned'}">✓</button>` : ''}</div>`).join('') || '<div class="empty">No exercise yet</div>'}
      ${(I().exHidden.get(state.date) || []).length ? `<div class="sub" style="text-align:left;margin:6px 0 0">⌚️ Your watch replaced ${(I().exHidden.get(state.date)).map(e => `planned ${esc(e.name)}${e.min ? ` (${r0(e.min)} min)` : ''}`).join(', ')}</div>` : ''}
      <button class="add-line" data-act="addex">+ Add exercise</button></section>`;
    if (waterOn()) h += `<section class="card"><h2>Water</h2><div class="water"><div class="cups">💧 ${r0(x.water)} fl oz</div>
      <button class="btn ghost" data-water="-8">−8</button><button class="btn" data-water="8">+8 oz</button></div></section>`;
    h += x.done
      ? `<button class="btn big ghost" data-act="undone">✓ Done for the day · tap to reopen</button>`
      : `<button class="btn big done" data-act="done">I'm done logging today</button>`;
    if (x.log.length) h += `<div class="tell"><button data-act="copyday">📋 Copy this day</button></div>`;
    h += `<div class="tell"><button data-tell="Dietitian">💬 Tell my dietitian</button><button data-tell="Developer">🛠 Tell my developer</button></div>`;
    return h;
  }
  const MACROS = [['pro', 'Protein'], ['carb', 'Carbs'], ['fat', 'Fat'], ['fib', 'Fiber']];
  // Protein and fiber are "reach at least" goals; carbs and fat are "stay under" limits
  const MACRO_MIN = { pro: true, fib: true };
  const macroGoal = k => { const v = Number(profile()[`${MACROS.find(m => m[0] === k)[1]} goal (g)`]); return v > 0 ? v : null; };
  // Today banner chip: color = eaten + planned vs the goal (protein/fiber minimums, carbs/fat limits).
  // Solid bar = eaten, faint = planned, line = goal; the bar runs to 120% of the goal so overages show.
  // Gray while nothing is planned and the day is still open (not done, not past, before 8 PM).
  function macroChip(k, lb, x) {
    const g = macroGoal(k), tot = x[k] || 0;
    const eaten = x.log.filter(l => !isPlanned(l)).reduce((a, l) => a + (l[k] || 0), 0);
    const on = state.macro === k ? 'on' : '';
    if (!g) return `<button class="mac ${on}" data-macro="${k}">${lb}<b>${r0(tot)} g</b></button>`;
    const min = !!MACRO_MIN[k], hasPlan = x.log.some(isPlanned), d = state.date, t = today();
    const settled = hasPlan || x.done || d < t || (d === t && new Date().getHours() >= 20);
    let st, msg;
    if (!settled && !(!min && tot > g)) { st = 'gray'; msg = min ? `${r0(g - tot)} g to go` : `${r0(g - tot)} g left`; if (min && tot >= g) { st = 'green'; msg = 'Goal met'; } }
    else if (min) { st = tot >= g ? 'green' : tot >= g * 0.85 ? 'amber' : 'red'; msg = tot >= g ? (eaten >= g ? 'Goal met' : 'On track') : `${r0(g - tot)} g short`; }
    else { st = tot <= g ? 'green' : tot <= g * 1.1 ? 'amber' : 'red'; msg = tot <= g ? `${r0(g - tot)} g left` : `${r0(tot - g)} g over`; }
    const w = v => Math.min(100, Math.max(0, v / (g * 1.2) * 100)).toFixed(1);
    const planned = tot - eaten > 0.5 ? `<span class="mac-plan">${r0(tot)} w/ plan</span>` : '';
    return `<button class="mac mac-${st} ${on}" data-macro="${k}" aria-label="${lb}: ${r0(eaten)} of ${r0(g)} g eaten, ${r0(tot)} with plan, ${msg}">${lb}<b>${r0(eaten)}<small> / ${r0(g)}</small> g</b>${planned}<i class="mac-track"><i class="mac-pl" style="width:${w(tot)}%"></i><i class="mac-ea" style="width:${w(eaten)}%"></i><i class="mac-goal"></i></i><span class="mac-st">${msg}</span></button>`;
  }
  function macroGoalsCard() {
    const p = profile();
    return `<section class="card"><h2>Macro goals<small>grams per day</small></h2>
      <div class="macgoals">${MACROS.map(([k, lb]) => `<div class="field"><label>${lb}</label><input data-macgoal="${lb} goal (g)" type="number" inputmode="numeric" min="0" step="1" value="${Number(p[`${lb} goal (g)`]) > 0 ? Number(p[`${lb} goal (g)`]) : ''}" placeholder="none"></div>`).join('')}</div>
      <div class="sub" style="margin:0;text-align:left">Protein and fiber turn green once you reach them; carbs and fat turn orange if you go over. Leave blank for no goal.</div></section>`;
  }
  const macroName = () => (MACROS.find(m => m[0] === state.macro) || [, ''])[1].toLowerCase();
  // Selected macro under each food's calories; blank values flagged so missing macros stand out
  const macroCell = l => !state.macro ? '' : l[state.macro] == null
    ? '<small class="mac-val miss">— g</small>' : `<small class="mac-val">${r0(l[state.macro])} g</small>`;
  const entryKey = l => l.id || `${l.date}|${l.meal}|${l.name}|${l.qty}`;
  const qtyText = l => {
    const q = +Number(l.qty || 0).toFixed(2), f = l.food && state.data && I().foodById.get(l.food), sv = f && String(l.unit || '').toLowerCase() === 'serving' && servingOf(f, 'Serving');
    return `${q} ${sv && sv.name ? svName(sv, q) : l.unit || ''}`.trim();
  };

  const weekStart = s => { const d = parse(s); const off = (d.getDay() + 6) % 7; d.setDate(d.getDate() - off); return ymd(d); };
  // Average daily food over the last 28 logged days before today (for unplanned days in the projection)
  function recentAvg() {
    const t = today(); let sum = 0, n = 0;
    for (let i = 1; i <= 60 && n < 28; i++) {
      const d = addDays(t, -i), x = dayTotals(d);
      if (x.log.length) { sum += x.eaten; n++; }
    }
    return n ? sum / n : budgetFor(t);
  }
  function weekView() {
    const ws = weekStart(state.weekOf), t = today(), avg = recentAvg();
    let tot = 0, proj = 0, assumed = [], anyPast = false, rows = '';
    for (let i = 0; i < 7; i++) {
      const d = addDays(ws, i), x = dayTotals(d), cap = x.budget + x.burned;
      const has = x.log.length > 0, future = d > t, isToday = d === t;
      let val = null, kind = '';
      if (!future && has) { tot += x.left; anyPast = true; val = x.left; kind = 'actual'; }
      if (future || (isToday && !has)) {
        if (has) { val = x.left; kind = 'planned'; }
        else { val = x.budget + x.burned - avg; kind = 'assumed'; assumed.push(parse(d).toLocaleDateString(undefined, { weekday: 'short' })); }
      }
      if (val !== null) proj += val;
      const eaten = kind === 'assumed' ? avg : x.eaten;
      const w = cap > 0 ? Math.min(100, eaten / cap * 100) : 0;
      const sign = v => (v < 0 ? '+' : '−') + fmt(Math.abs(v));
      rows += `<button class="week-row ${isToday ? 'today' : ''} ${future ? 'future' : ''} ${kind === 'planned' || kind === 'assumed' ? 'proj' : ''}" style="width:100%;text-align:left" data-goto="${d}">
        <div class="d">${parse(d).toLocaleDateString(undefined, { weekday: 'short' })}<small>${kind === 'planned' ? 'planned' : kind === 'assumed' ? 'avg' : parse(d).getDate()}</small></div>
        <div class="bar" style="margin:0"><div class="fill ${val !== null && val < 0 ? 'over' : ''} ${kind === 'assumed' ? 'ghost' : ''}" style="width:${val !== null ? w : 0}%"></div></div>
        <div class="v ${val === null ? '' : val < 0 ? 'over' : 'under'}">${val !== null ? sign(val) : '—'}</div></button>`;
    }
    const weekOver = ws > t, weekPast = addDays(ws, 6) < t;
    const box = (label, v) => `<div class="sub" style="margin:0">${label}</div><div class="wk-total ${v < 0 ? 'over' : 'under'}">${fmt(Math.abs(v))} cal ${v < 0 ? 'over' : 'under'}</div>`;
    const amt = v => `${fmt(Math.abs(v))} ${v < 0 ? 'over' : 'under'}`;
    let top = '';
    if (weekPast) top = `<div class="sub" style="margin:0">Week total</div><div class="wk-total ${tot < 0 ? 'over' : 'under'}">${amt(tot)}</div>`;
    else if (weekOver) top = `<div class="sub" style="margin:0">Projected for the week</div><div class="wk-total ${proj < 0 ? 'over' : 'under'}">${amt(proj)}</div>`;
    else top = `<div class="sub" style="margin:0">This week so far</div><div class="wk-total ${tot < 0 ? 'over' : 'under'}">${amt(tot)} <span class="wk-proj ${proj < 0 ? 'over' : 'under'}">(projected ${amt(proj)})</span></div>`;
    if (!weekPast && assumed.length) top += `<div class="sub" style="margin:8px 0 0">Assuming ${fmt(avg)} cal a day (your recent average) for ${assumed.join(', ')}, with nothing planned yet</div>`;
    return `<section class="card">${top}</section>
      <section class="card">${rows}<div class="sub" style="margin:8px 0 0">Under (−) or over (+) each day. Faded rows are projected.</div></section>`;
  }
  const goalShort = g => g === 0 ? 'maintain' : `${g < 0 ? 'lose' : 'gain'} ${Math.abs(g)} lb/week`;
  // What the waiting future plan changes, in a few words ("lose 1 lb/week · −300 adjustment · high Sat, Sun +300")
  function nextPlanSummary() {
    const n = nextPlan(); if (!n) return '';
    const cur = planFor(addDays(n.from, -1)), nx = planFor(n.from); if (!cur || !nx) return '';
    const bits = [];
    if (nx.goal !== cur.goal) bits.push(goalShort(nx.goal));
    if (nx.manual !== cur.manual) bits.push(nx.manual ? `${nx.manual < 0 ? '−' : '+'}${fmt(Math.abs(nx.manual))} adjustment` : 'no adjustment');
    if (nx.sch.high.join() !== cur.sch.high.join() || nx.sch.extra !== cur.sch.extra) bits.push(nx.sch.high.length ? `high ${nx.sch.high.join(', ')} +${fmt(nx.sch.extra)}` : 'same every day');
    return bits.length ? bits.join(' · ') : 'same as now';
  }
  function planScopeBar() {
    const sc = state.planScope === 'this' ? 'this' : 'next';
    return `<div class="seg plan-scope">${[['this', 'This week'], ['next', 'Next week onward']].map(([k, n]) => `<button class="${sc === k ? 'on' : ''}" data-pscope="${k}">${n}</button>`).join('')}</div>`;
  }
  function planNote() {
    const n = nextPlan(); if (!n) return '';
    const when = parse(n.from).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    return `<div class="plan-next">📅 Next week: <b>${esc(nextPlanSummary())}</b> <span class="muted">· starts ${esc(when)}</span>${state.planScope === 'this' ? '' : ' <button class="link-btn" data-act="cancelnext">Keep current plan</button>'}</div>`;
  }
  function planCard() {
    const sd = scopeDate(), isNext = state.planScope !== 'this';
    const pl = planFor(sd);
    if (!pl) return `<section class="card"><h2>My plan</h2><div class="empty">Add birthday, sex, height and a weigh-in to the Profiles and Body tabs to calculate a plan.</div></section>`;
    const goalTxt = pl.goal === 0 ? 'maintain your weight' : `${pl.goal < 0 ? 'lose' : 'gain'} ${Math.abs(pl.goal)} lb per week`;
    const ws = weekStart(sd), days = [...Array(7)].map((_, i) => addDays(ws, i));
    const tg = days.map(d => Math.round(pl.base + pl.sch.adj[parse(d).getDay()]));
    const lo = Math.min(pl.burn, ...tg) * 0.6, mx = Math.max(pl.burn, ...tg) * 1.03, pct = v => (v - lo) / (mx - lo) * 100;
    // upright bars, one per day, with a dashed line at the average day so high and low days read at a glance
    const avgDay = pl.base, top = Math.max(...tg, avgDay), bottom = Math.min(...tg, avgDay) * 0.82;
    const hgt = v => 18 + (v - bottom) / (top - bottom || 1) * 82;   // % of chart height
    const rows = `<div class="vbars"><div class="vline" style="bottom:${24 + hgt(avgDay) * 1.3}px"></div>${days.map((d, i) => {
      const t = tg[i], hi = t > avgDay + 1, lo = t < avgDay - 1;
      // number sits above the bar, but never on or just under the dashed line: if it would crowd the line, lift it above
      const hb = hgt(t) * 1.3, hl = hgt(avgDay) * 1.3, LBL = 16, GAP = 6;
      const fitsBelow = hb + GAP + LBL + GAP <= hl, nearLine = !fitsBelow && hb < hl + GAP;
      const lblAt = 24 + (nearLine ? hl + GAP + 2 : hb + 4);
      return `<div class="vcol"><span class="vval" style="bottom:${lblAt}px">${fmt(t)}</span><div class="vbar ${hi ? 'hi' : lo ? 'lo' : ''}" style="height:${hb}px"></div><div class="vday">${parse(d).toLocaleDateString(undefined, { weekday: 'short' }).slice(0, 2)}</div></div>`;
    }).join('')}</div>`;
    const wk = tg.reduce((a, b) => a + b, 0);
    return `<section class="card"><h2>My plan</h2>${planScopeBar()}${planNote()}
      <div class="sub" style="text-align:left;margin:0 0 6px">${isNext ? `Changes here start ${esc(parse(ws).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' }))}. This week stays as it is.` : 'Changes here apply now, to today and the rest of this week.'}</div>
      <p class="plan-txt">At ${pl.age}, ${Math.floor(pl.h / 12)}′${Math.round(pl.h % 12)}″ and ${pl.wt} lb, your sedentary burn is ${pl.manual ? `${fmt(pl.sedentary)}, and with your ${pl.manual < 0 ? '−' : '+'}${fmt(Math.abs(pl.manual))} manual adjustment it’s <b>${fmt(pl.burn)}</b>` : `<b>${fmt(pl.burn)}</b>`} cal a day.
      Your plan is to <b>${goalTxt}</b>${pl.daily ? `, ${pl.daily < 0 ? 'minus' : 'plus'} ${fmt(Math.abs(pl.daily))} a day` : ''}, for a daily target of <b>${fmt(pl.base)}</b>.</p>
      ${rows}
      <div class="plan-legend"><span><i class="tgt"></i>Target</span>${pl.sch.high.length ? '<span><i class="hi"></i>High day</span>' : ''}<span><i class="avgl"></i>Average day ${fmt(avgDay)}</span></div>
      <div class="sub" style="margin:6px 0 0">${isNext ? 'Next week' : 'Week'} total ${fmt(wk)} cal · exercise adds to each day${isNext ? '' : ' · this week’s days already logged keep their budget'}</div>
      <div class="field" style="margin-top:12px"><label>Weekly goal</label><select id="goalsel">${[...new Set([...GOALS, pl.goal])].sort((a, b) => a - b).map(g => `<option value="${g}" ${g === pl.goal ? 'selected' : ''}>${g === 0 ? 'Maintain' : (g < 0 ? 'Lose ' : 'Gain ') + Math.abs(g) + ' lb a week'}</option>`).join('')}</select></div>
      <div class="field"><label>Manual adjustment to burn</label><select id="mansel">${[...new Set([-500, -400, -300, -250, -200, -150, -100, -50, 0, 50, 100, 200, 300, pl.manual])].sort((a, b) => a - b).map(v => `<option value="${v}" ${v === pl.manual ? 'selected' : ''}>${v ? (v > 0 ? '+' : '−') + Math.abs(v) + ' cal a day' : 'None'}</option>`).join('')}</select></div>
      <div class="field"><label>Calorie schedule</label>
        <button class="btn ghost big" data-m-open="sched" style="text-align:left">${pl.sch.high.length
          ? `High: ${esc(pl.sch.high.join(', '))} · +${fmt(pl.sch.extra)} (${fmt(pl.base - pl.sch.extra * pl.sch.high.length / 7)} low / ${fmt(pl.base - pl.sch.extra * pl.sch.high.length / 7 + pl.sch.extra)} high)`
          : 'Same every day · tap to set high days'}</button></div>
    </section>`;
  }
  // ---------- progress ----------
  const RANGES = [['7', 'Week'], ['30', 'Month'], ['90', 'Quarter'], ['ytd', 'YTD'], ['365', 'Year']];
  function progWindow() {
    const r = state.progRange || '90', off = state.progOff || 0, t = today();
    if (r === 'ytd') {
      const y = parse(t).getFullYear() + off;
      return { from: `${y}-01-01`, to: off === 0 ? t : `${y}-12-31`, label: off === 0 ? `${y} so far` : `${y}` };
    }
    const n = Number(r), to = addDays(t, off * n), from = addDays(to, -n + 1);
    const f = d => parse(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: n >= 365 || parse(d).getFullYear() !== parse(t).getFullYear() ? 'numeric' : undefined });
    return { from, to, label: off === 0 ? `Last ${({ 7: 'week', 30: 'month', 90: 'quarter', 365: 'year' })[n]}` : `${f(from)} – ${f(to)}` };
  }
  const goalWords = g => !g ? 'maintain' : `${g < 0 ? 'lose' : 'gain'} ${Math.abs(g)} lb/wk`;
  const PROG_KEYS = { fat: { goal: 'Fat mass goal (lb)', date: 'Goal date' }, weight: { goal: 'Weight goal (lb)', date: 'Weight goal date' } };
  function progressCard() {
    const p = profile();
    // Weight or Fat mass, each with its own goal and target date (Profiles columns), last choice remembered
    const metric = load('progMetric', 'fat'), useFat = metric === 'fat', K = PROG_KEYS[metric];
    const goal = Number(p[K.goal]) || null;
    const gdate = String(p[K.date] || '').slice(0, 10) || null;
    const all = (state.data.bodyAll || state.data.body || []).filter(b => b.weight);
    const label = useFat ? 'Fat mass' : 'Weight';
    const editor = `<div class="qty-row" style="margin-top:12px">
        <div class="field" style="flex:1"><label>${label} goal (lb)</label><input id="fgoal" type="number" inputmode="decimal" step="0.5" value="${goal ?? ''}" placeholder="e.g. ${useFat ? 40 : 200}"></div>
        <div class="field" style="flex:1"><label>Target date</label><input id="fdate" type="date" value="${gdate ?? ''}"></div></div>`;
    const mseg = `<div class="seg">${[['weight', 'Weight'], ['fat', 'Fat mass']].map(([k, n]) => `<button class="${metric === k ? 'on' : ''}" data-pmetric="${k}">${n}</button>`).join('')}</div>`;
    const seg = mseg + `<div class="seg">${RANGES.map(([k, n]) => `<button class="${(state.progRange || '90') === k ? 'on' : ''}" data-prange="${k}">${n}</button>`).join('')}</div>`;
    const win = progWindow(), t = today(), isNow = (state.progOff || 0) === 0;
    const nav = `<div class="prog-nav"><button class="icon-btn" data-poff="-1">‹</button><span>${esc(win.label)}</span><button class="icon-btn" data-poff="1" ${isNow ? 'disabled' : ''}>›</button></div>`;
    if (all.length < 3) return `<section class="card"><h2>Progress</h2>${seg}<div class="empty">Not enough weigh-ins yet.</div>${editor}</section>`;
    const fatAll = all.filter(b => b.fatLb);
    if (useFat && fatAll.length < 3) return `<section class="card"><h2>Progress</h2>${seg}<div class="empty">Not enough body-fat readings yet.</div>${editor}</section>`;
    const series = (useFat ? fatAll : all).map(b => ({ d: b.date, v: useFat ? b.fatLb : b.weight }));
    // rolling average of the last 7 readings, over the full history so window edges are smooth
    const avgAll = series.map((x, i) => { const w = series.slice(Math.max(0, i - 6), i + 1); return { d: x.d, v: w.reduce((a, b) => a + b.v, 0) / w.length }; });
    const pts = series.filter(x => x.d >= win.from && x.d <= win.to);
    const avg = avgAll.filter(x => x.d >= win.from && x.d <= win.to);
    const f1 = v => (Math.round(v * 10) / 10).toFixed(1);
    const fmtD = d => parse(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    if (pts.length < 2) return `<section class="card"><h2>Progress</h2>${seg}${nav}<div class="empty">Fewer than two weigh-ins in this period.</div>${editor}</section>`;
    const cur = avgAll[avgAll.length - 1].v;
    // pace over the last 28 days (lb/week), for the goal projection
    const fit = arr => { if (arr.length < 3) return null; const xs = arr.map(r => daysBetween(arr[0].d, r.d)), ys = arr.map(r => r.v);
      const mx = xs.reduce((a, b) => a + b, 0) / xs.length, my = ys.reduce((a, b) => a + b, 0) / ys.length, den = xs.reduce((a, x) => a + (x - mx) ** 2, 0);
      return den ? xs.reduce((a, x, i) => a + (x - mx) * (ys[i] - my), 0) / den * 7 : null; };
    const pace = fit(series.filter(x => daysBetween(x.d, t) <= 28));
    const weeksLeft = gdate ? Math.max(0, daysBetween(t, gdate) / 7) : null;
    const toGo = goal != null ? cur - goal : null;
    const need = goal != null && weeksLeft ? toGo / weeksLeft : null;
    let proj = null;
    if (goal != null && pace != null && pace < 0 && toGo > 0) proj = addDays(t, Math.round(toGo / -pace * 7));
    // where the plan on the open plan tab leads: This week = this week's goal throughout;
    // Next week onward = this week's goal until next Monday, then next week's goal. Weekly goal counted as lb of this metric.
    const isNextTab = state.planScope !== 'this', nws = nextWeekStart();
    const gThis = planFor(t)?.goal, gNext = isNextTab ? planFor(nws)?.goal : gThis;
    const hasPlan = gThis != null && gNext != null;
    // Fat mass: only part of a weight change is fat. Use the share the readings show (fat-mass trend / weight trend on the
    // same weigh-ins), last 4 weeks, else last 90 days; needs weight falling 0.25+ lb/week; kept within 0-100%.
    let fatShare = 1, shareSrc = '';
    if (useFat) {
      for (const n of [28, 90]) {
        const both = fatAll.filter(b => daysBetween(b.date, t) <= n);
        const ws = fit(both.map(b => ({ d: b.date, v: b.weight }))), fs = fit(both.map(b => ({ d: b.date, v: b.fatLb })));
        if (ws != null && fs != null && ws <= -0.25) { fatShare = Math.min(1, Math.max(0, fs / ws)); shareSrc = n === 28 ? 'last 4 weeks' : 'last 90 days'; break; }
      }
    }
    const planAt = d => { const a = Math.min(daysBetween(t, d), Math.max(0, daysBetween(t, nws))), b = Math.max(0, daysBetween(t, d) - a);
      return cur + fatShare * (gThis * a + gNext * b) / 7; };
    let planHit = null;   // date the plan reaches the goal
    if (hasPlan && goal != null && toGo > 0) {
      const a = Math.max(0, daysBetween(t, nws)), rThis = -gThis * fatShare, rNext = -gNext * fatShare, dropA = rThis * a / 7;
      if (rThis > 0 && dropA >= toGo) planHit = addDays(t, Math.ceil(toGo / rThis * 7));
      else if (rNext > 0) planHit = addDays(nws, Math.ceil((toGo - dropA) / rNext * 7));
    }
    const planEnd = gdate && gdate > t ? gdate : addDays(t, 28);
    // chart: the window, plus the run to the goal date when looking at the current period
    const showGoal = goal != null && isNow;
    const W = 340, H = 170, L = 34, R = 8, T = 10, B = 22;
    const d0 = win.from, dEnd = showGoal && gdate && gdate > win.to ? gdate : win.to;
    const span = Math.max(1, daysBetween(d0, dEnd));
    const vals = pts.map(x => x.v).concat(avg.map(x => x.v)).concat(showGoal ? [goal] : []).concat(showGoal && hasPlan ? [planAt(planEnd)] : []);
    const lo = Math.floor(Math.min(...vals) - 1), hi = Math.ceil(Math.max(...vals) + 1);
    const X = d => L + daysBetween(d0, d) / span * (W - L - R), Y = v => T + (hi - v) / (hi - lo) * (H - T - B);
    const line = a => a.map((x, i) => `${i ? 'L' : 'M'}${X(x.d).toFixed(1)},${Y(x.v).toFixed(1)}`).join(' ');
    let svg = `<svg viewBox="0 0 ${W} ${H}" class="prog">`;
    for (let k = 0; k <= 4; k++) { const v = lo + (hi - lo) * k / 4; svg += `<line x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}" class="grid"/><text x="${L - 4}" y="${Y(v) + 4}" text-anchor="end" class="ax">${Math.round(v)}</text>`; }
    svg += pts.map(x => `<circle cx="${X(x.d)}" cy="${Y(x.v)}" r="${pts.length > 120 ? 1.4 : 2.2}" class="raw"/>`).join('');
    svg += `<path d="${line(avg)}" class="avg"/>`;
    if (showGoal) {
      svg += `<line x1="${L}" x2="${W - R}" y1="${Y(goal)}" y2="${Y(goal)}" class="goal"/>`;
      if (gdate && gdate > t) svg += `<path d="M${X(t)},${Y(cur)} L${X(gdate)},${Y(goal)}" class="need"/>`;
      const segs = [];
      if (gdate && gdate > t) segs.push([X(t), Y(cur), X(gdate), Y(goal)]);
      if (pace != null) { const end = gdate && gdate > t ? gdate : addDays(t, 28); const py = Y(cur + pace * daysBetween(t, end) / 7); svg += `<path d="M${X(t)},${Y(cur)} L${X(end)},${py}" class="pace"/>`; segs.push([X(t), Y(cur), X(end), py]); }
      if (hasPlan) { const pp = [t, ...(nws > t && nws < planEnd ? [nws] : []), planEnd].map(d => [X(d), Y(planAt(d))]);
        svg += `<path d="${pp.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ')}" class="plan"/>`;
        for (let i = 1; i < pp.length; i++) segs.push([...pp[i - 1], ...pp[i]]); }
      // place "goal N" where nothing is drawn: try left, middle, right, above then below the goal line
      const obs = pts.map(x => [X(x.d), Y(x.v)]).concat(avg.map(x => [X(x.d), Y(x.v)]));
      segs.forEach(([x1, y1, x2, y2]) => { for (let k = 0; k <= 40; k++) obs.push([x1 + (x2 - x1) * k / 40, y1 + (y2 - y1) * k / 40]); });
      const txt = `goal ${goal}`, tw = txt.length * 6.6 + 4, th = 13, gy = Y(goal);
      let best = null;
      for (const [x0, anchor] of [[L + 4, 'start'], [(L + W - R) / 2 - tw / 2, 'start'], [W - R - tw, 'start']]) for (const above of [true, false]) {
        const y0 = above ? gy - 5 - th : gy + 5;
        if (y0 < T - 6 || y0 + th > H - B + 2) continue;
        const hits = obs.filter(([ox, oy]) => ox >= x0 - 4 && ox <= x0 + tw + 4 && oy >= y0 - 4 && oy <= y0 + th + 4).length;
        if (!best || hits < best.hits) best = { hits, x: x0, y: y0 + th - 3 };
        if (hits === 0) break;
      }
      if (best) svg += `<text x="${best.x.toFixed(1)}" y="${best.y.toFixed(1)}" class="ax goalt">${txt}</text>`;
    }
    svg += `<text x="${L}" y="${H - 6}" class="ax">${esc(parse(d0).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))}</text><text x="${W - R}" y="${H - 6}" text-anchor="end" class="ax">${esc(parse(dEnd).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))}</text></svg>`;
    // period summary
    const a0 = avg[0].v, a1 = avg[avg.length - 1].v, wks = Math.max(1 / 7, daysBetween(avg[0].d, avg[avg.length - 1].d) / 7);
    const delta = a1 - a0;
    const wPts = all.filter(b => b.date >= win.from && b.date <= win.to);
    const wDelta = wPts.length > 1 ? wPts[wPts.length - 1].weight - wPts[0].weight : null;
    let txt = `<b>${esc(win.label)}:</b> ${label.toLowerCase()} ${delta <= 0 ? 'down' : 'up'} <b>${f1(Math.abs(delta))} lb</b> (${f1(Math.abs(delta) / wks)} lb/week)${wDelta != null && useFat ? `, weight ${wDelta <= 0 ? 'down' : 'up'} ${f1(Math.abs(wDelta))} lb` : ''}.`;
    if (isNow) {
      const status = need == null || pace == null ? '' : (-pace >= need ? '<b class="ok">on pace</b>' : '<b class="bad">behind pace</b>');
      txt += goal != null
        ? ` Now <b>${f1(cur)} lb</b>, <b>${f1(Math.max(0, toGo))} lb</b> from your ${goal} lb goal.
           ${need != null ? `By ${esc(fmtD(gdate))} you need <b>${f1(need)} lb/week</b>.` : 'Set a target date to see the pace you need.'}
           ${pace != null ? `Last 4 weeks: <b>${f1(-pace)} lb/week</b> ${pace <= 0 ? 'down' : 'up'}${proj ? `, goal around <b>${esc(fmtD(proj))}</b>` : ''}. ${status}` : ''}
           ${hasPlan ? `<br><span class="plan-proj">${isNextTab ? 'Next-week plan' : 'This-week plan'} (${esc(goalWords(gThis))}${gNext !== gThis ? `, then ${esc(goalWords(gNext))}` : ''}${useFat ? (shareSrc ? `; ${Math.round(fatShare * 100)}% of it fat, as in the ${shareSrc}` : '; all of it counted as fat until your weight trend shows a split') : ''}): <b>${f1(planAt(planEnd))} lb</b> by ${esc(fmtD(planEnd))}${toGo > 0 ? (planHit ? `, goal around <b>${esc(fmtD(planHit))}</b>` : ', never reaches the goal') : ''}.</span>` : ''}`
        : ` Now <b>${f1(cur)} lb</b>. Set a goal below to track pace.`;
    }
    const lastV = useFat ? f1(fatAll[fatAll.length - 1].fatLb) : all[all.length - 1].weight;
    return `<section class="card"><h2>Progress<small>last ${label.toLowerCase()} ${lastV} lb</small></h2>${seg}${nav}${svg}
      <div class="plan-legend"><span><i class="avg"></i>${label} (avg)</span>${showGoal ? '<span><i class="need"></i>Needed</span><span><i class="pace"></i>Your pace</span>' + (hasPlan ? `<span><i class="plan"></i>${isNextTab ? 'Next-week plan' : 'This-week plan'}</span>` : '') : ''}</div>
      <p class="plan-txt" style="margin-top:10px">${txt}</p>${editor}</section>`;
  }
  function settingsView() {
    const rw = rewards(), vs = visibleSlots();
    return planCard() + progressCard() + macroGoalsCard() + `<section class="card"><h2>Level ${rw.level}<small>${fmt(rw.xp)} XP</small></h2>
      <div class="level"><div class="ring" style="--p:${rw.pct}"><span>${rw.level}</span></div>
      <div>${fmt(rw.toNext)} XP to level ${rw.level + 1}<br><small style="color:var(--muted)">Streak ${rw.st} days · best ${rw.best}</small></div></div></section>
      <section class="card"><h2>Badges</h2><div class="badges">${rw.badges.map(([e, n, got]) => `<div class="badge ${got ? 'got' : ''}"><span class="e">${e}</span>${esc(n)}</div>`).join('')}</div>
      <div class="sub" style="margin:10px 0 0">XP: 10 per day logged, +10 for done, +15 for done under budget, +25 per week of streak</div></section>`;
  }
  function lastSyncText() {
    const t = load('lastSync', '') || state.data.serverTime;
    return t ? new Date(t).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'not yet';
  }
  function prefsView() {
    const vs = visibleSlots();
    return `<section class="card"><h2>Sync</h2><div class="sub" style="text-align:left;margin:0 0 4px">${state.queue.length ? `${state.queue.length} change${state.queue.length === 1 ? '' : 's'} waiting to save (next: ${esc(state.queue[0].action)}${state.queue[0].tries ? `, tried ${state.queue[0].tries}×` : ''})` : 'All changes saved'}${state.error ? ` · last error: ${esc(state.error)}` : ''}${load('failed', []).length ? ` · ${load('failed', []).length} set aside` : ''}</div>
      <div class="sub" id="lastsync" style="text-align:left;margin:0 0 10px">${state.syncing || state.fetching > 0 ? 'Syncing now…' : `Last sync ${esc(lastSyncText())}`}</div>
      <button class="btn big" id="syncbtn" data-act="refresh">${state.syncing || state.fetching > 0 ? 'Syncing…' : '⟳ Sync now'}</button></section>
      <section class="card"><h2>Meal sections</h2>${ALL_SLOTS.map(s => `<div class="toggle-row"><span>${s}</span><button class="switch ${vs.includes(s) ? 'on' : ''}" data-slot="${s}"></button></div>`).join('')}</section>
      <section class="card"><h2>Extras</h2><div class="toggle-row"><span>Track water</span><button class="switch ${waterOn() ? 'on' : ''}" data-act="water"></button></div>
        <div class="toggle-row"><span>Show progress against my target<small class="toggle-sub">Exercise shows as extra on top</small></span><button class="switch ${targetFirst() ? 'on' : ''}" data-act="targetfirst"></button></div></section>
      ${watchCard()}
      <section class="card"><h2>About</h2><div class="sub" style="margin:0">App version ${esc(load('version', '?'))} · Data: Food_Log sheet · ${state.data.foods.length.toLocaleString()} foods</div><button class="news-line" data-act="news">What's new${newsUnread() ? '<i class="news-dot" aria-label="unread"></i>' : ''}<span>›</span></button></section>`;
  }

  // ---------- Apple Watch (Health Auto Export) ----------
  // Health Auto Export on the iPhone posts workouts to the sheet script (?source=hae), which adds Source 'Apple Watch' rows (id AW-<start>).
  function watchCard() {
    const last = state.data.exercise.filter(e => e.source === 'Apple Watch').sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(b.id).localeCompare(String(a.id)))[0];
    return `<section class="card"><h2>⌚️ Apple Watch</h2>
      <div class="sub" style="text-align:left;margin:0">Last watch workout received: ${last ? `${esc(dayLabel(last.date))}, ${esc(last.name)}, ${fmt(last.cal)} cal` : 'none yet'}</div>
      <div class="sub" style="text-align:left;margin:6px 0 0">Health Auto Export on ${PERSON === 'Josh' ? 'your' : `${esc(PERSON)}’s`} iPhone uses its own watch-only link (it can’t open the app). Josh gets it when he makes new keys.</div></section>`;
  }
  async function copyText(t, label) {
    try { await navigator.clipboard.writeText(t); toast(`${label} copied`); }
    catch (e) { window.prompt(`Copy the ${label.toLowerCase()}`, t); }
  }

  // ---------- what's new ----------
  // newest version in changelog.json; known after the sheet is opened, or from version.json (bumped in the same commit)
  const newsUnread = () => { const v = load('latestNews', null) || load('version', null); return !!v && load('newsSeen', null) !== v; };
  async function openNews() {
    openModal({ type: 'news', entries: null, err: '' });
    const m = state.modal;
    try {
      const j = await (await fetch('../changelog.json?t=' + Date.now(), { cache: 'no-store' })).json();
      m.entries = (j && j.entries) || [];
      if (m.entries[0]) { save('latestNews', m.entries[0].version); save('newsSeen', m.entries[0].version); }
    } catch (e) { m.err = 'Could not load the change log: ' + e.message; }
    if (state.modal === m) renderModal();
  }
  function newsSheet(m) {
    const body = m.err ? `<div class="empty">${esc(m.err)}</div>`
      : !m.entries ? '<div class="empty">Loading…</div>'
      : !m.entries.length ? '<div class="empty">Nothing yet.</div>'
      : m.entries.map(e => `<div class="news-entry"><h4>${esc(fmtNewsDate(e.date))}</h4><ul>${(e.items || []).map(i => `<li>${esc(i)}</li>`).join('')}</ul></div>`).join('');
    return head("What's new") + `<div class="sheet-body">${body}</div>`;
  }
  const fmtNewsDate = d => { try { return parse(d).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }); } catch (e) { return d; } };

  // ---------- modals ----------
  function openModal(m) { state.modal = m; renderModal(); }
  function closeModal() { stopScan(); state.modal = null; const o = $('#overlay'); if (o) o.remove(); document.documentElement.classList.remove('modal-open'); render(); }
  // Keep the sheet inside the visible area when the iPhone keyboard is up (visualViewport shrinks; vh doesn't)
  function fitOverlay() {
    const o = $('#overlay'), vv = window.visualViewport; if (!o || !vv) return;
    o.style.top = vv.offsetTop + 'px'; o.style.height = vv.height + 'px'; o.style.bottom = 'auto';
    requestAnimationFrame(revealFocused);
  }
  // iOS scrolls the page (not the sheet's own scroller) to the focused field, and the sheet shrinks after that,
  // so a field near the bottom (e.g. Amount) ends up behind the keyboard bar. Scroll it into the sheet's visible part.
  function revealFocused() {
    const a = document.activeElement, o = $('#overlay');
    if (!o || !a || !o.contains(a) || !a.matches('input, textarea, select')) return;
    const body = a.closest('.sheet-body'); if (!body) return;
    const br = body.getBoundingClientRect(), ar = a.getBoundingClientRect(), pad = 40;
    if (ar.bottom > br.bottom - pad) body.scrollTop += Math.min(ar.bottom - br.bottom + pad, ar.top - br.top - pad);
    else if (ar.top < br.top + 8) body.scrollTop -= br.top + 8 - ar.top;
  }
  if (window.visualViewport) { visualViewport.addEventListener('resize', fitOverlay); visualViewport.addEventListener('scroll', fitOverlay); }
  document.addEventListener('focusin', () => { setTimeout(revealFocused, 60); setTimeout(revealFocused, 400); });
  function renderModal() {
    let o = $('#overlay');
    if (!o) { o = document.createElement('div'); o.id = 'overlay'; o.className = 'overlay'; document.body.appendChild(o);
      o.addEventListener('click', e => { if (e.target === o) closeModal(); }); }
    const m = state.modal;
    const body = m.type === 'add' ? addSheet(m) : m.type === 'food' ? foodSheet(m) : m.type === 'entry' ? entrySheet(m)
      : m.type === 'quick' ? quickSheet(m) : m.type === 'ex' ? exSheet(m) : m.type === 'meal' ? mealSheet(m) : m.type === 'tell' ? tellSheet(m) : m.type === 'scan' ? scanSheet(m) : m.type === 'sched' ? schedSheet(m) : m.type === 'savemeal' ? saveMealSheet(m) : m.type === 'copy' ? copySheet(m) : m.type === 'news' ? newsSheet(m) : m.type === 'coach' ? coachSheet(m) : m.type === 'delmeal' ? delMealSheet(m)
      : m.type === 'wzswap' ? wzSwapSheet(m) : m.type === 'wzpull' ? wzPullSheet(m) : m.type === 'wzapply' ? wzApplySheet(m) : m.type === 'wzsave' ? wzSaveSheet(m) : m.type === 'wzplans' ? wzPlansSheet(m) : m.type === 'wztol' ? wzTolSheet(m) : '';
    // While searching, swap only the results so the search box (and the iPhone keyboard) stay put
    if (m.type === 'add' && o._m === m && o._tab === m.tab && o._slot === m.slot && $('#addres') && $('#q')) {
      const tmp = document.createElement('div'); tmp.innerHTML = body;
      const nr = tmp.querySelector('#addres');
      if (nr) { $('#addres').replaceWith(nr); bindModal(); return; }
    }
    o._m = m; o._tab = m.tab; o._slot = m.slot;
    const keepSearch = $('#q') && document.activeElement === $('#q');
    const pos = keepSearch ? $('#q').selectionStart : null;
    o.innerHTML = `<div class="sheet ${m.type === 'add' ? 'tall' : ''}">${body}</div>`;
    document.documentElement.classList.add('modal-open'); fitOverlay();
    bindModal();
    if (keepSearch && $('#q')) { $('#q').focus(); try { $('#q').setSelectionRange(pos, pos); } catch (e) {} }
  }
  const head = (title, back) => `<div class="sheet-head">${back ? '<button class="icon-btn" data-m="back">‹</button>' : ''}<h3>${esc(title)}</h3><button class="icon-btn" data-m="close">✕</button></div>`;

  // The meal comes from the "+ Add food" button that was tapped, so the sheet just names it
  const addTitle = m => wizOf(m) ? `Add to ${m.slot} · plan` : `Add to ${m.slot || defaultSlot()}${state.date === today() ? '' : ' · ' + dayLabel(state.date)}`;
  // ---------- Search tags (2026-12-15): tap a suggested brand or common word to pin it as a chip in the search box ----------
  const tagHit = (g, f) => g.kind === 'brand' ? String(f.brand || '').trim().toLowerCase() === g.v : (f.name || '').toLowerCase().includes(g.v);
  let fcCache = null;
  function foodCounts() {   // times each food was eaten in the loaded year
    const log = state.data.log; if (fcCache && fcCache.log === log && fcCache.n === log.length) return fcCache.map;
    const map = new Map(), t = today();
    for (const l of log) if (l.food && l.date <= t && !isPlanned(l)) map.set(l.food, (map.get(l.food) || 0) + 1);
    fcCache = { log, n: log.length, map }; return map;
  }
  const STOP = new Set('with without from that this and the each into your large small medium regular serving servings piece pieces slice slices plain style original cooked fresh whole half sauce side order cups ounce ounces grams'.split(' '));
  let cwCache = null;
  function commonWords() {   // words from the names of foods he eats most (eaten rows, loaded year), brand names left out
    const log = state.data.log; if (cwCache && cwCache.log === log && cwCache.n === log.length) return cwCache.list;
    const brands = new Set(state.data.foods.map(f => String(f.brand || '').trim().toLowerCase()).filter(Boolean));
    const brandWords = new Set([...brands].flatMap(b => b.split(/[^a-z]+/)));
    const cnt = new Map(), t = today();
    for (const l of log) {
      if (!l.date || l.date > t || isPlanned(l)) continue;
      const f = l.food && I().foodById.get(l.food), name = (f ? f.name : l.name) || '';
      for (const w of new Set(name.toLowerCase().replace(/['’]/g, '').match(/[a-z]{4,}/g) || [])) {
        if (STOP.has(w) || brandWords.has(w)) continue;
        cnt.set(w, (cnt.get(w) || 0) + 1);
      }
    }
    const list = [...cnt].filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1]);
    cwCache = { log, n: log.length, list }; return list;
  }
  function tagSuggest(m) {   // the drop-down under the search box: matching brands, then common words
    const words = (m.q || '').toLowerCase().split(/\s+/).filter(Boolean), last = words[words.length - 1] || '';
    if (last.length < 2 || /\s$/.test(m.q || '')) return '';
    const tags = m.tags || [], have = new Set(tags.map(g => g.kind + '|' + g.v));
    const per = new Map();
    for (const f of state.data.foods) { const b = String(f.brand || '').trim(); if (b) { const k = b.toLowerCase(); const o = per.get(k) || { label: b, n: 0 }; o.n++; per.set(k, o); } }
    const fc = foodCounts(), eatenBy = new Map();
    for (const f of state.data.foods) { const k = String(f.brand || '').trim().toLowerCase(); if (k) eatenBy.set(k, (eatenBy.get(k) || 0) + (fc.get(f.id) || 0)); }
    const starts = s => s.startsWith(last) || s.split(/[^a-z0-9]+/).some(w => w.startsWith(last));
    const brands = [...per].filter(([k]) => starts(k) && !have.has('brand|' + k) && !tags.some(g => g.kind === 'brand'))
      .sort((a, b) => (eatenBy.get(b[0]) || 0) - (eatenBy.get(a[0]) || 0) || a[1].label.localeCompare(b[1].label)).slice(0, 3)
      .map(([k, o]) => ({ kind: 'brand', v: k, label: o.label, sub: `Brand · ${o.n} food${o.n === 1 ? '' : 's'}` }));
    const common = commonWords().filter(([w]) => w.startsWith(last) && !have.has('word|' + w)).slice(0, 3)
      .map(([w, n]) => ({ kind: 'word', v: w, label: w.charAt(0).toUpperCase() + w.slice(1), sub: 'Common word' }));
    const opts = brands.concat(common); m._tagOpts = opts;
    if (!opts.length) return '';
    const hl = s => { const i = s.toLowerCase().indexOf(last); return i < 0 ? esc(s) : esc(s.slice(0, i)) + '<b>' + esc(s.slice(i, i + last.length)) + '</b>' + esc(s.slice(i + last.length)); };
    return `<div class="tag-sug"><div class="tag-sug-h">Tap to tag your search</div>${opts.map((o, i) => `<button class="tag-opt k${o.kind}" data-tagpick="${i}"><span class="ti" aria-hidden="true">${o.kind === 'brand' ? '🏷️' : '🔎'}</span><span class="tn">${hl(o.label)}</span><small>${esc(o.sub)}</small></button>`).join('')}</div>`;
  }
  function pickTag(m, i) {
    const o = (m._tagOpts || [])[i]; if (!o) return;
    m.tags = (m.tags || []).concat({ kind: o.kind, v: o.v, label: o.label });
    m.q = (m.q || '').replace(/\S+\s*$/, '');   // the word he was typing becomes the tag
    refocusSearch();
  }
  function untag(m, i) { m.tags = (m.tags || []).filter((_, k) => k !== i); refocusSearch(); }
  function refocusSearch() {
    const o = $('#overlay'); if (o) o._m = null;   // full redraw: the chips live in the search box
    renderModal(); const q = $('#q'); if (q) { q.focus(); const n = q.value.length; try { q.setSelectionRange(n, n); } catch (e) {} }
  }
  function addSheet(m) {
    const seg = `<div class="seg">${[['foods', 'My foods'], ['meals', 'Meals'], ['quick', 'Quick entry']].map(([k, t]) => `<button class="${m.tab === k ? 'on' : ''}" data-tab="${k}">${t}</button>`).join('')}</div>`;
    let list = '';
    if (m.tab === 'foods') {
      const { score, lastQty, lastDate } = suggestions(m.slot, state.date);
      const tags = m.tags || [];
      const q = (m.q || '').trim().toLowerCase(), toks = q.split(/\s+/).filter(Boolean);
      let foods = state.data.foods;
      if (toks.length || tags.length) foods = foods.filter(f => { const n = (f.name + ' ' + (f.brand || '')).toLowerCase(); return toks.every(t => n.includes(t)) && tags.every(g => tagHit(g, f)); });
      else foods = foods.filter(f => score.has(f.id));
      // with only tags, most eaten first; otherwise the smart score as before
      const eaten = tags.length && !toks.length ? foodCounts() : null;
      foods = foods.map(f => [f, eaten ? (eaten.get(f.id) || 0) : (score.get(f.id) || 0)]).sort((a, b) => b[1] - a[1] || a[0].name.localeCompare(b[0].name)).slice(0, 60);
      const chips = tags.map((g, i) => `<span class="qtag">${esc(g.label)}<button aria-label="Remove ${esc(g.label)}" data-untag="${i}">✕</button></span>`).join('');
      const tagNote = tags.length ? `<div class="sub" style="text-align:left;margin:2px 0 4px">${toks.length ? `Showing ${esc(tags.map(g => g.label).join(' + '))} foods matching “${esc(m.q.trim())}”` : `All ${esc(tags.map(g => g.label).join(' + '))} foods, most eaten first · tap ✕ to clear`}</div>` : '';
      list = `<div class="qty-row"><div class="qbox${tags.length ? ' tagged' : ''}">${chips}<input id="q" class="search" type="search" enterkeyhint="search" placeholder="${tags.length ? 'Type to narrow' : 'Search your foods'}" value="${esc(m.q || '')}" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"></div><button class="btn ghost" style="margin-bottom:8px" data-m="scan">📷 Scan</button></div><div id="addres">
        ${tagSuggest(m)}${tagNote}
        ${!toks.length && !tags.length ? `<div class="sub" style="text-align:left;margin:4px 0">Suggested for ${esc(m.slot)} · ${isWeekend(state.date) ? 'weekend' : 'weekday'}</div>` : foods.length ? `<div class="mine-head">⭐ Your foods</div>` : ''}
        ${foods.map(([f]) => { const d = defaultAmount(f, lastQty.get(f.id)), ld = lastDate.get(f.id);
          const cal = nutrFor(f, d.qty, d.unit).cal;
          return `<button class="pick" data-food="${esc(f.id)}"><div class="nm"><div>${esc(f.name)}${f.est ? '<span class="est">EST</span>' : ''}</div>
          <small>${f.brand ? `<span class="brand">${esc(f.brand)}</span>` : ''}${+Number(d.qty).toFixed(2)} ${esc(d.unit)}${ld ? ` · last ${esc(shortDay(ld))}` : ''}</small></div><div class="cal">${fmt(cal)}</div></button>`; }).join('')}
        ${usdaBlock(m, toks.length ? [...tags.map(g => g.label.toLowerCase()), q].join(' ') : '', foods.length)}</div>`;
    } else if (m.tab === 'meals') {
      const q = (m.q || '').trim().toLowerCase(), toks = q.split(/\s+/).filter(Boolean);
      const hit = (name, items) => { const t = mealText(name, items); return toks.every(k => t.includes(k)); };
      const saved = savedMeals().filter(g => !toks.length || hit(g.name, g.items));
      const meals = pastMeals(m.slot, state.date, toks.length > 0).filter(g => !toks.length || hit('', g.items)).slice(0, 60);
      const brands = its => { const b = [...new Set(its.map(brandOf).filter(Boolean))]; return b.map(brandTag).join(''); };
      const res = (saved.length ? `<div class="sub" style="text-align:left;margin:4px 0">Saved meals</div>` + saved.map((g, i) => `<button class="pick" data-smeal="${i}"><div class="nm"><div>⭐ ${esc(g.name)}</div>
        <small>${brands(g.items)}${g.items.length} items · ${esc(g.items.map(x => x.name).join(', '))}</small></div><div class="cal">${fmt(g.items.reduce((a, x) => a + (x.cal || 0), 0))}</div></button>`).join('') + (meals.length ? `<div class="sub" style="text-align:left;margin:12px 0 4px">${toks.length ? 'Past meals' : 'Recent meals'}</div>` : '') : '') + meals.map((g, i) => `<button class="pick" data-meal="${i}"><div class="nm"><div>${esc(g.items.map(x => x.name).join(', '))}</div>
        <small>${brands(g.items)}${esc(g.meal)} · ${esc(dayLabel(g.date))}${String(g.date).slice(0, 4) !== today().slice(0, 4) ? ' ' + String(g.date).slice(0, 4) : ''}${g.count > 1 ? ` · had ${g.count}×` : ''}</small></div><div class="cal">${fmt(g.items.reduce((a, x) => a + x.cal, 0))}</div></button>`).join('')
        || `<div class="empty">${toks.length ? 'No meals match. Search looks back a year.' : 'No past meals yet.'}</div>`;
      list = `<input id="q" class="search" type="search" enterkeyhint="search" placeholder="Search meals (e.g. turkey)" value="${esc(m.q || '')}" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"><div id="addres">${res}</div>`;
      m._meals = meals; m._saved = saved;
    } else {
      return head(addTitle(m)) + `<div class="sheet-body">${seg}${quickForm(m)}</div>`;
    }
    return head(addTitle(m)) + `<div class="sheet-body">${seg}${list}</div>`;
  }
  // ---------- USDA FoodData Central type-ahead (via the sheet script's foodSearch, which holds the key) ----------
  const titleCase = t => t === t.toUpperCase() ? t.toLowerCase().replace(/\b([a-z])/g, c => c.toUpperCase()) : t;
  function usdaBlock(m, q, nLocal) {
    if (q.length < 3) return nLocal ? '' : `<div class="empty">No match. Try Quick entry and Claude will look it up.</div>`;
    const u = m._usda && m._usda.q === q ? m._usda : null;
    if (!u) { if (m._usdaPending !== q) setTimeout(() => usdaSearch(m, q), 0); return usdaHead('Searching the USDA food database…'); }
    const mine = new Set(state.data.foods.map(f => (f.name + '|' + (f.brand || '')).toLowerCase()));
    const list = u.foods.filter(x => !mine.has((titleCase(x.name) + '|' + titleCase(x.brand || '')).toLowerCase()));
    m._usdaList = list;
    if (!list.length) return nLocal ? '' : `<div class="empty">No match${u.err ? '' : ' here or in USDA'}. Try Quick entry and Claude will look it up.</div>`;
    return usdaHead('Not in your foods yet · tap one to add it') + `<div class="usda-list">` + list.map((x, i) => {
      const per = x.servingG ? `1 serving${x.servingText ? ' (' + esc(x.servingText) + ')' : ''} · ${r0(x.servingG)} g` : '100 g', cal = x.per100.cal * (x.servingG || 100) / 100;
      return `<button class="pick usda" data-usda="${i}"><div class="nm"><div>${esc(titleCase(x.name))}</div><small>${x.brand ? `<span class="brand">${esc(titleCase(x.brand))}</span>` : ''}${per}</small></div><div class="cal">${fmt(cal)}</div><span class="usda-add">＋</span></button>`; }).join('') + `</div>`;
  }
  const usdaHead = sub => `<div class="usda-head"><b>🔎 USDA food database</b><span>${esc(sub)}</span></div>`;
  async function usdaSearch(m, q) {
    m._usdaPending = q;
    let res;
    try { const j = await api('foodSearch', { q }); res = { q, foods: j.foods || [] }; } catch (e) { res = { q, foods: [], err: true }; }
    if (m._usdaPending !== q) return;
    m._usda = res;
    if (state.modal === m && (m.q || '').trim().toLowerCase() === q) renderModal();
  }
  function addUsdaFood(x, m) {
    const per = v => v == null ? null : Math.round(v / 100 * 1000) / 1000;
    const f = { id: uid('tmp'), tempId: '', name: titleCase(x.name), brand: titleCase(x.brand || ''), unit: 'Gram', per: 1,
      cal: per(x.per100.cal), pro: per(x.per100.pro), fib: per(x.per100.fib), carb: per(x.per100.carb), fat: per(x.per100.fat),
      barcode: '', source: 'USDA ' + x.fdcId, est: false };
    f.tempId = f.id; f.defQty = x.servingG || 100;
    state.data.foods.push(f); enqueue('addFood', { food: { ...f } });
    if (x.servingG) {
      const sv = { food: f.id, unit: 'Serving', grams: x.servingG, id: uid('S') };
      sv.local = Date.now(); (state.data.servings = state.data.servings || []).push(sv);
      enqueue('append', { tab: 'Servings', headers: ['FoodID', 'Unit', 'Grams', 'Note', 'EntryID'], rows: [{ FoodID: f.id, Unit: 'Serving', Grams: sv.grams, Note: 'USDA serving' + (x.servingText ? ' (' + x.servingText + ')' : ''), EntryID: sv.id }] });
    }
    persist();
    state.modal = { type: 'food', food: f.id, qty: x.servingG ? 1 : 100, unit: x.servingG ? 'Serving' : 'Gram', slot: m.slot || defaultSlot(), back: m }; renderModal();
  }
  function quickForm(m) {
    return `<div class="field"><label>What did you eat?</label><input id="qname" placeholder="e.g. chicken burrito, Mexican place" value="${esc(m.qname || '')}"></div>
      <div class="field"><label>Calories (optional)</label><input id="qcal" type="number" inputmode="numeric" placeholder="Blank = your dietitian estimates"></div>
      <div class="quick-btns"><button class="btn big" data-m="quicksure">✓ Add · I'm sure of the calories</button>
      <button class="btn big ghost" data-m="quicksave">Add · my dietitian can adjust</button></div>
      <div class="sub" style="margin-top:10px">It's saved to your foods so you can pick it next time. Your dietitian fills in protein, carbs and fat, and only changes the calories if you let them (or left it blank).</div>`;
  }
  // ---------- unit families (convertible units, like Lose It!) ----------
  const FAMILIES = {
    weight: { Gram: 1, Ounce: 28.3495, Pound: 453.592, Kilogram: 1000 },
    volume: { Teaspoon: 4.929, Tablespoon: 14.787, 'Fluid Ounce': 29.574, Cup: 236.59, Milliliter: 1, Liter: 1000 }
  };
  const UNIT_ALIAS = { gram: 'Gram', grams: 'Gram', g: 'Gram', ounce: 'Ounce', ounces: 'Ounce', oz: 'Ounce', pound: 'Pound', pounds: 'Pound', lb: 'Pound',
    kilogram: 'Kilogram', kg: 'Kilogram', teaspoon: 'Teaspoon', teaspoons: 'Teaspoon', tsp: 'Teaspoon', tablespoon: 'Tablespoon', tablespoons: 'Tablespoon', tbsp: 'Tablespoon',
    'fluid ounce': 'Fluid Ounce', 'fluid ounces': 'Fluid Ounce', 'fl oz': 'Fluid Ounce', cup: 'Cup', cups: 'Cup', milliliter: 'Milliliter', ml: 'Milliliter', liter: 'Liter', l: 'Liter' };
  const canonUnit = u => UNIT_ALIAS[String(u || '').toLowerCase().trim()] || u;
  function familyOf(u) { const c = canonUnit(u); for (const [k, m] of Object.entries(FAMILIES)) if (m[c]) return { name: k, map: m, unit: c }; return null; }
  // amount in `unit` expressed in the food's own unit (null if they can't convert)
  // newest row per unit wins (edits are new rows); a 0 g newest row means the serving was removed
  const servingsFor = f => { if (!f) return []; const last = new Map();
    (state.data.servings || []).forEach(x => { if (x.food === f.id) { const k = x.unit.toLowerCase(); last.delete(k); last.set(k, x); } });
    return [...last.values()].filter(x => x.grams > 0); };
  // what a serving is called on screen: its name (Cookie) or its unit (Serving); plural for counts other than 1
  const svName = (sv, n) => { const b = (sv && sv.name) || (sv ? sv.unit : 'Serving'); return n == null || Math.abs(n - 1) < 1e-9 || /s$/i.test(b) ? b : b + 's'; };
  const servingOf = (f, unit) => servingsFor(f).find(x => x.unit.toLowerCase() === String(unit || '').toLowerCase().replace(/ \(.*\)$/, ''));
  // Starting amount for a food: restaurant foods with a known serving open at 1 serving; otherwise last amount used, else a saved serving, else its base unit.
  function defaultAmount(f, lq) {
    const svS = servingOf(f, 'Serving');
    if (f.brand && svS) return { qty: 1, unit: svS.unit, sv: svS };
    if (lq) { const sv = servingOf(f, lq.unit); return { qty: +Number(lq.qty).toFixed(2), unit: sv ? sv.unit : canonUnit(lq.unit), sv }; }
    const sv = servingsFor(f)[0];
    return sv ? { qty: 1, unit: sv.unit, sv } : { qty: f.per, unit: canonUnit(f.unit) };
  }
  const shortDay = d => { const n = daysBetween(d, today()); return n === 0 ? 'today' : n === 1 ? 'yesterday' : n < 7 ? `${n} days ago` : parse(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(d.slice(0, 4) !== today().slice(0, 4) ? { year: 'numeric' } : {}) }); };
  function gramsToFoodUnits(f, grams) {
    const fam = familyOf(f.unit);
    if (fam && fam.name === 'weight') return grams / fam.map[fam.unit];
    const own = servingOf(f, f.unit); if (own) return grams / own.grams;
    const gpu = gramsPerUnitRaw(f); return gpu ? grams / gpu : null;
  }
  function toFoodUnits(f, qty, unit) {
    if (!unit || canonUnit(unit) === canonUnit(f.unit)) return Number(qty) || 0;
    const sv = servingOf(f, unit);
    if (sv) { const v = gramsToFoodUnits(f, (Number(qty) || 0) * sv.grams); if (v != null) return v; }
    const a = familyOf(unit), b = familyOf(f.unit);
    if (!a || !b || a.name !== b.name) return Number(qty) || 0;
    return (Number(qty) || 0) * a.map[a.unit] / b.map[b.unit];
  }
  function nutrFor(f, qty, unit) {
    const k = toFoodUnits(f, qty, unit) / f.per, n = v => v == null ? null : v * k;
    return { cal: f.cal * k, pro: n(f.pro), fib: n(f.fib), carb: n(f.carb), fat: n(f.fat) };
  }
  const FRACTIONS = [['¼', .25], ['⅓', 1 / 3], ['½', .5], ['⅔', 2 / 3], ['¾', .75]];
  function unitOptions(f) {
    const fam = familyOf(f.unit), sv = servingsFor(f).filter(x => x.unit.toLowerCase() !== String(f.unit).toLowerCase());
    const opts = fam ? Object.keys(fam.map) : [f.unit];
    return opts.concat(sv.map(x => x.unit));
  }
  // one-tap serving counts when a food has a saved serving
  function svq(f) {
    const sv = servingsFor(f).find(x => x.unit.toLowerCase() !== String(f.unit).toLowerCase());
    if (!sv) return '';
    return `<div class="svq"><span>${esc(svName(sv, 2))}:</span>${[1, 2, 3, 4].map(n => `<button class="btn ghost" data-svq="${n}" data-svu="${esc(sv.unit)}">${n}</button>`).join('')}</div>`;
  }
  function amountControls(f, qty, unit, idQ, idU) {
    const opts = unitOptions(f), cur = servingOf(f, unit) ? servingOf(f, unit).unit : canonUnit(unit || f.unit);
    const label = u => { const sv = servingOf(f, u); return sv && u.toLowerCase() !== String(f.unit).toLowerCase() ? `${svName(sv)} (${r1(sv.grams)} g)` : u; };
    const sel = opts.length > 1 ? `<select id="${idU}" class="unit-sel">${opts.map(u => `<option value="${esc(u)}" ${u === cur ? 'selected' : ''}>${esc(label(u))}</option>`).join('')}</select>` : `<span class="unit-fixed">${esc(f.unit)}</span>`;
    const curFam = familyOf(cur);
    const fr = curFam ? '' : `<div class="fracs">${FRACTIONS.map(([t, v]) => `<button class="btn ghost" data-frac="${v}">${t}</button>`).join('')}</div>`;
    const saveSv = idQ === 'fqty' ? servingRow(f) : '';
    return `<div class="field"><label>Amount</label><div class="stepper"><button class="btn ghost" data-step="-1">−</button><input id="${idQ}" type="number" inputmode="decimal" step="any" value="${esc(+Number(qty).toFixed(2))}"><button class="btn ghost" data-step="1">+</button></div>
      <div class="unit-row">${sel}</div>${svq(f)}${fr}${saveSv}</div>`;
  }

  // Serving size, kept apart from Amount: a line with ✎ when the food has one, a "Set a serving size" link when it could have one,
  // and while editing a labelled box with name, grams, a live preview, a check on tiny sizes and Remove
  function servingRow(f) {
    const m = state.modal || {}, sv = servingOf(f, 'Serving'), canAdd = familyOf(f.unit)?.name === 'weight';
    if (!m.svEdit) {
      if (sv) return `<div class="sv-line"><span>1 ${esc(svName(sv).toLowerCase())} = ${r1(sv.grams)} g</span><button class="btn ghost" data-m="svedit">✎ Edit serving</button></div>`;
      return canAdd ? `<button class="sv-add" data-m="svedit">＋ Set a serving size <small>(e.g. 1 cookie = 24 g)</small></button>` : '';
    }
    const e = m.svEdit;
    return `<div class="sv-edit"><div class="sv-title">${sv ? 'Change' : 'Set'} the size of 1 serving</div>
      <div class="sv-grid"><label>Name <small>(optional)</small><input id="svname" value="${esc(e.name)}" placeholder="Serving" autocomplete="off" autocapitalize="words" enterkeyhint="next"></label>
      <label>Grams in 1 serving<input id="svg" type="number" inputmode="decimal" step="any" value="${esc(e.grams)}" placeholder="e.g. 24"></label></div>
      <div class="sv-prev" id="svprev">${svPreview(f, e.name, e.grams)}</div>
      ${e.warn ? `<div class="sv-warn" id="svwarn">${esc(e.warn)}</div>` : ''}
      <div class="sv-btns"><button class="btn" data-m="savesv">${e.warn ? 'Yes, save it' : 'Save serving'}</button><button class="btn ghost" data-m="svcancel">Cancel</button>
      ${sv ? '<button class="danger" data-m="svremove">Remove serving</button>' : ''}</div></div>`;
  }
  function svPreview(f, name, grams) {
    const g = Number(grams); if (!(g > 0)) return 'Enter the grams in one serving';
    const cal = nutrFor(f, g, 'Gram').cal;
    return `1 ${esc((String(name || '').trim() || 'serving').toLowerCase())} = ${r1(g)} g · ${fmt(cal)} cal`;
  }
  // a serving this small is almost always a count typed in the wrong box
  const svWarnText = g => g < 5 ? `${r1(g)} g is about a pinch. If you meant ${r1(g)} serving${g === 1 ? '' : 's'}, enter the grams in one serving instead.` : '';

  // ---------- unit insight ----------
  const WEIGHT_G = { gram: 1, grams: 1, g: 1, ounce: 28.35, ounces: 28.35, oz: 28.35, pound: 453.6, pounds: 453.6, lb: 453.6, kilogram: 1000, kg: 1000 };
  const normName = n => String(n || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  // grams in one unit of a food: a weight unit converts directly; otherwise match a gram-based entry of the same food by calories
  function gramsPerUnit(f) {
    if (!f) return null;
    const own = servingOf(f, f.unit); if (own) return own.grams;
    return gramsPerUnitRaw(f);
  }
  function gramsPerUnitRaw(f) {
    if (!f) return null;
    const w = WEIGHT_G[String(f.unit || '').toLowerCase()];
    if (w) return w;
    if (!(f.cal > 0)) return null;
    const key = normName(f.name);
    const g = state.data.foods.find(x => x !== f && normName(x.name) === key && WEIGHT_G[String(x.unit || '').toLowerCase()] && x.cal > 0);
    if (!g) return null;
    const calPerGram = g.cal / g.per / WEIGHT_G[String(g.unit).toLowerCase()];
    return (f.cal / f.per) / calPerGram;
  }
  // Brand / restaurant editor for a food (on the food, so every log of it follows). Suggestions = brands already used.
  const allBrands = () => [...new Set(state.data.foods.map(x => String(x.brand || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  function brandField(f, own) {
    return `<div class="field"><label>Brand / restaurant</label><input id="ebrand" list="brandlist" value="${esc(f.brand || '')}" placeholder="e.g. McDonald's" autocomplete="off" autocorrect="off" autocapitalize="words" spellcheck="false" enterkeyhint="done">
      <datalist id="brandlist">${allBrands().map(b => `<option value="${esc(b)}">`).join('')}</datalist>
      <div class="sub" style="text-align:left;margin-top:4px">Applies to every time you log ${esc(f.name)}.</div>
      ${own ? '<button class="btn big" data-m="brandsave" style="margin-top:8px">Save name &amp; brand</button>' : ''}</div>`;
  }
  // Name editor for a food: renames the saved food, so every log of it (past and future, both people) follows
  function nameField(f) {
    return `<div class="field"><label>Name</label><input id="ename" value="${esc(f.name || '')}" autocomplete="off" autocapitalize="words" enterkeyhint="done">
      <div class="sub" style="text-align:left;margin-top:4px">Renames it everywhere it's logged.</div></div>`;
  }
  function saveName(f) {
    const inp = $('#ename'); if (!f || !inp) return false;
    const v = inp.value.trim().replace(/\s+/g, ' ');
    if (!v || v === String(f.name || '').trim()) return false;
    f.name = v;
    state.data.log.forEach(l => { if (l.food === f.id) l.name = v; });
    enqueue('update', { tab: 'Foods', id: f.id, values: { Name: v } });
    // every Log row of this food, both people, all history (needs the 2026-11-23 sheet script; skipped quietly before that)
    enqueue('updateWhere', { tab: 'Log', match: { FoodID: f.id }, values: { Food: v } }, { optional: true });
    (state.data.meals || []).forEach(ml => {
      let items; try { items = JSON.parse(ml.items || '[]'); } catch (e) { return; }
      if (!items.some(x => x.food === f.id)) return;
      items.forEach(x => { if (x.food === f.id) x.name = v; });
      ml.items = JSON.stringify(items);
      enqueue('update', { tab: 'Meals', id: ml.id, values: { 'Items (FoodID x qty)': ml.items } });
    });
    persist(); idx = null;
    return true;
  }
  // Save the typed brand onto the food; matches an existing brand's spelling when only the case differs
  function saveBrand(f) {
    const inp = $('#ebrand'); if (!f || !inp) return false;
    let v = inp.value.trim().replace(/\s+/g, ' ');
    const same = allBrands().find(b => b.toLowerCase() === v.toLowerCase()); if (same) v = same;
    if (v === String(f.brand || '').trim()) return false;
    f.brand = v; persist();
    enqueue('update', { tab: 'Foods', id: f.id, values: { 'Brand / restaurant': v } });
    return true;
  }
  function unitInfo(f, noBrand) {
    if (!f) return '';
    const gpu = gramsPerUnit(f), isG = String(f.unit).toLowerCase().startsWith('gram');
    // per 100 g for gram foods, per 1 unit otherwise
    const n = isG ? 100 : 1, k = n / f.per;
    const head = isG ? 'Per 100 g' : `Per 1 ${esc(f.unit)}${gpu ? ` (≈ ${gpu >= 10 ? r0(gpu) : Math.round(gpu * 10) / 10} g)` : ''}`;
    const m = (v, lab) => v == null ? '' : ` · ${lab} ${Math.round(v * k * 10) / 10} g`;
    const line2 = gpu && !isG ? `<br>${(Math.round(f.cal / f.per / gpu * 100) / 100).toFixed(2)} cal per gram` : '';
    return `<div class="unit-info"><b>${head}:</b> ${fmt(f.cal * k)} cal${m(f.pro, 'protein')}${m(f.fib, 'fiber')}${m(f.carb, 'carbs')}${m(f.fat, 'fat')}${line2}${f.brand && !noBrand ? `<br>${esc(f.brand)}` : ''}</div>`;
  }
  const macroText = l => ['pro', 'fib', 'carb', 'fat'].some(k => l[k] != null)
    ? `Protein ${r0(l.pro || 0)} g · Fiber ${r0(l.fib || 0)} g · Carbs ${r0(l.carb || 0)} g · Fat ${r0(l.fat || 0)} g` : '';
  function gramsField(f, qty, id) {
    const gpu = gramsPerUnit(f);
    if (!gpu || familyOf(f.unit)) return '';
    return `<div class="field"><label>Or enter grams</label><input id="${id}" type="number" inputmode="decimal" step="any" value="${r0((Number(qty) || 0) * gpu)}" data-gpu="${gpu}"></div>`;
  }

  function foodSheet(m) {
    const f = I().foodById.get(m.food); if (!f) return head('Food', true) + '<div class="sheet-body"><div class="empty">Food not found.</div></div>'; const qty = m.qty;
    const k = toFoodUnits(f, qty, m.unit) / f.per;
    return head(f.name, true) + `<div class="sheet-body">
      <div class="big-cal" id="fcal">${fmt(f.cal * k)}</div><div class="sub">calories · ${esc(m.slot)}</div>
      ${unitInfo(f)}
      ${amountControls(f, qty, m.unit, 'fqty', 'funit')}
      ${gramsField(f, qty, 'fgram')}
      <div class="sub" id="fmac">Protein ${r0((f.pro || 0) * k)} g · Fiber ${r0((f.fib || 0) * k)} g · Carbs ${r0((f.carb || 0) * k)} g · Fat ${r0((f.fat || 0) * k)} g</div>
      <button class="btn big" data-m="foodsave">Add</button></div>`;
  }
  function entrySheet(m) {
    const l = m.entry, f = l.food && I().foodById.get(l.food);
    const editable = !!l.id;
    return head(l.name) + `<div class="sheet-body"><div class="big-cal" id="ecal">${fmt(l.cal)}</div><div class="sub">${esc(l.meal)} · ${esc(qtyText(l))}${l.est ? ' · estimate' : ''}</div>
      ${unitInfo(f, true)}
      ${f ? nameField(f) : editable ? `<div class="field"><label>Name</label><input id="ename" value="${esc(l.name || '')}" autocomplete="off" autocapitalize="words" enterkeyhint="done"></div>` : ''}
      ${f ? brandField(f, !editable) : ''}
      ${editable ? `${f ? amountControls(f, l.qty, l.unit, 'eqty', 'eunit') : `<div class="field"><label>Amount (${esc(l.unit || '')})</label><div class="stepper"><button class="btn ghost" data-step="-1">−</button><input id="eqty" type="number" inputmode="decimal" step="any" value="${esc(+Number(l.qty).toFixed(2))}"><button class="btn ghost" data-step="1">+</button></div></div>`}
        ${f ? gramsField(f, l.qty, 'egram') : ''}
        <div class="sub" id="emac">${macroText(l)}</div>
        ${!f ? `<div class="field"><label>Calories</label><input id="ecalin" type="number" inputmode="numeric" value="${r0(l.cal)}"></div>` : ''}
        <div class="field"><label>Meal</label><select id="emeal">${ALL_SLOTS.map(s => `<option ${s === l.meal ? 'selected' : ''}>${s}</option>`).join('')}</select></div>
        ${isPlanned(l) ? '<button class="btn big done" data-m="entryate" style="margin-bottom:10px">✓ I ate this</button>'
          : '<button class="btn big ghost" data-m="entryplan" style="margin-bottom:10px">🕒 Move back to planned</button>'}
        <button class="btn big" data-m="entrysave">Save</button><button class="danger" data-m="entrydel">Delete entry</button>`
      : `<div class="sub">Older Lose It! entry (before Sep 21). Edit it in the sheet.</div>`}</div>`;
  }
  function quickSheet(m) { return head('Quick entry') + `<div class="sheet-body">${quickForm(m)}</div>`; }
  function exRateLine(m) {
    const r = exRate(m.name) || (m.ownRate ? { rate: m.ownRate, from: 'this entry' } : null);
    if (!r) return '<div class="sub" id="xrate">No rate yet for this activity. Enter both and it will learn.</div>';
    return `<div class="sub" id="xrate">${m.estField ? `<b class="est-note">${m.estField === 'cal' ? 'Calories' : 'Minutes'} estimated</b> · ` : 'Fill one and the other is estimated · '}${(+r.rate.toFixed(1))} cal/min (${esc(r.from)})</div>`;
  }
  const exLabel = (t, on) => `${t}${on ? ' <span class="est">EST</span>' : ''}`;
  function exForm(m, entry) {
    const future = state.date > today();
    return `<div class="qty-row"><div class="field" style="flex:1"><label id="lxmin">${exLabel('Minutes', m.estField === 'min')}</label><input id="xmin" type="number" inputmode="numeric" value="${esc(m.min ?? '')}"></div>
      <div class="field" style="flex:1"><label id="lxcal">${exLabel('Calories', m.estField === 'cal')}</label><input id="xcal" type="number" inputmode="numeric" value="${esc(m.cal ?? '')}"></div></div>
      ${exRateLine(m)}
      ${entry || wizOf(m) ? '' : `<div class="toggle-row" style="border-top:0"><span>🕒 Planned${future ? '' : ' (not done yet)'}</span><button class="switch ${m.planned ? 'on' : ''}" data-m="xplan"></button></div>`}`;
  }
  // ---------- done-exercise details: time, pace vs usual, records, and the Workout Buddy session for lifting ----------
  const LIFT = new Set(['weight lifting', 'weightlifting', 'strength training', 'weights']);
  const isLift = e => LIFT.has(exKey(e.name)) || e.source === 'Workout Buddy';
  const hm = (h, m) => { const d = new Date(2000, 0, 1, h, m); return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }); };
  function exStart(e) { const t = String(e.id || '').match(/^AW-\d{8}(\d{2})(\d{2})/); return t ? { h: +t[1], m: +t[2] } : null; }
  function exDetails(e) {
    const rows = [], st = exStart(e), k = exKey(e.name), lname = String(e.name).toLowerCase();
    const src = e.source === 'Apple Watch' ? 'your Apple Watch' : e.source === 'Workout Buddy' ? 'Workout Buddy' : '';
    if (st) { const end = st.h * 60 + st.m + r0(e.min); rows.push(`⏱ ${hm(st.h, st.m)}${e.min ? ` – ${hm(Math.floor(end / 60) % 24, end % 60)}` : ''}${src ? ` · from ${src}` : ''}`); }
    else if (src) rows.push(`From ${src}`);
    const rate = e.min > 0 && e.cal > 0 ? e.cal / e.min : 0;
    if (rate) rows.push(`🔥 ${(+rate.toFixed(1))} cal/min`);
    // same activity, done, before this one (earlier days, or earlier the same day)
    const past = state.data.exercise.filter(x => x !== e && exKey(x.name) === k && !isPlannedEx(x) && x.cal > 0 && (x.date < e.date || (x.date === e.date && String(x.id) < String(e.id))));
    const win = n => past.filter(x => x.date >= addDays(e.date, -n));
    const p90 = win(90).filter(x => x.min > 0);
    if (p90.length >= 3 && e.min > 0) {
      const am = p90.reduce((a, x) => a + x.min, 0) / p90.length, ar = p90.reduce((a, x) => a + x.cal / x.min, 0) / p90.length;
      const dm = r0(e.min - am), dr = rate && ar ? Math.round((rate / ar - 1) * 100) : 0;
      rows.push(`📊 Your usual ${esc(lname)}: ${r0(am)} min, ${(+ar.toFixed(1))} cal/min (last 90 days, ${p90.length} times)${dm ? ` · this one ${Math.abs(dm)} min ${dm > 0 ? 'longer' : 'shorter'}` : ''}${Math.abs(dr) >= 5 ? `, ${Math.abs(dr)}% ${dr > 0 ? 'harder' : 'easier'}` : ''}`);
    }
    // records: the longest window this entry tops
    const best = (key, label) => { for (const n of [365, 90, 30]) { const w = win(n); if (w.length >= 2 && w.every(x => key(x) < key(e))) return `🏆 ${label.replace('#', esc(lname))} in ${n === 365 ? 'a year' : n + ' days'}`; } return ''; };
    [best(x => x.min || 0, 'Longest #'), best(x => x.cal || 0, 'Most calories for #'), rate ? best(x => x.min > 0 ? x.cal / x.min : 0, 'Highest cal/min for #') : ''].filter(Boolean).forEach(r => rows.push(r));
    const ws = weekStart(e.date), wk = [...past.filter(x => x.date >= ws), e].filter(x => x.date >= ws && x.date <= addDays(ws, 6));
    const order = list => list.sort((a, b) => a.date.localeCompare(b.date) || String(a.id).localeCompare(String(b.id))).indexOf(e) + 1;
    const dayN = order([...past.filter(x => x.date === e.date), e]), wkN = order(wk);
    if (dayN > 1) rows.push(`📅 ${ordinal(dayN)} ${esc(lname)} of the day${wkN > dayN ? `, ${ordinal(wkN)} this week` : ''}`);
    else if (wkN > 1) rows.push(`📅 ${ordinal(wkN)} ${esc(lname)} this week`);
    let h = rows.length ? `<div class="ex-details">${rows.map(r => `<div>${r}</div>`).join('')}</div>` : '';
    if (isLift(e)) h += liftDetails(e);
    return h;
  }
  const ordinal = n => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
  // Workout Buddy sets, read-only through the Food Log script (readWB); cached for the session
  let wbSets = null, wbLoading = false, wbFailed = false;
  async function loadWB() {
    if (wbLoading || wbSets) return; wbLoading = true;
    try { const j = await api('readWB', { tab: 'Sets', person: PERSON, since: addDays(today(), -400) }); wbSets = (j.rows || []).filter(r => r.Exercise); }
    catch (err) { wbFailed = true; }
    wbLoading = false; if (state.modal && state.modal.type === 'ex' && state.modal.entry) renderModal();
  }
  function liftDetails(e) {
    if (wbFailed) return '';
    if (!wbSets) { loadWB(); return '<div class="ex-details muted">Loading your Workout Buddy session…</div>'; }
    const day = wbSets.filter(r => String(r.Date).slice(0, 10) === e.date);
    if (!day.length) return '';
    const st = exStart(e), sess = [...new Set(day.map(r => String(r['Session ID'])))];
    let pick = sess;
    if (st && e.min) {   // sessions that started during this watch workout (Session ID ends in HHMM)
      const a = st.h * 60 + st.m, b = a + r0(e.min);
      const inWin = sess.filter(id => { const t = id.match(/-(\d{2})(\d{2})$/); if (!t) return false; const v = +t[1] * 60 + +t[2]; return v >= a - 15 && v <= b; });
      if (inWin.length) pick = inWin; else return '';
    }
    const sets = day.filter(r => pick.includes(String(r['Session ID'])));
    const byEx = new Map(); sets.forEach(r => { if (!byEx.has(r.Exercise)) byEx.set(r.Exercise, []); byEx.get(r.Exercise).push(r); });
    const n = v => Number(String(v).replace(/[^\d.]/g, '')) || 0;
    let reps = 0, vol = 0; const prs = [];
    const lines = [...byEx].map(([ex, rs]) => {
      rs.forEach(r => { reps += n(r.Reps); vol += n(r.Reps) * n(r['Weight (lb)']); });
      const before = wbSets.filter(r => r.Exercise === ex && String(r.Date).slice(0, 10) < e.date);
      const top = Math.max(...rs.map(r => n(r['Weight (lb)']))), prevTop = Math.max(0, ...before.map(r => n(r['Weight (lb)'])));
      if (top > 0 && before.length && top > prevTop) prs.push(`${esc(ex)}: top weight ever, ${top} lb`);
      else if (before.length) { const atTop = rs.filter(r => n(r['Weight (lb)']) === top), bestNow = Math.max(...atTop.map(r => n(r.Reps))), bestBefore = Math.max(0, ...before.filter(r => n(r['Weight (lb)']) === top).map(r => n(r.Reps)));
        if (bestBefore && bestNow > bestBefore) prs.push(`${esc(ex)}: ${bestNow} reps at ${top || 'body'}${top ? ' lb' : 'weight'}, a new best`); }
      const fmtSet = r => `${n(r['Weight (lb)']) ? n(r['Weight (lb)']) + '×' : ''}${n(r.Reps)}${r.Side && r.Side !== 'Both' ? r.Side[0] : ''}`;
      return `<div class="lift-row"><span>${esc(ex)}</span><small>${rs.map(fmtSet).join(', ')}</small></div>`;
    });
    return `<div class="ex-details"><div><b>🏋️ Workout Buddy session</b></div>${lines.join('')}
      <div>${sets.length} sets · ${fmt(reps)} reps${vol ? ` · ${fmt(vol)} lb moved` : ''}</div>${prs.map(p => `<div>🏆 ${p}</div>`).join('')}</div>`;
  }
  function exSheet(m) {
    if (m.entry) {
      const e = m.entry;
      if (!e.id) return head(e.name) + `<div class="sheet-body"><div class="big-cal">${fmt(e.cal)}</div><div class="sub">calories burned</div><div class="sub">Older imported entry. Edit it in the sheet.</div></div>`;
      // planned or estimated calories follow the minutes (at the activity's rate, else this entry's own cal/min); measured ones stay put
      if (m.name === undefined) { const follow = (isPlannedEx(e) || e.est) && e.min > 0 && e.cal != null;
        Object.assign(m, { name: e.name, min: e.min ?? '', cal: e.cal != null ? r0(e.cal) : '', estField: follow ? 'cal' : null, wasEst: !!e.est, ownRate: e.min > 0 && e.cal > 0 ? e.cal / e.min : null }); }
      const pl = isPlannedEx(e);
      return head(e.name) + `<div class="sheet-body"><div class="big-cal" id="xbig">${fmt(Number(m.cal) || 0)}</div><div class="sub">${pl ? '🕒 planned · ' : ''}calories burned${e.est ? ' · estimate' : ''}</div>
        ${pl ? '' : exDetails(e)}
        ${state.date <= today() ? (pl ? '<button class="btn big done" data-m="exdid" style="margin-bottom:10px">✓ I did this</button>' : '<button class="btn big ghost" data-m="exreplan" style="margin-bottom:10px">🕒 Move back to planned</button>') : ''}
        ${pl ? '' : '<h3 class="ex-edit-h">Edit</h3>'}<div class="field"><label>Name</label><input id="xname" value="${esc(m.newName ?? e.name)}" autocomplete="off" autocapitalize="words" enterkeyhint="done"></div>${exForm(m, true)}
        <button class="btn big" data-m="exupd">Save</button><button class="danger" data-m="exdel">Delete exercise</button></div>`;
    }
    if (m.name) return head(m.name, true) + `<div class="sheet-body">${exForm(m, false)}<button class="btn big" data-m="exsave">${wizOf(m) ? 'Add to plan' : `Add to ${esc(dayLabel(state.date))}`}</button></div>`;
    const q = String(m.q || '').trim().toLowerCase(), all = exChoices();
    const list = all.filter(x => !q || x.name.toLowerCase().includes(q));
    const exact = q && all.some(x => x.name.toLowerCase() === q);
    m._choices = list;
    return head('Add exercise') + `<div class="sheet-body"><input id="xq" class="search" placeholder="Search or type a new activity" value="${esc(m.q || '')}" autocomplete="off">
      ${q && !exact ? `<button class="pick" data-xnew="1"><div class="nm"><div>+ ${esc(String(m.q).trim())}</div><small>new activity</small></div></button>` : ''}
      ${list.map((x, i) => { const r = exRate(x.name); return `<button class="pick" data-xpick="${i}"><div class="nm"><div>${esc(x.name)}</div><small>${x.last ? 'last ' + esc(dayLabel(x.last)) : 'not logged yet'}</small></div><div class="cal" style="font-size:.85rem;color:var(--muted)">${r ? (+r.rate.toFixed(1)) + '/min' : ''}</div></button>`; }).join('')
      || (q ? '' : '<div class="empty">No activities yet.</div>')}</div>`;
  }
  // Delete meal: asks first, then removes the meal's planned items on that day. Items marked as eaten always stay.
  const mealItems = (date, slot) => (I().logByDate.get(date) || []).filter(l => l.meal === slot);
  const mealPlanned = (date, slot) => mealItems(date, slot).filter(l => l.id && isPlanned(l));
  function delMealSheet(m) {
    const items = mealItems(m.date, m.slot), del = mealPlanned(m.date, m.slot), keep = items.length - del.length;
    const cal = del.reduce((a, l) => a + (l.cal || 0), 0), s = n => n === 1 ? '' : 's';
    const ask = !del.length ? 'Everything in this meal is marked as eaten, so nothing will be deleted.'
      : keep ? `This will delete the ${del.length} planned item${s(del.length)} in this meal. The ${keep} item${s(keep)} you've marked as eaten will stay. Are you sure?`
      : 'This will delete the entire meal. Are you sure?';
    return head(`Delete ${m.slot}?`) + `<div class="sheet-body">
      <div class="ask">${ask}</div>
      ${del.length ? `<div class="sub">${del.length} planned item${s(del.length)} · ${fmt(cal)} cal · ${esc(m.slot)} · ${esc(dayLabel(m.date))}</div>` : ''}
      <div class="row-btns"><button class="btn ghost" data-m="close">Cancel</button><button class="btn del" data-m="delmealgo" ${del.length ? '' : 'disabled'}>Yes, delete</button></div></div>`;
  }
  function deleteMeal(date, slot) {
    const gone = mealPlanned(date, slot); if (!gone.length) return;
    const set = new Set(gone);
    state.data.log = state.data.log.filter(x => !set.has(x)); persist();
    gone.forEach(l => enqueue('deleteLog', { id: l.id })); render();
    toast(`Deleted ${gone.length} planned item${gone.length === 1 ? '' : 's'} from ${slot}`, 'Undo', () => {
      const copies = gone.map(l => { const c = { ...l }; delete c.id; return c; });
      addEntries(copies, date, true);
      if (date <= today()) copies.forEach(c => markPlanned(c, true));
      render();
    });
  }
  function mealSheet(m) {
    const g = m.group, off = m.off || [];
    const items = g.items.map((x, i) => `<div class="entry meal-item ${off.includes(i) ? 'off' : ''}" role="button" data-mitem="${i}">
      <span class="tick">${off.includes(i) ? '' : '✓'}</span><div class="nm"><div>${esc(x.name)}</div><small>${esc(qtyText(x))}</small></div><div class="cal">${fmt(x.cal)}</div></div>`).join('');
    const tot = g.items.reduce((a, x, i) => a + (off.includes(i) ? 0 : (x.cal || 0)), 0), n = g.items.length - off.length;
    return head(g.name ? `⭐ ${g.name}` : 'Add meal', true) + `<div class="sheet-body">
      <div class="sub" style="text-align:left;margin:0 0 4px">Tap an item to leave it out. Each one is added separately, so you can still edit it later.</div>
      ${items}
      <div class="big-cal">${fmt(tot)}</div><div class="sub">to ${esc(m.slot)} · ${esc(dayLabel(state.date))}</div>
      <button class="btn big" data-m="mealsave" ${n ? '' : 'disabled'}>Add ${n} item${n === 1 ? '' : 's'}</button>
      ${state.date <= today() && !wizOf(m) ? `<button class="btn ghost" style="width:100%;margin-top:8px" data-m="mealsaveplan" ${n ? '' : 'disabled'}>Add as not eaten yet</button>` : ''}
      ${g.id ? '<button class="danger" data-m="mealdel">Delete saved meal</button>' : ''}</div>`;
  }
  function saveMealSheet(m) {
    return head('Save as a meal') + `<div class="sheet-body">
      ${m.items.map(x => `<div class="entry"><div class="nm"><div>${esc(x.name)}</div><small>${esc(qtyText(x))}</small></div><div class="cal">${fmt(x.cal)}</div></div>`).join('')}
      <div class="field" style="margin-top:12px"><label>Meal name</label><input id="mname" value="${esc(m.name || '')}" placeholder="e.g. Oatmeal dinner"></div>
      <button class="btn big" data-m="mealsavenew">Save meal</button></div>`;
  }
  function copySheet(m) {
    const x = dayTotals(state.date), slots = ALL_SLOTS.filter(sl => x.log.some(l => l.meal === sl));
    const pick = m.slots || slots;
    return head('Copy ' + dayLabel(state.date)) + `<div class="sheet-body">
      <div class="field"><label>Copy to</label><input id="cdate" type="date" value="${esc(m.to || addDays(state.date, 1))}"></div>
      <div class="sub" style="text-align:left;margin:4px 0">Meals to copy</div>
      ${slots.map(sl => { const its = x.log.filter(l => l.meal === sl); return `<div class="entry meal-item ${pick.includes(sl) ? '' : 'off'}" role="button" data-cslot="${sl}"><span class="tick">${pick.includes(sl) ? '✓' : ''}</span><div class="nm"><div>${sl}</div><small>${its.length} item${its.length === 1 ? '' : 's'}</small></div><div class="cal">${fmt(its.reduce((a, l) => a + l.cal, 0))}</div></div>`; }).join('') || '<div class="empty">Nothing logged on this day.</div>'}
      ${x.ex.length ? `<div class="entry meal-item ${m.noEx ? 'off' : ''}" role="button" data-cex="1"><span class="tick">${m.noEx ? '' : '✓'}</span><div class="nm"><div>Exercise</div><small>${x.ex.length} entr${x.ex.length === 1 ? 'y' : 'ies'}</small></div><div class="cal">${fmt(x.burned)}</div></div>` : ''}
      <button class="btn big" data-m="copygo" style="margin-top:12px">Copy</button>
      <div class="sub" style="margin-top:8px">Copies to a future day are marked planned.</div></div>`;
  }

  function tellSheet(m) {
    const hint = m.to === 'Dietitian' ? 'How you’re feeling, what’s working, what to change in the plan.' : 'A bug, an idea, or something that’s awkward to use.';
    return head('Tell my ' + m.to.toLowerCase()) + `<div class="sheet-body">
      <div class="sub" style="text-align:left">${hint} Tap the mic on the keyboard to dictate.</div>
      <textarea id="tellmsg" class="search" rows="5" style="resize:vertical"></textarea>
      <button class="btn big" data-m="tellsave">Send</button></div>`;
  }

  // ---------- calorie schedule flow ----------
  function schedSheet(m) {
    const pl = planFor(scopeDate()), sel = m.high || [], x = m.extra ?? 150, H = sel.length;
    const ok = H > 0 && H < 7, low = pl.base - x * H / 7;
    return head(state.planScope === 'this' ? 'Schedule · this week' : 'Schedule · next week on') + `<div class="sheet-body">
      <div class="sub" style="text-align:left;margin:0 0 6px">High days (eat more)</div>
      <div class="dow">${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(d => `<button class="${sel.includes(d) ? 'on' : ''}" data-dow="${d}">${d}</button>`).join('')}</div>
      <div class="sub" style="text-align:left;margin:14px 0 6px">How much more on high days</div>
      <div class="dow" style="grid-template-columns:repeat(4,1fr)">${[150, 300, 500].map(v => `<button class="${x === v ? 'on' : ''}" data-xtra="${v}">+${v}</button>`).join('')}<input id="xtra" type="number" inputmode="numeric" placeholder="other" value="${[150, 300, 500].includes(x) ? '' : x}" class="xtra-in"></div>
      <div class="big-cal" style="font-size:1.4rem;margin-top:14px">${ok ? `${fmt(low)} low · ${fmt(low + x)} high` : 'Same every day'}</div>
      <div class="sub">Weekly total stays ${fmt(pl.base * 7)}</div>
      <button class="btn big" data-m="schedsave">${ok ? 'Save schedule' : 'Save (no schedule)'}</button></div>`;
  }
  function saveSchedule(high, extra) {
    savePlanScoped({ 'High days': high.join(','), 'High day extra (cal)': extra, 'Weekend adjustment (cal)': 0, 'Weekday adjustment (cal)': 0 });
    closeModal(); render();
  }

  // ---------- barcode ----------
  // zxing-wasm (zxing-cpp in WebAssembly) reads frames from a 1080p stream with autofocus and ~2x zoom;
  // "Take a photo" reads a full-resolution still from the iPhone camera when live scanning struggles.
  const BC_OPTS = { formats: ['EAN13', 'EAN8', 'UPCA', 'UPCE'], tryHarder: true, maxNumberOfSymbols: 1 };
  function scanSheet(m) {
    return head('Scan a barcode', true) + `<div class="sheet-body">
      <div class="scanbox"><video id="scanvid" playsinline muted autoplay></video><div class="scanguide"></div></div>
      <div class="sub" id="scanmsg" style="margin-top:8px">${esc(m.msg || 'Starting camera…')}</div>
      <label class="btn big ghost scanphoto">📸 Take a photo instead<input id="bcphoto" type="file" accept="image/*" capture="environment" hidden></label>
      <div class="field"><label>Or type the barcode</label><div class="qty-row"><input id="bcin" inputmode="numeric" autocomplete="off"><button class="btn" data-m="bcgo">Look up</button></div></div></div>`;
  }
  let scanCtl = null;
  function stopScan() {
    if (!scanCtl) return;
    scanCtl.on = false; clearTimeout(scanCtl.timer); clearTimeout(scanCtl.hint);
    try { scanCtl.stream && scanCtl.stream.getTracks().forEach(t => t.stop()); } catch (e) {}
    scanCtl = null;
  }
  let zxP = null;
  function loadZxing() {
    if (window.ZXingWASM) return Promise.resolve(window.ZXingWASM);
    return zxP = zxP || new Promise((ok, bad) => { const sc = document.createElement('script');
      // served from this repo (vendor/), never a CDN: code from another host could read the key and the cached log
      const base = new URL('../vendor/zxing-wasm-3.1.7/', location.href).href;
      sc.src = base + 'reader.js';
      sc.onload = () => {
        const Z = window.ZXingWASM;
        try { Z.prepareZXingModule({ overrides: { locateFile: (path, prefix) => path.endsWith('.wasm') ? base + 'zxing_reader.wasm' : prefix + path } }); } catch (e) {}
        ok(Z);
      };
      sc.onerror = () => { zxP = null; bad(new Error('scanner did not load')); }; document.head.appendChild(sc); });
  }
  const bcText = rs => { const r = (rs || []).find(x => x && x.text && x.isValid !== false); return r ? r.text : ''; };
  async function startScan() {
    const msg = t => { const e = $('#scanmsg'); if (e) e.textContent = t; };
    stopScan();
    const ctl = scanCtl = { on: true };
    bindPhotoScan();
    let zx;
    try { zx = await loadZxing(); } catch (e) { msg('Scanner didn\'t load. Check the connection, or type the barcode below.'); return; }
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } } });
    } catch (e) { msg('Camera unavailable. Use Take a photo, or type the barcode below.'); return; }
    if (!ctl.on) { stream.getTracks().forEach(t => t.stop()); return; }
    ctl.stream = stream;
    const track = stream.getVideoTracks()[0];
    try {   // continuous autofocus and a little zoom, where the phone supports them
      const cap = track.getCapabilities ? track.getCapabilities() : {}, adv = {};
      if (cap.focusMode && cap.focusMode.includes('continuous')) adv.focusMode = 'continuous';
      if (cap.zoom && cap.zoom.max >= 1.5) adv.zoom = Math.min(cap.zoom.max, 2);
      if (Object.keys(adv).length) await track.applyConstraints({ advanced: [adv] });
    } catch (e) {}
    const v = $('#scanvid'); if (!v) return stopScan();
    v.srcObject = stream; try { await v.play(); } catch (e) {}
    msg('Hold the barcode inside the box, about 6 inches away');
    ctl.hint = setTimeout(() => { if (ctl.on) msg('Having trouble? Tap Take a photo instead.'); }, 9000);
    const cv = document.createElement('canvas'), cx = cv.getContext('2d', { willReadFrequently: true });
    let n = 0;
    const tick = async () => {
      if (!ctl.on) return;
      const vw = v.videoWidth, vh = v.videoHeight;
      if (vw && vh) {
        // alternate between the guide-box area and the whole frame
        const full = n++ % 3 === 2, sw = full ? vw : Math.round(vw * 0.8), sh = full ? vh : Math.round(vh * 0.5);
        const sx = Math.round((vw - sw) / 2), sy = Math.round((vh - sh) / 2), k = Math.min(1, 1280 / sw);
        cv.width = Math.round(sw * k); cv.height = Math.round(sh * k);
        cx.drawImage(v, sx, sy, sw, sh, 0, 0, cv.width, cv.height);
        try {
          const code = bcText(await zx.readBarcodes(cx.getImageData(0, 0, cv.width, cv.height), BC_OPTS));
          if (code && ctl.on && state.modal && state.modal.type === 'scan') { if (navigator.vibrate) navigator.vibrate(60); stopScan(); return lookupBarcode(code); }
        } catch (e) {}
      }
      if (ctl.on) ctl.timer = setTimeout(tick, 120);
    };
    tick();
  }
  function bindPhotoScan() {
    const inp = $('#bcphoto'); if (!inp) return;
    inp.onchange = async () => {
      const f = inp.files && inp.files[0]; if (!f) return;
      const e = $('#scanmsg'); if (e) e.textContent = 'Reading the photo…';
      try {
        const zx = await loadZxing();
        const code = bcText(await zx.readBarcodes(f, BC_OPTS));
        inp.value = '';
        if (code) { stopScan(); return lookupBarcode(code); }
        if (e) e.textContent = 'Couldn\'t find a barcode in that photo. Fill the frame with the barcode, keep it sharp, and try again.';
      } catch (err) { if (e) e.textContent = 'Couldn\'t read the photo. Type the barcode below.'; }
    };
  }
  async function lookupBarcode(code) {
    code = String(code || '').replace(/\D/g, ''); if (!code) return toast('Enter a barcode');
    const m = state.modal, slot = (m.back && m.back.slot) || defaultSlot();
    const bcKey = c => String(c || '').replace(/\D/g, '').replace(/^0+/, '');   // UPC-A 012345678905 = EAN-13 0012345678905
    const known = state.data.foods.find(f => f.barcode && bcKey(f.barcode) === bcKey(code));
    const open = f => { stopScan(); const sv = servingsFor(f)[0]; state.modal = { type: 'food', food: f.id, qty: sv ? 1 : (f.defQty || f.per), unit: sv ? sv.unit : canonUnit(f.unit), slot, back: m.back }; renderModal(); };
    if (known) return open(known);
    const e = $('#scanmsg'); if (e) e.textContent = 'Looking up ' + code + '…';
    try {
      const j = await (await fetch(`https://world.openfoodfacts.org/api/v2/product/${code}.json?fields=product_name,brands,nutriments,serving_quantity,serving_size`)).json();
      const p = j.product, n = p && p.nutriments;
      if (!p || !n || n['energy-kcal_100g'] == null) { if (e) e.textContent = 'Not found. Use Quick entry and Claude will look it up.'; return; }
      const per = v => v == null ? null : Math.round(v / 100 * 1000) / 1000;
      const f = { id: uid('tmp'), tempId: '', name: p.product_name || ('Barcode ' + code), brand: (p.brands || '').split(',')[0].trim(), unit: 'Gram', per: 1,
        cal: per(n['energy-kcal_100g']), pro: per(n.proteins_100g), fib: per(n.fiber_100g), carb: per(n.carbohydrates_100g), fat: per(n.fat_100g),
        barcode: code, source: 'Open Food Facts', est: false };
      f.tempId = f.id; f.defQty = Number(p.serving_quantity) || 100;
      state.data.foods.push(f);
      enqueue('addFood', { food: { ...f } });
      if (Number(p.serving_quantity) > 0) {
        const sv = { food: f.id, unit: 'Serving', grams: Number(p.serving_quantity), id: uid('S') };
        sv.local = Date.now(); (state.data.servings = state.data.servings || []).push(sv);
        enqueue('append', { tab: 'Servings', headers: ['FoodID', 'Unit', 'Grams', 'Note', 'EntryID'], rows: [{ FoodID: f.id, Unit: 'Serving', Grams: sv.grams, Note: 'Open Food Facts serving size', EntryID: sv.id }] });
      }
      persist();
      stopScan(); state.modal = { type: 'food', food: f.id, qty: Number(p.serving_quantity) > 0 ? 1 : 100, unit: Number(p.serving_quantity) > 0 ? 'Serving' : 'Gram', slot, back: m.back }; renderModal();
    } catch (err) { if (e) e.textContent = 'Lookup failed. Check the connection or type it again.'; }
  }

  // ---------- swipe left to delete a log entry ----------
  function bindSwipe() {
    document.querySelectorAll('.entry[data-entry], .entry[data-ex]').forEach(el => {
      if (!el.querySelector('.swipe-del')) return;
      let x0 = 0, y0 = 0, dx = 0, on = false;
      el.addEventListener('touchstart', e => { const t = e.touches[0]; x0 = t.clientX; y0 = t.clientY; dx = 0; on = true; }, { passive: true });
      el.addEventListener('touchmove', e => { if (!on) return; const t = e.touches[0]; dx = t.clientX - x0;
        if (Math.abs(t.clientY - y0) > Math.abs(dx)) { on = false; return; } }, { passive: true });
      el.addEventListener('touchend', () => { if (!on) return; on = false;
        if (dx < -50) { document.querySelectorAll('.entry.swiped').forEach(o => o !== el && o.classList.remove('swiped')); el.classList.add('swiped'); el._swiped = true; setTimeout(() => { el._swiped = false; }, 400); }
        else if (dx > 40 && el.classList.contains('swiped')) { el.classList.remove('swiped'); el._swiped = true; setTimeout(() => { el._swiped = false; }, 400); } });
    });
  }
  function swipeDelete(key) {
    const l = (I().logByDate.get(state.date) || []).find(x => entryKey(x) === key); if (!l || !l.id) return;
    const wasPlanned = isPlanned(l);
    state.data.log = state.data.log.filter(x => x !== l); persist(); enqueue('deleteLog', { id: l.id }); render();
    toast(`Deleted ${l.name}`, 'Undo', () => {
      const copy = { ...l }; delete copy.id; addEntries([copy], l.date, true);
      if (wasPlanned) { const n = state.data.log[state.data.log.length - 1]; markPlanned(n, true); render(); }
    });
  }

  function swipeExDelete(i) {
    const e = (I().exByDate.get(state.date) || [])[i]; if (!e || !e.id) return;
    state.data.exercise = state.data.exercise.filter(x => x !== e); persist(); idx = null; enqueue('deleteExercise', { id: e.id }); render();
    toast(`Deleted ${e.name}`, 'Undo', () => {
      state.data.exercise.push(e); ensureLocalDay(e.date); persist(); idx = null;
      enqueue('addExercise', { entry: { ...e }, budget: budgetFor(e.date) });
      enqueue('update', { tab: 'Exercise', id: e.id, values: { Planned: isPlannedEx(e) ? 'Yes' : 'No', Estimate: e.est ? 'Yes' : 'No' } });
      render();
    });
  }

  // ---------- actions ----------
  function addEntries(entries, date = state.date, quiet) {
    entries.forEach(e => { e.id = uid('L'); e.date = date; e.time = date === today() ? nowHM() : ''; delete e.planned; state.data.log.push(e); });
    ensureLocalDay(date);
    persist();
    enqueue('addLog', { entries: entries.map(e => ({ ...e })), budget: budgetFor(date) });
    if (date > today()) entries.forEach(e => markPlanned(e, true));
    render();
    if (quiet) return;
    const x = dayTotals(date);
    toast(`Added · ${fmt(Math.abs(x.left))} ${x.left < 0 ? 'over' : 'left'}`);
  }
  function ensureLocalDay(date) {
    if (!I().dayByDate.has(date)) { state.data.days.push({ date, budget: budgetFor(date), done: false, water: 0 }); idx = null; }
  }
  function entryFromFood(f, qty, slot, unit) {
    const n = nutrFor(f, qty, unit), rnd = v => v == null ? null : Math.round(v * 10) / 10;
    return { food: f.id, meal: slot, name: f.name, qty: Number(qty), unit: unit || f.unit, cal: rnd(n.cal),
      pro: rnd(n.pro), fib: rnd(n.fib), carb: rnd(n.carb), fat: rnd(n.fat), est: !!f.est };
  }
  function setDayFlag(fields) {
    ensureLocalDay(state.date);
    Object.assign(I().dayByDate.get(state.date), fields);
    persist(); enqueue('setDay', { date: state.date, budget: budgetFor(state.date), ...fields }); render();
  }
  let toastT;
  function toast(msg, action, fn) {
    let t = $('#toast'); if (!t) { t = document.createElement('div'); t.id = 'toast'; t.className = 'toast'; document.body.appendChild(t); }
    t.innerHTML = esc(msg) + (action ? ` <button class="toast-btn">${esc(action)}</button>` : '');
    if (action) t.querySelector('.toast-btn').onclick = () => { t.style.display = 'none'; fn(); };
    t.style.display = 'block'; clearTimeout(toastT); toastT = setTimeout(() => { t.style.display = 'none'; }, action ? 6000 : 2200);
  }

  function bind() {
    document.querySelectorAll('[data-view]').forEach(b => b.onclick = () => { state.view = b.dataset.view; if (state.view === 'day') state.date = today(); if (state.view === 'week') state.weekOf = state.date; if (state.view === 'wiz') loadDayPlans(); if (state.view === 'settings') state.planScope = 'next'; render(); scrollTo(0, 0); });
    if (state.view === 'wiz') bindWiz();
    document.querySelectorAll('[data-act]').forEach(b => b.onclick = () => act(b.dataset.act));
    document.querySelectorAll('[data-macro]').forEach(b => b.onclick = () => { state.macro = state.macro === b.dataset.macro ? null : b.dataset.macro; render(); });
    document.querySelectorAll('[data-addslot]').forEach(b => b.onclick = () => openModal({ type: 'add', slot: b.dataset.addslot, tab: 'foods' }));
    document.querySelectorAll('[data-delmeal]').forEach(b => b.onclick = () => openModal({ type: 'delmeal', slot: b.dataset.delmeal, date: state.date }));
    bindSwipe();
    document.querySelectorAll('[data-swdel]').forEach(b => b.onclick = ev => { ev.stopPropagation(); swipeDelete(b.dataset.swdel); });
    document.querySelectorAll('[data-entry]').forEach(b => b.onclick = () => {
      if (b.classList.contains('swiped') || b._swiped) { b._swiped = false; b.classList.remove('swiped'); return; }
      const l = (I().logByDate.get(state.date) || []).find(x => entryKey(x) === b.dataset.ekey); if (l) openModal({ type: 'entry', entry: l });
    });
    document.querySelectorAll('[data-swexdel]').forEach(b => b.onclick = ev => { ev.stopPropagation(); swipeExDelete(Number(b.dataset.swexdel)); });
    document.querySelectorAll('[data-ex]').forEach(b => b.onclick = ev => { if (ev.target.closest('[data-exdid]') || ev.target.closest('[data-swexdel]')) return;
      if (b.classList.contains('swiped') || b._swiped) { b._swiped = false; b.classList.remove('swiped'); return; } openModal({ type: 'ex', entry: (I().exByDate.get(state.date) || [])[Number(b.dataset.ex)] }); });
    document.querySelectorAll('[data-exdid]').forEach(b => b.onclick = ev => { ev.stopPropagation();
      const e = (I().exByDate.get(state.date) || [])[Number(b.dataset.exdid)]; if (!e) return;
      const was = isPlannedEx(e); markExPlanned(e, !was); render();
      toast(was ? `${e.name} done` : `${e.name} back to planned`, 'Undo', () => { markExPlanned(e, was); render(); }); });
    document.querySelectorAll('[data-water]').forEach(b => b.onclick = () => setDayFlag({ water: Math.max(0, dayTotals(state.date).water + Number(b.dataset.water)) }));
    const gs = $('#goalsel'); if (gs) gs.onchange = () => savePlanScoped({ 'Weekly goal (lb/week)': Number(gs.value) });
    document.querySelectorAll('[data-prange]').forEach(b => b.onclick = () => { state.progRange = b.dataset.prange; state.progOff = 0; render(); });
    document.querySelectorAll('[data-poff]').forEach(b => b.onclick = () => { state.progOff = Math.min(0, (state.progOff || 0) + Number(b.dataset.poff)); render(); });
    const PK = () => PROG_KEYS[load('progMetric', 'fat')];
    const fg = $('#fgoal'); if (fg) fg.onchange = () => savePlan({ [PK().goal]: fg.value === '' ? '' : Number(fg.value) });
    document.querySelectorAll('[data-macgoal]').forEach(inp => inp.onchange = () => { const v = Math.round(Number(inp.value)); savePlan({ [inp.dataset.macgoal]: v > 0 ? v : '' }); });
    const fd = $('#fdate'); if (fd) fd.onchange = () => savePlan({ [PK().date]: fd.value });
    document.querySelectorAll('[data-pscope]').forEach(b => b.onclick = () => { state.planScope = b.dataset.pscope; render(); });
    document.querySelectorAll('[data-pmetric]').forEach(b => b.onclick = () => { save('progMetric', b.dataset.pmetric); render(); });
    document.querySelectorAll('[data-m-open=sched]').forEach(b => b.onclick = () => { const sc = schedule(profileFor(scopeDate())); openModal({ type: 'sched', high: [...sc.high], extra: sc.extra || 150 }); });
    const ms = $('#mansel'); if (ms) ms.onchange = () => savePlanScoped({ 'Manual adjustment (cal)': Number(ms.value) });
    const wk = $('#wkndsel'); if (wk) wk.onchange = () => { const v = Number(wk.value); savePlanScoped({ 'Weekend adjustment (cal)': v, 'Weekday adjustment (cal)': -Math.round(v * 2 / 5) }); };
    document.querySelectorAll('[data-ate]').forEach(b => b.onclick = ev => {
      ev.stopPropagation();
      const l = (I().logByDate.get(state.date) || []).find(x => entryKey(x) === b.dataset.ate); if (!l) return;
      const was = isPlanned(l); markPlanned(l, !was); render();
      toast(was ? `${l.name} confirmed` : `${l.name} back to planned`, 'Undo', () => { markPlanned(l, was); render(); });
    });
    document.querySelectorAll('[data-confirm]').forEach(b => b.onclick = () => {
      const es = (I().logByDate.get(state.date) || []).filter(l => l.meal === b.dataset.confirm && isPlanned(l));
      es.forEach(l => markPlanned(l, false)); render();
      toast(`${es.length} item${es.length === 1 ? '' : 's'} confirmed`, 'Undo', () => { es.forEach(l => markPlanned(l, true)); render(); });
    });
    document.querySelectorAll('[data-tell]').forEach(b => b.onclick = () => openModal({ type: 'tell', to: b.dataset.tell }));
    document.querySelectorAll('[data-coachread]').forEach(b => b.onclick = () => coachRead(b.dataset.coachread));
    document.querySelectorAll('[data-coachreply]').forEach(b => b.onclick = () => openModal({ type: 'tell', to: 'Dietitian' }));
    document.querySelectorAll('[data-savemeal]').forEach(b => b.onclick = () => {
      const sl = b.dataset.savemeal, its = (I().logByDate.get(state.date) || []).filter(l => l.meal === sl);
      openModal({ type: 'savemeal', slot: sl, items: its, name: '' });
    });
    document.querySelectorAll('[data-goto]').forEach(b => b.onclick = () => { state.date = b.dataset.goto; state.view = 'day'; render(); });
    document.querySelectorAll('[data-slot]').forEach(b => b.onclick = () => {
      const s = b.dataset.slot, cur = visibleSlots();
      const next = cur.includes(s) ? cur.filter(x => x !== s) : ALL_SLOTS.filter(x => cur.includes(x) || x === s);
      if (!next.length) return toast('Keep at least one meal section');
      state.data.profile['Meal slots'] = next.join(', '); persist();
      enqueue('saveSettings', { settings: { 'Meal slots': next.join(', ') } }); render();
    });
  }
  function markExPlanned(e, v) {
    e.planned = v; persist();
    if (e.id) enqueue('update', { tab: 'Exercise', id: e.id, values: { Planned: v ? 'Yes' : 'No' } });
  }
  function markPlanned(l, v) {
    l.planned = v; persist();
    if (l.id) enqueue('update', { tab: 'Log', id: l.id, values: { Planned: v ? 'Yes' : 'No' } });
  }
  // Plan-card changes: This week = the current plan (as before); Next week onward = saved as the future plan.
  // Future-plan fields equal to the current plan are dropped; nothing left = no future plan.
  function savePlanScoped(settings) {
    if (state.planScope === 'this') return savePlan(settings, 'Plan updated for this week');
    const p = profile(), n = nextPlan(), set = { ...(n ? n.set : {}), ...settings };
    const same = (x, y) => String(x ?? '') === String(y ?? '') || (!isNaN(Number(x || 0)) && !isNaN(Number(y || 0)) && Number(x || 0) === Number(y || 0));
    for (const k of Object.keys(set)) if (same(set[k], p[k])) delete set[k];
    const keep = Object.keys(set).length > 0;
    savePlan({ 'Next plan': keep ? JSON.stringify({ from: nextWeekStart(), set }) : '' }, keep ? 'Saved for next week' : 'Next week matches your current plan');
  }
  function cancelNextPlan() {
    const was = profile()['Next plan']; if (!nextPlan()) return;
    savePlan({ 'Next plan': '' });
    toast('Next week will use your current plan', 'Undo', () => savePlan({ 'Next plan': was }, 'Saved for next week'));
  }
  function savePlan(settings, msg) {
    Object.assign(state.data.profile, settings); persist();
    enqueue('saveSettings', { settings }); syncBudgets(); render(); toast(msg || 'Plan updated');
  }
  function act(a) {
    if (a === 'prev') state.date = addDays(state.date, -1);
    else if (a === 'next') state.date = addDays(state.date, 1);
    else if (a === 'wprev') state.weekOf = addDays(state.weekOf, -7);
    else if (a === 'wnext') state.weekOf = addDays(state.weekOf, 7);
    else if (a === 'add') return openModal({ type: 'add', slot: defaultSlot(), tab: 'foods' });
    else if (a === 'addex') return openModal({ type: 'ex' });
    else if (a === 'copyday') return openModal({ type: 'copy' });
    else if (a === 'news') return openNews();
    else if (a === 'cancelnext') return cancelNextPlan();
    else if (a === 'coachnotes') return openModal({ type: 'coach' });
    else if (a === 'refresh') { toast('Syncing…'); return refresh(true); }
    else if (a === 'done') {
      setDayFlag({ done: true });
      const x = dayTotals(state.date), st = streak();
      return toast(x.left >= 0 ? `Done! ${fmt(x.left)} under · 🔥 ${st} days` : `Logged and done · 🔥 ${st} days`);
    } else if (a === 'undone') return setDayFlag({ done: false });
    else if (a === 'targetfirst') {
      const v = targetFirst() ? 'No' : 'Yes'; state.data.profile['Show target first'] = v; persist();
      enqueue('saveSettings', { settings: { 'Show target first': v } });
    }
    else if (a === 'water') {
      const v = waterOn() ? 'No' : 'Yes'; state.data.profile['Track water'] = v; persist();
      enqueue('saveSettings', { settings: { 'Track water': v } });
    }
    render();
  }
  let searchT;
  function bindModal() {
    const m = state.modal; if (!m) return;
    document.querySelectorAll('[data-m]').forEach(b => b.onclick = () => modalAct(b.dataset.m));
    bindWizModal(m);
    document.querySelectorAll('.sheet [data-coachread]').forEach(b => b.onclick = () => coachRead(b.dataset.coachread));
    document.querySelectorAll('[data-dow]').forEach(b => b.onclick = () => { const d = b.dataset.dow; m.high = m.high || []; m.high = m.high.includes(d) ? m.high.filter(x => x !== d) : [...m.high, d]; renderModal(); });
    document.querySelectorAll('[data-xtra]').forEach(b => b.onclick = () => { m.extra = Number(b.dataset.xtra); renderModal(); });
    const xi = $('#xtra'); if (xi) xi.onchange = () => { if (Number(xi.value) > 0) { m.extra = Number(xi.value); renderModal(); } };
    document.querySelectorAll('[data-mslot]').forEach(b => b.onclick = () => { m.slot = b.dataset.mslot; renderModal(); });
    document.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => { m.tab = b.dataset.tab; renderModal(); });
    document.querySelectorAll('[data-tagpick]').forEach(b => { b.onmousedown = e => e.preventDefault(); b.onclick = () => pickTag(m, Number(b.dataset.tagpick)); });
    document.querySelectorAll('[data-untag]').forEach(b => { b.onmousedown = e => e.preventDefault(); b.onclick = () => untag(m, Number(b.dataset.untag)); });
    const q0 = $('#q'); if (q0 && m.type === 'add' && m.tab === 'foods') q0.onkeydown = e => { if (e.key === 'Backspace' && !q0.value && (m.tags || []).length) { e.preventDefault(); untag(m, m.tags.length - 1); } };
    const q = $('#q'); if (q) q.oninput = () => { m.q = q.value; /* one search term shared by My foods and Meals */ clearTimeout(searchT); searchT = setTimeout(() => { if (state.modal === m) renderModal(); }, 250); };
    const qn = $('#qname'); if (qn) qn.oninput = () => { m.qname = qn.value; };
    const xq = $('#xq'); if (xq) xq.oninput = () => { m.q = xq.value; clearTimeout(searchT); searchT = setTimeout(() => { if (state.modal !== m) return; renderModal(); const n = $('#xq'); if (n) { n.focus(); n.setSelectionRange(n.value.length, n.value.length); } }, 200); };
    const pickEx = name => { state.modal = { type: 'ex', name, min: '', cal: '', planned: state.date > today(), back: m }; renderModal(); };
    document.querySelectorAll('[data-xpick]').forEach(b => b.onclick = () => pickEx(m._choices[Number(b.dataset.xpick)].name));
    document.querySelectorAll('[data-xnew]').forEach(b => b.onclick = () => pickEx(String(m.q).trim()));
    // fill the blank one from the rate; a number he typed is never overwritten
    const xmin = $('#xmin'), xcal = $('#xcal');
    if (xmin && xcal && m.type === 'ex') {
      const upd = src => {
        const r = exRate(m.name) || (m.ownRate ? { rate: m.ownRate } : null);
        const [mine, other, mk, ok, toOther] = src === 'min' ? [xmin, xcal, 'min', 'cal', v => Math.round(v * r.rate)] : [xcal, xmin, 'cal', 'min', v => Math.round(v / r.rate)];
        m[mk] = mine.value;
        if (m.estField === mk) m.estField = null; // he typed over the estimate: it's his number now
        const v = Number(mine.value);
        if ((m.estField === ok || other.value === '') && r && v > 0) { m[ok] = String(toOther(v)); other.value = m[ok]; m.estField = ok; }
        else if (m.estField === ok && !(v > 0)) { m[ok] = ''; other.value = ''; m.estField = null; }
        $('#xrate').outerHTML = exRateLine(m);
        $('#lxmin').innerHTML = exLabel('Minutes', m.estField === 'min'); $('#lxcal').innerHTML = exLabel('Calories', m.estField === 'cal');
        const big = $('#xbig'); if (big) big.textContent = fmt(Number(m.cal) || 0);
      };
      xmin.oninput = () => upd('min'); xcal.oninput = () => upd('cal');
    }
    const xname = $('#xname'); if (xname) xname.oninput = () => { m.newName = xname.value; };
    document.querySelectorAll('[data-usda]').forEach(b => b.onclick = () => addUsdaFood(m._usdaList[Number(b.dataset.usda)], m));
    document.querySelectorAll('[data-food]').forEach(b => b.onclick = () => {
      const f = I().foodById.get(b.dataset.food); const d = defaultAmount(f, suggestions(m.slot, state.date).lastQty.get(f.id));
      state.modal = { type: 'food', food: f.id, qty: d.qty, unit: d.unit, slot: m.slot, back: m }; renderModal();
      setTimeout(() => { const i = $('#fqty'); if (i) { i.focus(); i.select(); } }, 50);
    });
    document.querySelectorAll('[data-smeal]').forEach(b => b.onclick = () => {
      state.modal = { type: 'meal', group: m._saved[Number(b.dataset.smeal)], slot: m.slot, back: m }; renderModal();
    });
    document.querySelectorAll('[data-mitem]').forEach(b => b.onclick = () => {
      const i = Number(b.dataset.mitem); m.off = m.off || []; m.off = m.off.includes(i) ? m.off.filter(x => x !== i) : [...m.off, i]; renderModal();
    });
    document.querySelectorAll('[data-cslot]').forEach(b => b.onclick = () => {
      const x = dayTotals(state.date), all = ALL_SLOTS.filter(sl => x.log.some(l => l.meal === sl)); m.slots = m.slots || all; m.to = $('#cdate').value;
      const sl = b.dataset.cslot; m.slots = m.slots.includes(sl) ? m.slots.filter(y => y !== sl) : [...m.slots, sl]; renderModal();
    });
    document.querySelectorAll('[data-cex]').forEach(b => b.onclick = () => { m.to = $('#cdate').value; m.noEx = !m.noEx; renderModal(); });
    document.querySelectorAll('[data-meal]').forEach(b => b.onclick = () => {
      state.modal = { type: 'meal', group: m._meals[Number(b.dataset.meal)], slot: m.slot, back: m }; renderModal();
    });
    document.querySelectorAll('[data-step]').forEach(b => b.onclick = () => {
      const inp = $('#eqty') || $('#fqty'); if (!inp) return;
      const unit = ($('#eunit') || $('#funit'))?.value || (m.entry && m.entry.unit) || (m.food && I().foodById.get(m.food)?.unit) || '';
      const inc = /^(gram|milliliter)$/i.test(unit) ? 10 : (/ounce|teaspoon|tablespoon|cup|pound/i.test(unit) ? 0.5 : (/kilogram|liter/i.test(unit) ? 0.1 : 1));
      inp.value = Math.max(0, Math.round(((Number(inp.value) || 0) + inc * Number(b.dataset.step)) * 100) / 100);
      inp.dispatchEvent(new Event('input'));
    });
    const syncG = (gid, qid) => {
      const g = $('#' + gid), q = $('#' + qid); if (!g || !q) return;
      const gpu = Number(g.dataset.gpu);
      g.oninput = () => { q.value = Math.round((Number(g.value) || 0) / gpu * 100) / 100; q.dataset.fromG = '1'; q.dispatchEvent(new Event('input')); };
      q.addEventListener('input', () => { if (q.dataset.fromG) { delete q.dataset.fromG; return; } g.value = r0((Number(q.value) || 0) * gpu); });
    };
    syncG('fgram', 'fqty'); syncG('egram', 'eqty');
    const svIn = () => { const p = $('#svprev'), f = I().foodById.get(m.food); if (!p || !f || !m.svEdit) return;
      m.svEdit.name = $('#svname').value; const g = $('#svg').value;
      if (Number(g) !== Number(m.svEdit.grams) && m.svEdit.warn) { m.svEdit.warn = ''; const w = $('#svwarn'); if (w) w.remove(); const b = document.querySelector('[data-m="savesv"]'); if (b) b.textContent = 'Save serving'; }
      m.svEdit.grams = g; p.innerHTML = svPreview(f, m.svEdit.name, g); };
    ['#svname', '#svg'].forEach(id => { const el = $(id); if (el) el.oninput = svIn; });
    const mt = n => `Protein ${r0(n.pro || 0)} g · Fiber ${r0(n.fib || 0)} g · Carbs ${r0(n.carb || 0)} g · Fat ${r0(n.fat || 0)} g`;
    const fq = $('#fqty'); if (fq) fq.oninput = () => {
      m.qty = fq.value; const f = I().foodById.get(m.food), u = $('#funit') ? $('#funit').value : f.unit, n = nutrFor(f, fq.value, u);
      $('#fcal').textContent = fmt(n.cal); $('#fmac').textContent = mt(n);
    };
    const fu = $('#funit'); if (fu) fu.onchange = () => {
      // keep the same amount of food when switching units
      const f = I().foodById.get(m.food), prev = m.unit || f.unit, base = toFoodUnits(f, fq.value, prev);
      m.unit = fu.value; fq.value = Math.round(base / toFoodUnits(f, 1, fu.value) * 100) / 100; fq.dispatchEvent(new Event('input'));
    };
    const eq = $('#eqty'); if (eq) eq.oninput = () => {
      const l = m.entry, f = l.food && I().foodById.get(l.food);
      if (f) {
        const n = nutrFor(f, eq.value, $('#eunit') ? $('#eunit').value : l.unit);
        $('#ecal').textContent = fmt(n.cal); const em = $('#emac'); if (em) em.textContent = mt(n);
      } else {
        const c = l.cal / (l.qty || 1) * (Number(eq.value) || 0);
        $('#ecal').textContent = fmt(c); const ci = $('#ecalin'); if (ci) ci.value = r0(c);
      }
    };
    const eu = $('#eunit'); if (eu) { let prevU = eu.value; eu.onchange = () => {
      const f = I().foodById.get(m.entry.food), base = toFoodUnits(f, eq.value, prevU);
      eq.value = Math.round(base / toFoodUnits(f, 1, eu.value) * 100) / 100; prevU = eu.value; eq.dispatchEvent(new Event('input'));
    }; }
    document.querySelectorAll('[data-svq]').forEach(b => b.onclick = () => {
      const sel = $('#eunit') || $('#funit'), inp = $('#eqty') || $('#fqty'); if (!sel || !inp) return;
      sel.value = b.dataset.svu; if (m.type === 'food') m.unit = b.dataset.svu;
      if ($('#eunit')) sel.dispatchEvent(new Event('change'));   // keeps the edit screen's unit tracker in step
      inp.value = b.dataset.svq; inp.dispatchEvent(new Event('input'));
    });
    document.querySelectorAll('[data-frac]').forEach(b => b.onclick = () => {
      const inp = $('#eqty') || $('#fqty'); if (!inp) return;
      inp.value = Math.round((Math.floor(Number(inp.value) || 0) + Number(b.dataset.frac)) * 1000) / 1000; inp.dispatchEvent(new Event('input'));
    });
  }
  function modalAct(a) {
    const m = state.modal;
    if (a === 'close') return closeModal();
    if (a === 'back') { stopScan(); state.modal = m.back; return renderModal(); }
    if (a.startsWith('wz')) return wzModalAct(a, m);
    if (a === 'foodsave') {
      const f = I().foodById.get(m.food), qty = Number($('#fqty').value);
      if (!(qty > 0)) return toast('Enter an amount');
      // read the unit before closing: closeModal removes the sheet, and a missing select fell back to the food's base unit (2 servings -> 2 g)
      const unit = $('#funit') ? $('#funit').value : (m.unit || f.unit);
      if (wizOf(m)) { closeModal(); return wzAddEntries([entryFromFood(f, qty, m.slot, unit)], m.slot); }
      closeModal(); return addEntries([entryFromFood(f, qty, m.slot, unit)]);
    }
    if (a === 'mealsave' || a === 'mealsaveplan') {
      const off = m.off || [];
      const es = m.group.items.filter((x, i) => !off.includes(i)).map(x => {
        const f = x.food && I().foodById.get(x.food);
        return f ? entryFromFood(f, x.qty, m.slot, x.unit) : { food: '', meal: m.slot, name: x.name, qty: x.qty, unit: x.unit, cal: x.cal, pro: x.pro ?? null, fib: x.fib ?? null, carb: x.carb ?? null, fat: x.fat ?? null, est: !!x.est };
      });
      if (wizOf(m)) {   // a whole saved meal stays one item in the plan
        if (m.group.id && !off.length) { const w = wiz(); w.items.push(wzMealItem(m.group, m.slot, 'manual')); wzSave(); closeModal(); return toast(`Added to ${m.slot} in the plan`); }
        closeModal(); return wzAddEntries(es, m.slot);
      }
      closeModal(); addEntries(es);
      // "Add as not eaten yet": items land planned (unticked) so he can tick each one off when eaten
      if (a === 'mealsaveplan' && state.date <= today()) { es.forEach(e => markPlanned(e, true)); render(); }
      return;
    }
    if (a === 'mealsavenew') {
      const name = ($('#mname').value || '').trim(); if (!name) return toast('Give the meal a name');
      const items = m.items.map(l => ({ food: l.food, name: l.name, qty: l.qty, unit: l.unit, cal: l.cal, pro: l.pro, fib: l.fib, carb: l.carb, fat: l.fat, est: l.est }));
      const cal = Math.round(items.reduce((a, x) => a + (x.cal || 0), 0)), id = 'M' + uid('').toUpperCase();
      (state.data.meals = state.data.meals || []).push({ id, name, items: JSON.stringify(items), cal }); persist();
      enqueue('append', { tab: 'Meals', rows: [{ MealID: id, 'Meal name': name, 'Items (FoodID x qty)': JSON.stringify(items), Calories: cal, Notes: 'Saved in app' }] });
      closeModal(); return toast(`Saved "${name}" · find it under Meals`);
    }
    if (a === 'mealdel') {
      const id = m.group.id; state.data.meals = (state.data.meals || []).filter(x => x.id !== id); persist();
      enqueue('delete', { tab: 'Meals', id }); closeModal(); return toast('Saved meal deleted');
    }
    if (a === 'copygo') {
      const to = $('#cdate').value; if (!to) return toast('Pick a date');
      const x = dayTotals(state.date), all = ALL_SLOTS.filter(sl => x.log.some(l => l.meal === sl)), slots = m.slots || all;
      const es = x.log.filter(l => slots.includes(l.meal)).map(l => ({ food: l.food, meal: l.meal, name: l.name, qty: l.qty, unit: l.unit, cal: l.cal, pro: l.pro, fib: l.fib, carb: l.carb, fat: l.fat, est: l.est }));
      if (es.length) addEntries(es, to, true);
      if (!m.noEx) x.ex.forEach(e => { const n = { id: uid('X'), date: to, name: e.name, min: e.min, cal: e.cal, source: 'Copied', planned: to > today(), est: !!e.est }; state.data.exercise.push(n); enqueue('addExercise', { entry: n, budget: budgetFor(to) }); enqueue('update', { tab: 'Exercise', id: n.id, values: { Planned: n.planned ? 'Yes' : 'No', Estimate: n.est ? 'Yes' : 'No' } }); });
      ensureLocalDay(to); persist(); closeModal(); render();
      return toast(`Copied ${es.length} item${es.length === 1 ? '' : 's'} to ${dayLabel(to)}`, 'Go there', () => { state.date = to; render(); });
    }
    if (a === 'quicksave' || a === 'quicksure') {
      const name = ($('#qname').value || '').trim(); if (!name) return toast('Type what you ate');
      const cal = Number($('#qcal').value) || 0;
      if (a === 'quicksure' && !cal) return toast('Enter the calories, or let your dietitian estimate');
      const est = a !== 'quicksure';   // Estimate No = sure of the calories: the dietitian never changes them
      // Saved as a food (Source 'Quick entry', Estimate Yes) so it shows in search next time; the dietitian fills in details overnight.
      let f = state.data.foods.find(x => x.name.trim().toLowerCase() === name.toLowerCase() && x.unit === 'Serving' && Number(x.cal || 0) === cal && !!x.est === est);
      if (!f) {
        f = { id: uid('tmp'), tempId: '', name, brand: '', unit: 'Serving', per: 1, cal, pro: null, fib: null, carb: null, fat: null, barcode: '', source: 'Quick entry', est };
        f.tempId = f.id; state.data.foods.push(f); enqueue('addFood', { food: { ...f } }); persist();
      }
      if (wizOf(m)) { closeModal(); return wzAddEntries([entryFromFood(f, 1, m.slot, 'Serving')], m.slot); }
      closeModal(); return addEntries([entryFromFood(f, 1, m.slot || defaultSlot(), 'Serving')]);
    }
    if (a === 'entrysave') {
      const l = m.entry, qty = Number($('#eqty').value); if (!(qty > 0)) return toast('Enter an amount');
      const f = l.food && I().foodById.get(l.food);
      saveBrand(f); saveName(f);
      if (!f) { const nv = ($('#ename') ? $('#ename').value : '').trim().replace(/\s+/g, ' '); if (nv) l.name = nv; }
      if (f) Object.assign(l, entryFromFood(f, qty, $('#emeal').value, $('#eunit') ? $('#eunit').value : l.unit), { id: l.id, date: l.date, time: l.time, planned: l.planned });
      else { const ci = $('#ecalin'); l.qty = qty; l.cal = ci ? Number(ci.value) || 0 : l.cal; l.meal = $('#emeal').value; }
      persist(); enqueue('updateLog', { id: l.id, entry: l }); closeModal(); return render();
    }
    if (a === 'brandsave') { const f = m.entry.food && I().foodById.get(m.entry.food); const nm = saveName(f), ch = saveBrand(f); closeModal(); render();
      return toast(nm && ch ? 'Name and brand saved' : nm ? `Renamed: ${f.name}` : ch ? (f.brand ? `Brand set: ${f.brand}` : 'Brand cleared') : 'No change'); }
    if (a === 'entryate') { const l = m.entry; markPlanned(l, false); closeModal(); render(); return toast('Confirmed', 'Undo', () => { markPlanned(l, true); render(); }); }
    if (a === 'entryplan') { const l = m.entry; markPlanned(l, true); closeModal(); render(); return toast('Moved back to planned', 'Undo', () => { markPlanned(l, false); render(); }); }
    if (a === 'delmealgo') { const { date, slot } = m; closeModal(); return deleteMeal(date, slot); }
    if (a === 'entrydel') {
      const l = m.entry; state.data.log = state.data.log.filter(x => x !== l); persist();
      enqueue('deleteLog', { id: l.id }); closeModal(); render(); return toast('Deleted');
    }
    if (a === 'xplan') { m.planned = !m.planned; return renderModal(); }
    if (a === 'exsave') {
      const name = String(m.name || '').trim(), cal = Number(m.cal), min = Number(m.min) || null;
      if (!name || !(cal > 0)) return toast('Enter minutes or calories');
      const est = !!m.estField;
      if (wizOf(m)) { const w = wiz(); w.ex.push({ key: uid('x'), kind: 'manual', name, min, cal, est }); wzSave(); closeModal(); return toast(`${name} added to the plan`); }
      const e = { id: uid('X'), date: state.date, name, min, cal, source: 'Manual', est, planned: !!m.planned };
      state.data.exercise.push(e); ensureLocalDay(state.date); persist();
      enqueue('addExercise', { entry: e, budget: budgetFor(state.date) });
      enqueue('update', { tab: 'Exercise', id: e.id, values: { Planned: e.planned ? 'Yes' : 'No', Estimate: est ? 'Yes' : 'No' } });
      // a new activity with both numbers entered joins the library at his rate
      const lib = state.data.exLib || [];
      if (!est && min > 0 && !lib.some(x => x.name.toLowerCase() === name.toLowerCase())) {
        const nid = 'EX' + uid('').toUpperCase(); lib.push({ id: nid, name, rate: +(cal / min).toFixed(2) }); state.data.exLib = lib; persist();
        enqueue('append', { tab: 'Exercises', rows: [{ ExerciseID: nid, Activity: name, [PERSON + ' cal/min']: +(cal / min).toFixed(2), Notes: 'Added in app ' + today() }] });
      }
      closeModal(); render(); return toast(e.planned ? `${name} planned` : `${name} added`);
    }
    if (a === 'scan') { state.modal = { type: 'scan', back: m }; renderModal(); return startScan(); }
    if (a === 'bcgo') return lookupBarcode($('#bcin').value);
    if (a === 'svedit') {
      const f = I().foodById.get(m.food), sv = servingOf(f, 'Serving');
      m.svEdit = { name: sv ? sv.name || '' : '', grams: sv ? r1(sv.grams) : '', warn: '' }; renderModal();
      const g = $('#svg'); if (g) g.focus(); return;
    }
    if (a === 'svcancel') { delete m.svEdit; return renderModal(); }
    if (a === 'savesv' || a === 'svremove') {
      const f = I().foodById.get(m.food), old = servingOf(f, 'Serving');
      const g = a === 'svremove' ? 0 : Number($('#svg').value), name = a === 'svremove' ? '' : ($('#svname').value || '').trim().replace(/\s+/g, ' ').slice(0, 30);
      if (a === 'savesv') {
        if (!(g > 0)) return toast('Enter the grams in one serving');
        const w = svWarnText(g);
        if (w && !(m.svEdit.warn && Number(m.svEdit.grams) === g)) { m.svEdit = { name, grams: g, warn: w }; return renderModal(); }
      }
      // keep the same amount of food on screen when the serving it's counted in changes
      const onSv = String(m.unit || '').toLowerCase() === 'serving', base = onSv && old ? toFoodUnits(f, m.qty, 'Serving') : null;
      const sv = { food: f.id, unit: 'Serving', grams: g, name, id: uid('S'), local: Date.now() };
      (state.data.servings = state.data.servings || []).push(sv); persist();
      enqueue('append', { tab: 'Servings', headers: ['FoodID', 'Unit', 'Grams', 'Note', 'EntryID', 'Name'],
        rows: [{ FoodID: f.id, Unit: 'Serving', Grams: g, Note: a === 'svremove' ? 'Removed in app' : old ? 'Edited in app' : 'Set in app', EntryID: sv.id, Name: name }] });
      if (a === 'svremove' && onSv) { m.unit = canonUnit(f.unit); m.qty = r1(base || 0); }
      else if (a === 'savesv' && !old) { m.unit = 'Serving'; m.qty = 1; }
      delete m.svEdit; renderModal();
      return toast(a === 'svremove' ? 'Serving removed' : `Saved: 1 ${(name || 'serving').toLowerCase()} = ${r1(g)} g`);
    }
    if (a === 'schedsave') { const H = (m.high || []).length; return H > 0 && H < 7 ? saveSchedule(m.high, m.extra ?? 150) : saveSchedule([], 0); }
    if (a === 'coachreply') { state.modal = { type: 'tell', to: 'Dietitian' }; return renderModal(); }
    if (a === 'tellsave') {
      const msg = ($('#tellmsg').value || '').trim(); if (!msg) return toast('Type or dictate a message');
      enqueue('append', { tab: 'Feedback', headers: ['Date', 'Time', 'Person', 'For', 'Message', 'Status', 'EntryID'],
        rows: [{ Date: today(), Time: nowHM(), Person: PERSON, For: m.to, Message: msg, Status: 'New', EntryID: uid('T') }] });
      closeModal(); return toast(`Saved for your ${m.to.toLowerCase()}`);
    }
    if (a === 'exupd') {
      const e = m.entry, cal = Number(m.cal); if (m.cal === '' || !(cal >= 0)) return toast('Enter calories');
      const changed = cal !== r0(e.cal) || (Number(m.min) || null) !== (e.min || null);
      const nn = String(m.newName ?? e.name).trim().replace(/\s+/g, ' ') || e.name;
      e.cal = cal; e.min = Number(m.min) || null; if (changed) e.est = !!m.estField; e.name = nn; persist(); idx = null;
      enqueue('update', { tab: 'Exercise', id: e.id, values: { Activity: nn, Minutes: e.min ?? '', Calories: cal, Estimate: e.est ? 'Yes' : 'No' } }); closeModal(); render(); return toast('Saved');
    }
    if (a === 'exdid') { const e = m.entry; markExPlanned(e, false); closeModal(); render(); return toast('Done', 'Undo', () => { markExPlanned(e, true); render(); }); }
    if (a === 'exreplan') { const e = m.entry; markExPlanned(e, true); closeModal(); render(); return toast('Moved back to planned', 'Undo', () => { markExPlanned(e, false); render(); }); }
    if (a === 'exdel') {
      const e = m.entry; state.data.exercise = state.data.exercise.filter(x => x !== e); persist();
      enqueue('deleteExercise', { id: e.id }); closeModal(); return render();
    }
  }


  // ---------- 🪄 Meal Wizard ----------
  // Builds a day's plan from the person's own foods (logged in the last 180 days) to hit the calorie and macro targets.
  // Runs entirely in the browser (instant, offline). Plan items look like Log entries plus:
  //   key, kind ('wand' = the wand's pick, 'manual' = + Add or a loaded plan, 'pulled' = Pull in day), locked (wand keeps it),
  //   sub (a saved meal: one item holding its entries), src/srcDate (pulled from an existing row, so Apply never doubles it).
  // Saved day plans live in the 'Day Plans' tab (generic append/update/delete; see CLAUDE.md for the format).
  const WZ_DAYS = 180, WZ_CAP = 3;
  const WZ_PLAN_HEADERS = ['PlanID', 'Person', 'Name', 'Items (JSON)', 'Exercise (JSON)', 'Calories', 'Protein (g)', 'Carbs (g)', 'Fat (g)', 'Fiber (g)', 'Updated', 'Notes'];
  function wiz() {
    if (!state.wiz) state.wiz = load('wiz', null);
    let w = state.wiz;
    if (!w || !Array.isArray(w.items)) w = state.wiz = { date: today(), items: [], ex: [], noEx: true, chk: {}, tol: { cal: 50, g: 10 } };
    if (!w.chk) w.chk = {}; if (!w.tol) w.tol = { cal: 50, g: 10 }; if (!w.ex) w.ex = [];
    if (w.date < today()) w.date = today();
    return w;
  }
  const wzSave = () => save('wiz', state.wiz);
  const wzOn = (w, k) => (w.chk[k] ?? true) && (k === 'cal' || macroGoal(k) != null);
  const wzIds = it => it.sub ? it.sub.map(x => x.food || x.name) : [it.food || it.name];
  const wizOf = m => { for (let x = m, n = 0; x && n < 8; x = x.back, n++) if (x.wiz) return true; return false; };
  const wzDay = d => parse(d).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  function wzTargets(w, extraEx = 0) {
    const budget = budgetFor(w.date), exCal = w.ex.reduce((a, e) => a + (Number(e.cal) || 0), 0) + extraEx;
    const t = { budget, exCal, cal: budget + exCal };
    MACROS.forEach(([k]) => { t[k] = macroGoal(k); });
    return t;
  }
  function wzTotals(items) {
    const T = { cal: 0, pro: 0, carb: 0, fat: 0, fib: 0 };
    for (const it of items) { T.cal += Number(it.cal) || 0; for (const k of ['pro', 'carb', 'fat', 'fib']) T[k] += Number(it[k]) || 0; }
    return T;
  }
  // penalty past the "close enough" tolerance, and what's off; ok = every checked target met
  function wzEval(T, tg, w) {
    let pen = 0; const miss = [];
    const tc = Number(w.tol.cal) || 0, tm = Number(w.tol.g) || 0;
    if (wzOn(w, 'cal')) {
      const d = T.cal - tg.cal;
      if (Math.abs(d) > tc) { pen += (Math.abs(d) - tc) / 50; miss.push(`Calories ${fmt(Math.abs(d))} ${d > 0 ? 'over' : 'under'}`); }
      pen += Math.abs(d) / 3000;   // inside the tolerance, closer is still a little better
    }
    for (const [k, lb] of MACROS) {
      if (!wzOn(w, k)) continue;
      const g = tg[k];
      if (MACRO_MIN[k]) { const s = g - T[k]; if (s > tm) { pen += (s - tm) / 10; miss.push(`${lb} ${r0(s)} g short`); } }
      else { const o = T[k] - g; if (o > tm) { pen += (o - tm) / 10; miss.push(`${lb} ${r0(o)} g over`); } }
    }
    return { pen, miss, ok: !miss.length };
  }
  // an amount he has logged, in sensible steps: servings when the food has one, else rounded grams; other units in quarters
  function wzPortion(f, qty, unit) {
    qty = Number(qty); if (!(qty > 0)) return null;
    const fam = familyOf(unit);
    if (fam && fam.name === 'weight') {
      const g = qty * fam.map[fam.unit], sv = servingOf(f, 'Serving') || servingsFor(f).find(x => !familyOf(x.unit));
      if (sv && sv.grams > 0) return { qty: Math.max(0.5, Math.round(g / sv.grams * 2) / 2), unit: sv.unit };
      const step = g < 100 ? 5 : 10; return { qty: Math.max(step, Math.round(g / step) * step), unit: 'Gram' };
    }
    const sv = servingOf(f, unit);
    return { qty: Math.max(0.25, Math.round(qty * 4) / 4), unit: sv ? sv.unit : canonUnit(unit) };
  }
  // what he's eaten in the last 180 days: foods per slot with the amounts he had, saved meals, slot habits, activities
  let wzCache = null;
  function wzCands() {
    const d = state.data, key = [d.log.length, d.foods.length, (d.meals || []).length, d.exercise.length, (d.servings || []).length, today()].join('|');
    if (wzCache && wzCache.key === key) return wzCache;
    const t = today(), from = addDays(t, -WZ_DAYS), F = I().foodById;
    const foods = new Map(), groups = new Map(), days = new Set();
    for (const l of d.log) {
      if (l.date < from || l.date > t || isPlanned(l)) continue;
      days.add(l.date);
      const gk = l.date + '|' + l.meal; if (!groups.has(gk)) groups.set(gk, []); groups.get(gk).push(l);
      const f = l.food && F.get(l.food); if (!f || !(f.cal > 0)) continue;
      let c = foods.get(f.id); if (!c) foods.set(f.id, c = { f, n: 0, slots: new Map(), por: new Map() });
      c.n++; c.slots.set(l.meal, (c.slots.get(l.meal) || 0) + 1);
      const p = wzPortion(f, l.qty, l.unit); if (!p) continue;
      const pk = p.qty + '|' + p.unit, o = c.por.get(pk); if (o) o.n++; else c.por.set(pk, { ...p, n: 1 });
    }
    const slotUse = new Map(), slotSizes = new Map();
    for (const [gk, its] of groups) {
      const s = gk.split('|')[1]; slotUse.set(s, (slotUse.get(s) || 0) + 1);
      if (!slotSizes.has(s)) slotSizes.set(s, []); slotSizes.get(s).push(Math.min(WZ_CAP, its.length));
    }
    const nd = Math.max(1, days.size); for (const [s, v] of slotUse) slotUse.set(s, Math.min(1, v / nd));
    const meals = [];
    for (const g of savedMeals()) {
      const sig = mealSig(g.items), slots = new Map(); let n = 0;
      for (const [gk, its] of groups) if (mealSig(its) === sig) { const s = gk.split('|')[1]; slots.set(s, (slots.get(s) || 0) + 1); n++; }
      if (n) meals.push({ meal: g, n, slots });
    }
    const list = [...foods.values()].map(c => ({ ...c, por: [...c.por.values()].sort((a, b) => b.n - a.n).slice(0, 4) })).filter(c => c.por.length);
    const exm = new Map();
    for (const e of d.exercise) {
      if (e.date < from || e.date > t || isPlannedEx(e) || !(e.cal > 0)) continue;
      const k = String(e.name || '').trim(); if (!k) continue;
      if (!exm.has(k)) exm.set(k, []); exm.get(k).push(e);
    }
    const med = a => { const s = a.slice().sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
    const acts = [...exm.entries()].map(([name, es]) => {
      const mins = es.filter(e => e.min > 0).map(e => e.min);
      return { name, n: es.length, min: mins.length ? Math.max(5, Math.round(med(mins) / 5) * 5) : null, cal: Math.round(med(es.map(e => e.cal)) / 10) * 10 };
    }).filter(a => a.cal >= 50).sort((a, b) => b.n - a.n).slice(0, 5);
    return (wzCache = { key, foods: list, byId: new Map(list.map(c => [c.f.id, c])), meals, slotUse, slotSizes, acts });
  }
  const wzSkip = (it, w) => MACROS.some(([k]) => wzOn(w, k) && it[k] == null);
  function wzFoodItem(c, p, slot) { return { ...entryFromFood(c.f, p.qty, slot, p.unit), key: uid('w'), kind: 'wand', locked: false }; }
  function wzGroup(g) {
    const s = k => g.sub.some(x => x[k] == null) ? null : Math.round(g.sub.reduce((a, x) => a + Number(x[k]), 0) * 10) / 10;
    Object.assign(g, { qty: 1, unit: 'meal', cal: Math.round(g.sub.reduce((a, x) => a + (Number(x.cal) || 0), 0)), pro: s('pro'), fib: s('fib'), carb: s('carb'), fat: s('fat'), est: g.sub.some(x => x.est) });
    return g;
  }
  function wzMealItem(g, slot, kind = 'wand') {
    const sub = g.items.map(x => { const f = x.food && I().foodById.get(x.food);
      return f ? entryFromFood(f, x.qty, slot, x.unit) : { food: '', meal: slot, name: x.name, qty: x.qty, unit: x.unit, cal: x.cal, pro: x.pro ?? null, fib: x.fib ?? null, carb: x.carb ?? null, fat: x.fat ?? null, est: !!x.est }; });
    return wzGroup({ key: uid('w'), kind, locked: kind !== 'wand', meal: slot, name: g.name, mealId: g.id, sub });
  }
  // randomized fill + hill climb, several restarts; any result inside the tolerance can win, so rerolling varies
  function wzSearch(w, tg, restarts) {
    const C = wzCands(), slots = visibleSlots(), kept = w.items.filter(it => it.locked);
    const opts = new Map(slots.map(s => [s, []]));
    for (const c of C.foods) for (const [s, n] of c.slots) if (opts.has(s) && !wzSkip(wzFoodItem(c, c.por[0], s), w)) opts.get(s).push({ c, n, w: Math.sqrt(n) });
    for (const m of C.meals) for (const [s, n] of m.slots) if (opts.has(s) && !wzSkip(wzMealItem(m.meal, s), w)) opts.get(s).push({ m, n, w: Math.sqrt(n) * 1.2 });
    const pick = arr => { let x = arr.reduce((a, o) => a + o.w, 0) * Math.random(); for (const o of arr) { x -= o.w; if (x <= 0) return o; } return arr[arr.length - 1]; };
    const mk = (o, s) => { const it = o.m ? wzMealItem(o.m.meal, s) : wzFoodItem(o.c, pick(o.c.por.map(p => ({ ...p, w: p.n }))), s); it._n = o.n; return it; };
    const free = (items, o, except) => { const used = new Set(items.filter(i => i !== except).flatMap(wzIds)); return !(o.m ? o.m.meal.items.map(x => x.food || x.name) : [o.c.f.id]).some(id => used.has(id)); };
    const score = items => { const e = wzEval(wzTotals(items), tg, w); let o = e.pen; for (const i of items) if (i._n) o += 0.05 / Math.sqrt(i._n); return { e, o }; };
    const inSlot = (items, s) => items.filter(i => i.meal === s).length;
    const results = [];
    for (let r = 0; r < restarts; r++) {
      let items = kept.slice();
      for (const s of slots) {
        const have = inSlot(items, s);
        if (!opts.get(s).length || have >= WZ_CAP) continue;
        if (!have && Math.random() > (C.slotUse.get(s) || 0)) continue;   // slots he rarely uses stay empty most of the time
        const sizes = C.slotSizes.get(s) || [1], k = Math.max(1, sizes[Math.floor(Math.random() * sizes.length)]) - have;
        for (let j = 0; j < k; j++) { const av = opts.get(s).filter(o => free(items, o)); if (!av.length) break; items.push(mk(pick(av), s)); }
      }
      let cur = score(items);
      for (let step = 0; step < 120; step++) {
        const wand = items.filter(i => !i.locked), mv = Math.random(); let next = null;
        if (mv < 0.4 && wand.length) {
          const a = wand[Math.floor(Math.random() * wand.length)], av = (opts.get(a.meal) || []).filter(o => free(items, o, a));
          if (av.length) { const n = mk(pick(av), a.meal); next = items.map(i => i === a ? n : i); }
        } else if (mv < 0.65 && wand.length) {
          const a = wand[Math.floor(Math.random() * wand.length)], c = !a.sub && C.byId.get(a.food);
          if (c && c.por.length > 1) { const n = wzFoodItem(c, c.por[Math.floor(Math.random() * c.por.length)], a.meal); n._n = a._n; next = items.map(i => i === a ? n : i); }
        } else if (mv < 0.85) {
          const s = slots[Math.floor(Math.random() * slots.length)];
          if (((C.slotUse.get(s) || 0) >= 0.1 || inSlot(items, s)) && inSlot(items, s) < WZ_CAP) {
            const av = opts.get(s).filter(o => free(items, o)); if (av.length) next = items.concat(mk(pick(av), s));
          }
        } else if (wand.length) { const a = wand[Math.floor(Math.random() * wand.length)]; next = items.filter(i => i !== a); }
        if (!next) continue;
        const sc = score(next); if (sc.o < cur.o) { items = next; cur = sc; }
      }
      results.push({ items, ...cur });
    }
    const ok = results.filter(x => x.e.ok);
    if (ok.length) return pick(ok.map(x => ({ x, w: Math.exp(-x.o * 4) }))).x;
    return results.sort((a, b) => a.o - b.o)[0];
  }
  function wzWand() {
    const w = wiz(), C = wzCands();
    if (!C.foods.length && !C.meals.length) return toast('No foods logged in the last 180 days yet');
    w.ex = w.ex.filter(e => e.kind !== 'suggest');
    w.items = w.items.filter(i => i.locked);
    let best = wzSearch(w, wzTargets(w), 30), sug = null;
    // food alone falls short: try one of his usual activities at his typical length and burn
    if (!best.e.ok && !w.noEx && wzOn(w, 'cal')) {
      for (const a of C.acts.slice(0, 4)) {
        const r = wzSearch(w, wzTargets(w, a.cal), 12);
        if (r.o < best.o - 0.5 && (!sug || r.o < sug.r.o)) sug = { a, r };
      }
      if (sug) best = sug.r;
    }
    w.items = best.items.map(i => { const c = { ...i }; delete c._n; return c; });
    if (sug) w.ex.push({ key: uid('x'), kind: 'suggest', name: sug.a.name, min: sug.a.min, cal: sug.a.cal, est: true });
    wzSave(); render();
    const e = wzEval(wzTotals(w.items), wzTargets(w), w);
    toast(e.ok ? (sug ? `🪄 Targets met with +${sug.a.min ? sug.a.min + ' min ' : ''}${sug.a.name}` : '🪄 All targets met') : `🪄 Closest I could get · ${e.miss[0]}`);
  }
  // about 3 swaps in the same meal that keep the totals close (plus other amounts he has had of this food)
  function wzSwaps(w, it) {
    const C = wzCands(), tg = wzTargets(w), others = w.items.filter(i => i !== it), used = new Set(others.flatMap(wzIds)), out = [];
    for (const c of C.foods) {
      if (!c.slots.has(it.meal) || used.has(c.f.id) || c.f.id === it.food) continue;
      for (const p of c.por) { const n = wzFoodItem(c, p, it.meal); if (wzSkip(n, w)) break; n._n = c.slots.get(it.meal); out.push(n); }
    }
    for (const m of C.meals) {
      if (!m.slots.has(it.meal) || it.mealId === m.meal.id || m.meal.items.some(x => used.has(x.food || x.name))) continue;
      const n = wzMealItem(m.meal, it.meal); if (!wzSkip(n, w)) { n._n = m.slots.get(it.meal); out.push(n); }
    }
    const best = new Map();
    for (const n of out) {
      const s = wzEval(wzTotals(others.concat(n)), tg, w).pen + 0.05 / Math.sqrt(n._n || 1) + Math.random() * 0.08, k = n.mealId || n.food;
      if (!best.has(k) || s < best.get(k).s) best.set(k, { n, s });
    }
    return [...best.values()].sort((a, b) => a.s - b.s).slice(0, 3).map(x => { delete x.n._n; return x.n; });
  }
  async function loadDayPlans() {
    try {
      const gen = editGen;
      const j = await api('read', { tab: 'Day Plans', person: PERSON });
      if (readStale(gen)) return;
      const js = v => { try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; } };
      const rows = j.rows.filter(r => r.PlanID && r.Name).map(r => ({ id: String(r.PlanID), name: String(r.Name), items: js(r['Items (JSON)']), ex: js(r['Exercise (JSON)']),
        cal: Number(r.Calories) || 0, pro: r['Protein (g)'] === '' ? null : Number(r['Protein (g)']) }));
      // keep changes still waiting to save (a just-saved plan, an edit, a delete) so the read can't undo them
      const q = state.queue.filter(x => x.body && x.body.tab === 'Day Plans'), local = new Map((state.data.dayPlans || []).map(x => [x.id, x]));
      const adding = new Set(q.filter(x => x.action === 'append').flatMap(x => x.body.rows.map(r => r.PlanID)));
      const editing = new Set(q.filter(x => x.action === 'update').map(x => x.body.id)), gone = new Set(q.filter(x => x.action === 'delete').map(x => x.body.id));
      const have = new Set(rows.map(x => x.id));
      state.data.dayPlans = rows.map(x => editing.has(x.id) && local.get(x.id) ? local.get(x.id) : x).concat([...adding].filter(id => !have.has(id) && local.get(id)).map(id => local.get(id))).filter(x => !gone.has(x.id));
      persist(); if (state.modal && state.modal.type === 'wzplans') renderModal();
    } catch (e) { if (/no such tab/.test(String(e.message))) { state.data.dayPlans = []; persist(); } }
  }

  // ----- wizard screen -----
  function wizView() {
    const w = wiz(), tg = wzTargets(w), T = wzTotals(w.items), ev = wzEval(T, tg, w), slots = visibleSlots();
    const tc = Number(w.tol.cal) || 0, tm = Number(w.tol.g) || 0, hasNone = !w.items.length && !w.ex.length;
    const chk = k => `<input type="checkbox" class="wz-chk" data-wzchk="${k}" ${wzOn(w, k) ? 'checked' : ''} ${k !== 'cal' && macroGoal(k) == null ? 'disabled' : ''} aria-label="Aim for this target">`;
    const calSt = !wzOn(w, 'cal') ? 'off' : Math.abs(T.cal - tg.cal) <= tc ? 'met' : T.cal > tg.cal ? 'over' : '';
    const calPct = tg.cal > 0 ? Math.min(100, T.cal / tg.cal * 100) : 0;
    const chip = (k, lb) => {
      const g = tg[k], v = T[k], on = wzOn(w, k);
      const st = g == null ? 'off nogoal' : (on ? '' : 'off ') + (MACRO_MIN[k] ? (v >= g - tm ? 'met' : '') : (v > g + tm ? 'over' : 'met'));
      return `<label class="mac wz ${st}">${chk(k)}<span>${lb}</span><b>${r0(v)}${g != null ? `<small> / ${r0(g)}</small>` : ''} g</b>${g != null ? `<i class="mac-bar"><i style="width:${Math.min(100, v / g * 100)}%"></i></i>` : '<small class="wz-nogoal">no goal</small>'}</label>`;
    };
    const status = hasNone ? '<div class="wz-status">Tap 🪄 Wand to build a day from foods you eat</div>'
      : ev.ok ? '<div class="wz-status ok">✓ All checked targets met</div>' : `<div class="wz-status bad">${esc(ev.miss.join(' · '))}</div>`;
    let h = `<section class="card wz-top">
      <div class="field"><label>Plan for</label><input id="wzdate" type="date" value="${esc(w.date)}" min="${today()}"></div>
      <div class="wz-cal ${calSt}"><label class="wz-lbl">${chk('cal')}<span>Calories</span></label><b>${fmt(T.cal)}<small> / ${fmt(tg.cal)}</small></b></div>
      <div class="bar"><div class="fill ${calSt === 'over' ? 'over' : ''}" style="width:${calPct}%"></div></div>
      <div class="wz-budget">Budget ${fmt(tg.budget)}${tg.exCal ? ` + ${fmt(tg.exCal)} exercise` : ''} · ${esc(dayLabel(w.date))}</div>
      <div class="macros">${MACROS.map(([k, lb]) => chip(k, lb)).join('')}</div>
      ${status}<button class="link-btn wz-tol" data-wzact="tol">Close enough: ±${fmt(tc)} cal · ±${fmt(tm)} g ›</button></section>`;
    const tag = it => it.kind === 'pulled' ? ' · <span class="wz-tag">pulled in</span>' : it.kind === 'manual' ? ' · <span class="wz-tag">added</span>' : '';
    const row = it => `<div class="entry wz-item ${it.locked ? 'kept' : ''}" role="button" data-wzitem="${esc(it.key)}">
      <div class="nm"><div>${it.sub ? '⭐ ' : ''}${esc(it.name)}${it.est ? '<span class="est">EST</span>' : ''}</div><small>${it.sub ? `${it.sub.length} items` : esc(qtyText(it))}${tag(it)}</small></div>
      <div class="cal">${fmt(it.cal)}${state.macro ? '' : ''}</div>
      <button class="wz-pin ${it.locked ? 'on' : ''}" data-wzpin="${esc(it.key)}" aria-label="${it.locked ? 'Unlock' : 'Keep'}">📌</button><button class="wz-x" data-wzdel="${esc(it.key)}" aria-label="Remove">✕</button></div>`;
    for (const s of slots) {
      const its = w.items.filter(i => i.meal === s);
      h += `<section class="card"><h2>${s}<small>${its.length ? fmt(its.reduce((a, i) => a + (Number(i.cal) || 0), 0)) + ' cal' : ''}</small></h2>${its.map(row).join('')}<button class="add-line" data-wzadd="${s}">+ Add</button></section>`;
    }
    const other = w.items.filter(i => !slots.includes(i.meal));
    if (other.length) h += `<section class="card"><h2>Other<small>hidden meals</small></h2>${other.map(row).join('')}</section>`;
    h += `<section class="card"><h2>Exercise<small>${tg.exCal ? '+' + fmt(tg.exCal) + ' cal' : ''}</small></h2>
      ${w.ex.map(e => `<div class="entry wz-item ${e.kind === 'suggest' ? 'wz-sug' : ''}"><div class="nm"><div>${e.kind === 'suggest' ? '💡 ' : ''}${e.min ? '+' + r0(e.min) + ' min ' : ''}${esc(e.name)}</div><small>${e.kind === 'suggest' ? `suggested · tap Keep to use it` : e.kind === 'pulled' ? 'pulled in' : 'added'}</small></div><div class="cal">${fmt(e.cal)}</div>
        ${e.kind === 'suggest' ? `<button class="btn ghost wz-keep" data-wzkeep="${esc(e.key)}">Keep</button>` : ''}<button class="wz-x" data-wzexdel="${esc(e.key)}" aria-label="Remove">✕</button></div>`).join('') || '<div class="empty">No exercise in this plan</div>'}
      <button class="add-line" data-wzact="addex">+ Add exercise</button>
      <div class="toggle-row"><span>No additional exercise<small class="toggle-sub">${w.noEx ? 'The wand plans food only' : 'If food alone falls short, the wand may suggest one activity'}</small></span><button class="switch ${w.noEx ? 'on' : ''}" data-wzact="noex" aria-label="No additional exercise"></button></div></section>`;
    h += `<div class="wz-actions"><button class="btn big wz-wand" data-wzact="wand">🪄 Wand</button>
      <div class="wz-row"><button class="btn ghost" data-wzact="pull">📥 Pull in day</button><button class="btn ghost" data-wzact="apply" ${hasNone ? 'disabled' : ''}>✓ Apply</button><button class="btn ghost" data-wzact="save" ${w.items.length ? '' : 'disabled'}>💾 Save plan</button></div>
      <div class="sub">Tap a food for swaps · 📌 keeps it when you wand again</div>
      <div class="tell"><button data-wzact="plans">📂 Saved plans</button>${hasNone ? '' : '<button data-wzact="clear">🧹 Clear</button>'}</div></div>`;
    return h;
  }
  function bindWiz() {
    const w = wiz(), find = k => w.items.find(i => i.key === k);
    const wd = $('#wzdate'); if (wd) wd.onchange = () => { if (!wd.value) return; w.date = wd.value < today() ? today() : wd.value; wzSave(); render(); };
    document.querySelectorAll('[data-wzchk]').forEach(c => c.onchange = () => { w.chk[c.dataset.wzchk] = c.checked; wzSave(); render(); });
    document.querySelectorAll('[data-wzitem]').forEach(b => b.onclick = ev => { if (ev.target.closest('[data-wzpin],[data-wzdel]')) return; openModal({ type: 'wzswap', key: b.dataset.wzitem }); });
    document.querySelectorAll('[data-wzpin]').forEach(b => b.onclick = ev => { ev.stopPropagation(); const it = find(b.dataset.wzpin); if (it) { it.locked = !it.locked; wzSave(); render(); } });
    document.querySelectorAll('[data-wzdel]').forEach(b => b.onclick = ev => { ev.stopPropagation(); const it = find(b.dataset.wzdel); if (!it) return;
      const at = w.items.indexOf(it); w.items.splice(at, 1); wzSave(); render(); toast(`Removed ${it.name}`, 'Undo', () => { w.items.splice(at, 0, it); wzSave(); render(); }); });
    document.querySelectorAll('[data-wzadd]').forEach(b => b.onclick = () => openModal({ type: 'add', slot: b.dataset.wzadd, tab: 'foods', wiz: true }));
    document.querySelectorAll('[data-wzexdel]').forEach(b => b.onclick = () => { w.ex = w.ex.filter(e => e.key !== b.dataset.wzexdel); wzSave(); render(); });
    document.querySelectorAll('[data-wzkeep]').forEach(b => b.onclick = () => { const e = w.ex.find(x => x.key === b.dataset.wzkeep); if (e) { e.kind = 'manual'; wzSave(); render(); toast(`${e.name} kept`); } });
    document.querySelectorAll('[data-wzact]').forEach(b => b.onclick = () => wzAct(b.dataset.wzact));
  }
  function wzAct(a) {
    const w = wiz();
    if (a === 'wand') return wzWand();
    if (a === 'noex') { w.noEx = !w.noEx; if (w.noEx) w.ex = w.ex.filter(e => e.kind !== 'suggest'); wzSave(); return render(); }
    if (a === 'addex') return openModal({ type: 'ex', wiz: true });
    if (a === 'pull') return openModal({ type: 'wzpull', d: w.date });
    if (a === 'apply') return openModal({ type: 'wzapply', dows: [], weeks: 1, replace: false });
    if (a === 'save') return openModal({ type: 'wzsave', name: w.name || '' });
    if (a === 'plans') { loadDayPlans(); return openModal({ type: 'wzplans' }); }
    if (a === 'tol') return openModal({ type: 'wztol' });
    if (a === 'clear') {
      const prev = { items: w.items, ex: w.ex }; w.items = []; w.ex = []; delete w.name; wzSave(); render();
      return toast('Wizard cleared', 'Undo', () => { w.items = prev.items; w.ex = prev.ex; wzSave(); render(); });
    }
  }
  // + Add from the wizard: the existing add-food / meal / quick-entry / exercise sheets drop their result into the plan
  function wzAddEntries(es, slot) {
    const w = wiz(); es.forEach(e => w.items.push({ ...e, meal: slot, key: uid('w'), kind: 'manual', locked: true }));
    wzSave(); render(); toast(`Added to ${slot} in the plan`);
  }

  // ----- wizard sheets -----
  function wzSwapSheet(m) {
    const w = wiz(), it = w.items.find(i => i.key === m.key);
    if (!it) return head('Swap') + '<div class="sheet-body"><div class="empty">That item is gone.</div></div>';
    if (!m.list) m.list = wzSwaps(w, it);
    const T0 = wzTotals(w.items);
    const delta = n => { const T = wzTotals(w.items.filter(i => i !== it).concat(n)), d = (k, u) => { const v = r0(T[k] - T0[k]); return `${v > 0 ? '+' : v < 0 ? '−' : '±'}${Math.abs(v)}${u}`; };
      return `${d('cal', ' cal')} · protein ${d('pro', ' g')}`; };
    const c = !it.sub && wzCands().byId.get(it.food);
    m._por = c ? c.por.filter(p => !(Math.abs(p.qty - it.qty) < 1e-6 && p.unit === it.unit)).map(p => wzFoodItem(c, p, it.meal)) : [];
    return head(it.name) + `<div class="sheet-body">
      <div class="sub" style="text-align:left;margin:0 0 6px">${esc(it.meal)} · ${it.sub ? it.sub.map(x => esc(x.name)).join(', ') : esc(qtyText(it))} · ${fmt(it.cal)} cal${macroText(it) ? '<br>' + esc(macroText(it)) : ''}</div>
      ${m._por.length ? `<div class="sub" style="text-align:left;margin:10px 0 6px">Other amounts you've had</div><div class="wz-por">${m._por.map((n, i) => `<button class="btn ghost" data-wzpor="${i}">${esc(qtyText(n))} · ${fmt(n.cal)}</button>`).join('')}</div>` : ''}
      <div class="sub" style="text-align:left;margin:12px 0 4px">Swaps that keep you close</div>
      ${m.list.map((n, i) => `<button class="pick" data-wzswap="${i}"><div class="nm"><div>${n.sub ? '⭐ ' : ''}${esc(n.name)}</div><small>${n.sub ? n.sub.length + ' items' : esc(qtyText(n))} · ${esc(delta(n))}</small></div><div class="cal">${fmt(n.cal)}</div></button>`).join('')
        || `<div class="empty">No other foods you've had at ${esc(it.meal.toLowerCase())} fit here.</div>`}
      <button class="btn ghost big" data-m="wzmore" style="margin-top:10px">↻ Other swaps</button>
      <button class="btn big" data-m="wzpin" style="margin-top:8px">${it.locked ? '📌 Let the wand change it' : '📌 Keep this one'}</button></div>`;
  }
  function wzReplace(m, n) {
    const w = wiz(), it = w.items.find(i => i.key === m.key); if (!it) return closeModal();
    Object.assign(n, { key: it.key, kind: it.kind === 'wand' ? 'wand' : 'manual', locked: it.locked });
    delete n._n; w.items[w.items.indexOf(it)] = n; wzSave(); closeModal(); toast(`Swapped in ${n.name}`);
  }
  function wzPullSheet(m) {
    const d = m.d || wiz().date, x = dayTotals(d);
    return head('Pull in a day') + `<div class="sheet-body">
      <div class="field"><label>Day</label><input id="wzpd" type="date" value="${esc(d)}"></div>
      <div class="sub" style="text-align:left">${esc(dayLabel(d))}: ${x.log.length} food${x.log.length === 1 ? '' : 's'} (${fmt(x.eaten)} cal)${x.ex.length ? ` · ${x.ex.length} exercise (${fmt(x.burned)} cal)` : ''}</div>
      ${x.log.slice(0, 12).map(l => `<div class="entry"><div class="nm"><div>${esc(l.name)}</div><small>${esc(l.meal)} · ${esc(qtyText(l))}${isPlanned(l) ? ' · planned' : ''}</small></div><div class="cal">${fmt(l.cal)}</div></div>`).join('')}
      ${x.log.length > 12 ? `<div class="sub">+ ${x.log.length - 12} more</div>` : ''}
      <button class="btn big" data-m="wzpullgo" style="margin-top:10px" ${x.log.length || x.ex.length ? '' : 'disabled'}>📥 Pull in as locked items</button>
      <div class="sub" style="margin-top:8px">The wand fills the rest around them. Pulling in the day you're planning won't add those foods twice.</div></div>`;
  }
  function wzPull(m) {
    const w = wiz(), d = m.d || w.date, x = dayTotals(d);
    const have = new Set(w.items.map(i => i.src).filter(Boolean)), haveEx = new Set(w.ex.map(e => e.src).filter(Boolean));
    let n = 0;
    x.log.forEach(l => { const src = l.id || entryKey(l); if (have.has(src)) return;
      w.items.push({ food: l.food || '', meal: l.meal, name: l.name, qty: l.qty, unit: l.unit, cal: l.cal, pro: l.pro ?? null, fib: l.fib ?? null, carb: l.carb ?? null, fat: l.fat ?? null, est: !!l.est,
        key: uid('w'), kind: 'pulled', locked: true, src, srcDate: d }); n++; });
    x.ex.forEach(e => { const src = e.id || `${d}|${e.name}`; if (haveEx.has(src)) return;
      w.ex.push({ key: uid('x'), kind: 'pulled', name: e.name, min: e.min || null, cal: e.cal, est: !!e.est, src, srcDate: d }); n++; });
    wzSave(); closeModal(); toast(n ? `Pulled in ${n} item${n === 1 ? '' : 's'} from ${dayLabel(d)}` : 'Already pulled in');
  }
  function wzApplyDates(w, m) {
    const start = w.date < today() ? today() : w.date, end = addDays(start, 27), set = new Set([start]);
    if ((m.dows || []).length) for (let i = 0; i < (m.weeks || 1) * 7; i++) { const d = addDays(start, i); if (d > end) break; if (m.dows.includes(DOW[parse(d).getDay()])) set.add(d); }
    return [...set].sort();
  }
  function wzApplySheet(m) {
    const w = wiz(), ds = wzApplyDates(w, m), sug = w.ex.some(e => e.kind === 'suggest');
    return head('Apply plan') + `<div class="sheet-body">
      <div class="sub" style="text-align:left;margin:0 0 4px">Adds the plan as planned food${w.ex.some(e => e.kind !== 'suggest') ? ' and exercise' : ''} on ${esc(wzDay(ds[0]))}. To repeat it, pick weekdays:</div>
      <div class="dow">${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(d => `<button class="${(m.dows || []).includes(d) ? 'on' : ''}" data-wzdow="${d}">${d}</button>`).join('')}</div>
      ${(m.dows || []).length ? `<div class="seg" style="margin-top:10px">${[1, 2, 3, 4].map(n => `<button class="${(m.weeks || 1) === n ? 'on' : ''}" data-wzwk="${n}">${n} week${n > 1 ? 's' : ''}</button>`).join('')}</div>` : ''}
      <div class="toggle-row" style="margin-top:6px"><span>Replace planned food<small class="toggle-sub">${m.replace ? 'Planned food in those meals is swapped for the plan. Food you’ve already eaten is never touched.' : 'Meals that already have food are left alone.'}</small></span><button class="switch ${m.replace ? 'on' : ''}" data-m="wzrep" aria-label="Replace planned food"></button></div>
      ${sug ? '<div class="sub wz-warn">The suggested exercise is left out unless you tap Keep on it.</div>' : ''}
      <div class="wz-dates">${ds.map(d => `<span class="chip">${esc(wzDay(d))}</span>`).join('')}</div>
      <button class="btn big" data-m="wzapplygo" style="margin-top:10px">✓ Apply to ${ds.length} day${ds.length === 1 ? '' : 's'}</button></div>`;
  }
  function wzApply(m) {
    const w = wiz(), ds = wzApplyDates(w, m), skipped = []; let nf = 0, nx = 0, nd = 0;
    for (const d of ds) {
      const there0 = (I().logByDate.get(d) || []).slice();
      const fromHere = new Set(w.items.filter(i => i.srcDate === d && i.src).map(i => i.src));
      const add = []; let touched = false;
      for (const s of [...new Set(w.items.map(i => i.meal))]) {
        const plan = w.items.filter(i => i.meal === s && !(i.srcDate === d && i.src)); if (!plan.length) continue;
        const there = there0.filter(l => l.meal === s && !fromHere.has(l.id || entryKey(l)));
        if (there.length) {
          if (!m.replace || there.some(l => !isPlanned(l))) { skipped.push(`${s} ${parse(d).toLocaleDateString(undefined, { weekday: 'short' })}`); continue; }
          state.data.log = state.data.log.filter(x => !there.includes(x)); there.forEach(l => { if (l.id) enqueue('deleteLog', { id: l.id }); }); persist();
        }
        plan.forEach(i => (i.sub || [i]).forEach(x => add.push({ food: x.food || '', meal: s, name: x.name, qty: Number(x.qty), unit: x.unit, cal: Number(x.cal) || 0,
          pro: x.pro ?? null, fib: x.fib ?? null, carb: x.carb ?? null, fat: x.fat ?? null, est: !!x.est })));
      }
      if (add.length) { addEntries(add, d, true); if (d <= today()) add.forEach(e => markPlanned(e, true)); nf += add.length; touched = true; }
      const exThere = I().exByDate.get(d) || [];
      for (const e of w.ex) {
        if (e.kind === 'suggest' || (e.srcDate === d && e.src)) continue;
        if (exThere.some(x => String(x.name).trim().toLowerCase() === String(e.name).trim().toLowerCase())) { skipped.push(`${e.name} ${parse(d).toLocaleDateString(undefined, { weekday: 'short' })}`); continue; }
        const n = { id: uid('X'), date: d, name: e.name, min: Number(e.min) || null, cal: Number(e.cal) || 0, source: 'Plan', est: !!e.est, planned: true };
        state.data.exercise.push(n); idx = null;
        enqueue('addExercise', { entry: n, budget: budgetFor(d) });
        enqueue('update', { tab: 'Exercise', id: n.id, values: { Planned: 'Yes', Estimate: n.est ? 'Yes' : 'No' } }); nx++; touched = true;
      }
      if (touched) { ensureLocalDay(d); nd++; }
    }
    persist(); closeModal();
    const msg = nf || nx ? `Planned ${nf} food${nf === 1 ? '' : 's'}${nx ? ` and ${nx} exercise` : ''} on ${nd} day${nd === 1 ? '' : 's'}` : 'Nothing added';
    toast(skipped.length ? `${msg} · kept existing ${skipped.slice(0, 3).join(', ')}${skipped.length > 3 ? '…' : ''}` : msg, ds.length === 1 && nd ? 'Go there' : null, () => { state.view = 'day'; state.date = ds[0]; render(); });
  }
  function wzSaveSheet(m) {
    const w = wiz(), T = wzTotals(w.items), ex = w.ex.filter(e => e.kind !== 'suggest'), plans = state.data.dayPlans || [];
    const nm = String(m.name || '').trim().toLowerCase(), dup = nm && plans.find(p => p.name.toLowerCase() === nm);
    return head('Save plan') + `<div class="sheet-body">
      <div class="sub" style="text-align:left">${w.items.length} item${w.items.length === 1 ? '' : 's'} · ${fmt(T.cal)} cal · protein ${r0(T.pro)} g${ex.length ? ` · ${ex.map(e => esc(e.name)).join(', ')}` : ''}</div>
      <div class="field" style="margin-top:10px"><label>Plan name</label><input id="wzname" value="${esc(m.name || '')}" placeholder="e.g. High-protein weekday" autocomplete="off"></div>
      <div class="sub" id="wzdup" style="text-align:left">${dup ? `Replaces your saved plan “${esc(dup.name)}”.` : 'Find it later under 📂 Saved plans. Your dietitian can also mix it in when it plans your days.'}</div>
      <button class="btn big" data-m="wzsavego" style="margin-top:10px">💾 Save plan</button></div>`;
  }
  function wzSavePlan() {
    const w = wiz(), name = ($('#wzname').value || '').trim(); if (!name) return toast('Give the plan a name');
    const T = wzTotals(w.items);
    const items = w.items.flatMap(i => (i.sub || [i]).map(x => ({ slot: i.meal, food: x.food || '', name: x.name, qty: Number(x.qty), unit: x.unit, cal: Number(x.cal) || 0,
      pro: x.pro ?? null, fib: x.fib ?? null, carb: x.carb ?? null, fat: x.fat ?? null, est: !!x.est, ...(i.sub ? { group: i.name, groupId: i.mealId || '' } : {}) })));
    const ex = w.ex.filter(e => e.kind !== 'suggest').map(e => ({ name: e.name, min: Number(e.min) || null, cal: Number(e.cal) || 0 }));
    const vals = { Name: name, 'Items (JSON)': JSON.stringify(items), 'Exercise (JSON)': JSON.stringify(ex), Calories: r0(T.cal), 'Protein (g)': r0(T.pro), 'Carbs (g)': r0(T.carb), 'Fat (g)': r0(T.fat), 'Fiber (g)': r0(T.fib), Updated: today() };
    const plans = state.data.dayPlans = state.data.dayPlans || [];
    const old = plans.find(p => p.name.toLowerCase() === name.toLowerCase()), local = { name, items, ex, cal: r0(T.cal), pro: r0(T.pro) };
    if (old) { Object.assign(old, local); enqueue('update', { tab: 'Day Plans', id: old.id, values: vals }); }
    else { const id = 'DP' + uid('').toUpperCase(); plans.push({ id, ...local }); enqueue('append', { tab: 'Day Plans', headers: WZ_PLAN_HEADERS, rows: [{ PlanID: id, Person: PERSON, ...vals, Notes: 'Saved in app' }] }); }
    w.name = name; wzSave(); persist(); closeModal(); toast(`${old ? 'Updated' : 'Saved'} “${name}”`);
  }
  function wzPlansSheet(m) {
    const ps = state.data.dayPlans || [];
    return head('Saved plans') + `<div class="sheet-body">${ps.length ? ps.map((p, i) => `<div class="entry"><div class="nm"><div>${esc(p.name)}</div><small>${p.items.length} items · ${fmt(p.cal)} cal${p.pro != null ? ` · protein ${r0(p.pro)} g` : ''}${p.ex.length ? ` · ${p.ex.map(e => esc(e.name)).join(', ')}` : ''}</small></div>
      <button class="btn ghost" data-wzload="${i}">Load</button><button class="wz-x ${m.confirm === i ? 'confirm' : ''}" data-wzpdel="${i}" aria-label="Delete">${m.confirm === i ? 'Delete?' : '🗑'}</button></div>`).join('')
      : `<div class="empty">${state.data.dayPlans ? 'No saved plans yet. Build a day and tap 💾 Save plan.' : 'Loading…'}</div>`}
      <div class="sub" style="margin-top:10px">Loading a plan replaces what's in the wizard. Your dietitian can mix saved plans into the days it plans for you.</div></div>`;
  }
  function wzLoadPlan(p) {
    const w = wiz(), items = [];
    for (const x of p.items) {
      const e = { food: x.food || '', meal: x.slot, name: x.name, qty: x.qty, unit: x.unit, cal: x.cal, pro: x.pro ?? null, fib: x.fib ?? null, carb: x.carb ?? null, fat: x.fat ?? null, est: !!x.est };
      if (x.group) {
        let g = items.find(i => i.sub && i.name === x.group && i.meal === x.slot);
        if (!g) { g = { key: uid('w'), kind: 'manual', locked: true, meal: x.slot, name: x.group, mealId: x.groupId || '', sub: [] }; items.push(g); }
        g.sub.push(e);
      } else items.push({ ...e, key: uid('w'), kind: 'manual', locked: true });
    }
    items.forEach(i => { if (i.sub) wzGroup(i); });
    w.items = items; w.ex = p.ex.map(e => ({ key: uid('x'), kind: 'manual', name: e.name, min: e.min, cal: e.cal })); w.name = p.name;
    wzSave(); closeModal(); toast(`Loaded “${p.name}”`);
  }
  function wzTolSheet() {
    const w = wiz();
    return head('Close enough') + `<div class="sheet-body"><div class="sub" style="text-align:left">How far from a target still counts as hitting it.</div>
      <div class="qty-row"><div class="field" style="flex:1"><label>Calories ±</label><input id="wztc" type="number" inputmode="numeric" min="0" step="10" value="${esc(w.tol.cal)}"></div>
      <div class="field" style="flex:1"><label>Macros ± (g)</label><input id="wztg" type="number" inputmode="numeric" min="0" step="1" value="${esc(w.tol.g)}"></div></div>
      <button class="btn big" data-m="wztolsave">Save</button></div>`;
  }
  function wzModalAct(a, m) {
    const w = wiz();
    if (a === 'wzmore') { m.list = null; return renderModal(); }
    if (a === 'wzpin') { const it = w.items.find(i => i.key === m.key); if (it) { it.locked = !it.locked; wzSave(); } return closeModal(); }
    if (a === 'wzpullgo') return wzPull(m);
    if (a === 'wzrep') { m.replace = !m.replace; return renderModal(); }
    if (a === 'wzapplygo') return wzApply(m);
    if (a === 'wzsavego') return wzSavePlan();
    if (a === 'wztolsave') { w.tol = { cal: Math.max(0, Number($('#wztc').value) || 0), g: Math.max(0, Number($('#wztg').value) || 0) }; wzSave(); return closeModal(); }
  }
  function bindWizModal(m) {
    document.querySelectorAll('[data-wzswap]').forEach(b => b.onclick = () => wzReplace(m, m.list[Number(b.dataset.wzswap)]));
    document.querySelectorAll('[data-wzpor]').forEach(b => b.onclick = () => wzReplace(m, m._por[Number(b.dataset.wzpor)]));
    const pd = $('#wzpd'); if (pd) pd.onchange = () => { if (pd.value) { m.d = pd.value; renderModal(); } };
    document.querySelectorAll('[data-wzdow]').forEach(b => b.onclick = () => { const d = b.dataset.wzdow; m.dows = m.dows.includes(d) ? m.dows.filter(x => x !== d) : [...m.dows, d]; renderModal(); });
    document.querySelectorAll('[data-wzwk]').forEach(b => b.onclick = () => { m.weeks = Number(b.dataset.wzwk); renderModal(); });
    document.querySelectorAll('[data-wzload]').forEach(b => b.onclick = () => wzLoadPlan((state.data.dayPlans || [])[Number(b.dataset.wzload)]));
    document.querySelectorAll('[data-wzpdel]').forEach(b => b.onclick = () => {
      const i = Number(b.dataset.wzpdel); if (m.confirm !== i) { m.confirm = i; return renderModal(); }
      const p = state.data.dayPlans[i]; state.data.dayPlans.splice(i, 1); m.confirm = null; persist();
      enqueue('delete', { tab: 'Day Plans', id: p.id }); renderModal(); toast(`Deleted “${p.name}”`);
    });
    const nm = $('#wzname'); if (nm) nm.oninput = () => { m.name = nm.value; const el = $('#wzdup'), dup = (state.data.dayPlans || []).find(p => p.name.toLowerCase() === nm.value.trim().toLowerCase());
      if (el) el.textContent = dup ? `Replaces your saved plan “${dup.name}”.` : 'Find it later under 📂 Saved plans. Your dietitian can also mix it in when it plans your days.'; };
  }

  // ---------- start ----------
  // iPad home-screen app: iPadOS blurs a band under the status bar; css pushes the header below it
  const markIpad = () => document.documentElement.classList.toggle('ipad-app', (navigator.standalone === true || matchMedia('(display-mode: standalone)').matches) && Math.min(innerWidth, innerHeight) >= 700);
  markIpad(); addEventListener('resize', markIpad);
  appStart();
  render();
  refresh(false, 'open');
  if (state.data && apiVer < 2) loadServings();
  let openedOn = today();
  async function checkVersion() {
    try {
      const v = await (await fetch('../version.json?t=' + Date.now(), { cache: 'no-store' })).json();
      const seen = load('version', null);
      if (seen && v.version !== seen && !state.queue.length && !state.modal) {
        save('version', v.version);
        // reload with a fresh URL so the page itself can't come from cache
        const u = new URL(location.href); u.searchParams.set('r', Date.now()); location.replace(u.toString()); return true;
      }
      const changed = v.version !== seen;
      save('version', v.version);
      if (changed && state.view === 'prefs' && state.data) bgRender();
    } catch (e) {}
    return false;
  }
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden) { flush(); return; } // last chance to send before iOS suspends the page
    // back from the background: cancel requests iOS froze mid-flight and send again now (saves skip rows already written)
    if (inflight.size) { inflight.forEach(c => c.abort()); await Promise.resolve(flushP).catch(() => {}); }
    if (await checkVersion()) return;
    if (openedOn !== today()) { openedOn = today(); state.date = today(); }
    refresh(false, 'resume');
  });
  checkVersion();
  window.addEventListener('online', flush);
  window.addEventListener('pagehide', () => flush());
  // while the app is open, quietly check every minute for changes made on another device
  setInterval(() => { if (!document.hidden && !state.fetching && !state.syncing) refresh(false, 'auto'); }, 60000);
  window.FL_DEBUG = { state, refresh, flush, enqueue, I, suggestions, rewards, wiz, wzCands, wzWand, wzTotals, wzTargets, wzEval };
})();
