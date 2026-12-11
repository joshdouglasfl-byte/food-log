"""Faster sync (API 2): one-call sync, change check, batched saves, last-month window + daily history, Sync Log timing.
Simulates the new sheet script (and the old one) via page.route. Usage: python3 -I tests/test_fastsync.py <repo>"""
import json, sys, datetime, re, os, threading, http.server, functools
from playwright.sync_api import sync_playwright

REPO = sys.argv[1]
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'shots'); os.makedirs(OUT, exist_ok=True)
API = 'https://script.google.com/macros/s/AKfycbx1Z0lkyHaiQ8n0kCC9TMqATaGZDWtippwscqGsdmSHhXTvDwDencxqDCjdFlsaqbp5Ug/exec'
T = datetime.date.today()
D = lambda n: (T + datetime.timedelta(days=n)).isoformat()
FROM = (T.replace(day=1) - datetime.timedelta(days=1)).replace(day=1).isoformat()   # first of last month

FOODS = [dict(id='F1', name='Oatmeal', brand='', unit='Serving', per=1, cal=150, pro=5, fib=4, carb=27, fat=3, barcode='', est=False),
         dict(id='F2', name='Banana', brand='', unit='Each', per=1, cal=105, pro=1, fib=3, carb=27, fat=0, barcode='', est=False)]
def row(fid, date, i, pl=''):
    f = next(x for x in FOODS if x['id'] == fid)
    return dict(date=date, time='', food=fid, meal='Breakfast', name=f['name'], qty=1, unit=f['unit'], cal=f['cal'], pro=f['pro'], fib=f['fib'], carb=f['carb'], fat=f['fat'], est=False, id=f'L{i}', pl=pl)
# a year of history: one row a day
ALL_LOG = [row('F1' if d % 2 else 'F2', D(-d), d) for d in range(1, 360)]
ALL_LOG.append(row('F1', D(0), 9000, 'No'))
ALL_LOG.append(row('F2', D(1), 9001, 'Yes'))   # planned tomorrow
DAYS = [dict(date=D(-n), budget=2000, eaten=1800, ex=0, done=True, water=0) for n in (500, 100, 5)]
EX = [dict(date=D(-d), name='Bike ride', min=45, cal=400, source='Apple Watch', id=f'AW{d}', pl='', es='') for d in range(3, 300, 7)]

S = dict(mode='new', stamp='S1', calls=[], synclog=[], batches=[], fail_job=None, food_n=100)
def profile():
    return {'Person': 'Josh', 'Birthday': '1975-06-01', 'Sex': 'Male', 'Height (in)': 70, 'Weekly goal (lb/week)': -0.5, 'Manual adjustment (cal)': -300,
            'Meal slots': 'Early Snacks, Breakfast, Lunch, Dinner, Snacks', 'Track water': 'No', 'Show target first': 'No'}
def rest():
    return dict(profile=profile(), foods=FOODS, meals=[], days=DAYS, body=[dict(date=D(-i), weight=210, fatPct=25, fatLb=52) for i in range(10, 0, -1)], plan=[], serverTime='x')
def strip(rows, keys=('pl', 'es')):
    return [{k: v for k, v in r.items() if k not in keys} for r in rows]
def fulfill(route, o): route.fulfill(status=200, content_type='application/json', body=json.dumps(o))

def handle(route, request):
    b = json.loads(request.post_data or '{}'); a = b.get('action'); S['calls'].append(b)
    old = S['mode'] == 'old'
    if a == 'bootstrap':
        since = D(-365); o = dict(ok=True, person='Josh', **rest())
        if old: o.update(log=strip([r for r in ALL_LOG if r['date'] >= since]), exercise=strip(EX))
        else: o.update(api=2, stamp=S['stamp'], log=[r for r in ALL_LOG if r['date'] >= since], exercise=EX)
        return fulfill(route, o)
    if old and a in ('sync', 'history', 'batch'): return fulfill(route, dict(ok=False, error='unknown action'))
    if a == 'sync':
        if not b.get('full') and b.get('stamp') == S['stamp']: return fulfill(route, dict(ok=True, api=2, same=True, stamp=S['stamp']))
        frm = b['from']
        o = dict(ok=True, api=2, person='Josh', stamp=S['stamp'], **rest(), from_=None)
        o.pop('from_'); o['from'] = frm
        o['t'] = dict(stamp=300, log=1200, foods=800, total=2400)
        o['days'] = [d for d in DAYS if d['date'] >= frm]
        o['log'] = [r for r in ALL_LOG if r['date'] >= frm]; o['exercise'] = [e for e in EX if e['date'] >= frm]
        o['extras'] = dict(exLib=[dict(ExerciseID='EX1', Activity='Bike ride', **{'Josh cal/min': 9})],
                           coach=[dict(Date=D(0), Time='3:00', Person='Josh', From='Dietitian', Message='Hello from sync', Status='New', EntryID='CN9')],
                           body=[dict(Date=D(-1), **{'Weight (lb)': 209, 'Body fat (%)': 25, 'Fat mass (lb)': 52})])
        return fulfill(route, o)
    if a == 'history':
        return fulfill(route, dict(ok=True, api=2, log=[r for r in ALL_LOG if b['from'] <= r['date'] < b['to']], exercise=[e for e in EX if b['from'] <= e['date'] < b['to']],
                                   days=[d for d in DAYS if b['from'] <= d['date'] < b['to']], servings=[dict(FoodID='F1', Unit='Serving', Grams=40, EntryID='S1')]))
    if a == 'batch':
        S['batches'].append(b['jobs']); res = []
        for j in b['jobs']:
            if S['fail_job'] and j['action'] == S['fail_job']: res.append(dict(ok=False, error='boom')); break
            if j['action'] == 'addFood': S['food_n'] += 1; res.append(dict(ok=True, id=f"F{S['food_n']}"))
            else: res.append(dict(ok=True))
        return fulfill(route, dict(ok=True, results=res, t=dict(auth=50, lock=20, jsetDay=300, work=320, total=400)))
    if a == 'append' and b.get('tab') == 'Sync Log':
        if old: return fulfill(route, dict(ok=False, error='tab not allowed'))
        S['synclog'].extend(b['rows']); return fulfill(route, dict(ok=True, added=len(b['rows'])))
    if a == 'read':
        return fulfill(route, dict(ok=True, rows=[]))
    if a == 'addFood': S['food_n'] += 1; return fulfill(route, dict(ok=True, id=f"F{S['food_n']}"))
    fulfill(route, dict(ok=True))

class Q(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = http.server.ThreadingHTTPServer(('127.0.0.1', 8766), functools.partial(Q, directory=REPO))
threading.Thread(target=srv.serve_forever, daemon=True).start()
fails = []
def check(cond, msg):
    print(('PASS ' if cond else 'FAIL ') + msg)
    if not cond: fails.append(msg)
acts = lambda: [c.get('action') for c in S['calls']]
LS = lambda page, k: page.evaluate(f"JSON.parse(localStorage.getItem('fl-Josh-{k}'))")

def run(pw, w, h, tag):
    S.update(mode='old', stamp='S1', calls=[], synclog=[], batches=[], fail_job=None)
    br = pw.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
    ctx = br.new_context(viewport={'width': w, 'height': h}, timezone_id='America/New_York')
    page = ctx.new_page(); errs = []
    page.on('pageerror', lambda e: errs.append(str(e)))
    page.route(API + '*', handle)
    # ---- old script: works as before, timings wait on the device
    page.goto('http://127.0.0.1:8766/josh/#k=test'); page.wait_for_selector('nav.tabs'); page.wait_for_timeout(1200)
    check('bootstrap' in acts() and 'sync' not in acts(), f'{tag}: old script -> bootstrap')
    check(sum(1 for c in S['calls'] if c.get('action') == 'read') == 6, f'{tag}: old script -> 6 follow-up reads')
    st = LS(page, 'syncTimes') or []
    check(len(st) >= 1 and st[-1]['why'] == 'open' and st[-1]['script'] == 'old' and st[-1]['down'] >= 0 and st[-1]['extras'] >= 0, f'{tag}: open sync timed and kept on device {st[-1:]!r}')
    check(not S['synclog'], f'{tag}: nothing uploaded before the redeploy')
    check(len(page.evaluate("FL_DEBUG.state.data.log")) > 300, f'{tag}: year of log loaded')

    # ---- redeploy: next sync learns API 2 and uploads the backlog
    S['mode'] = 'new'; S['calls'].clear()
    page.evaluate("FL_DEBUG.refresh(true)"); page.wait_for_timeout(1200)
    check(LS(page, 'apiVer') == 2, f'{tag}: learned api 2 from bootstrap')
    check(len(S['synclog']) >= 2 and {'Kind', 'Trigger', 'Total ms', 'Download ms', 'Device', 'Person'} <= set(S['synclog'][0]), f'{tag}: backlog uploaded to Sync Log ({len(S["synclog"])} rows)')
    check(not (LS(page, 'syncTimes') or []), f'{tag}: device buffer cleared after upload')
    check('history' not in acts(), f'{tag}: no history call after a full-year bootstrap')
    page.evaluate("localStorage.removeItem('fl-Josh-histDay')")

    # ---- full sync = one request with everything; history once a day
    S['calls'].clear()
    page.evaluate("FL_DEBUG.refresh(true)"); page.wait_for_timeout(1200)
    a = acts()
    check(a.count('sync') == 1 and 'bootstrap' not in a and 'read' not in a, f'{tag}: manual sync is one request {a}')
    sc = next(c for c in S['calls'] if c['action'] == 'sync')
    check(sc['full'] is True and sc['from'] == FROM, f'{tag}: full sync from {sc["from"]} (want {FROM})')
    check('history' in a, f'{tag}: history fetched once today')
    hc = next(c for c in S['calls'] if c['action'] == 'history')
    check(hc['to'] == FROM and hc['from'] == D(-365), f'{tag}: history range {hc["from"]}..{hc["to"]}')
    log = page.evaluate("FL_DEBUG.state.data.log")
    ids = [l['id'] for l in log]
    check(len(ids) == len(set(ids)) and len(ids) == len([r for r in ALL_LOG if r['date'] >= D(-365)]), f'{tag}: no duplicates, full year kept ({len(ids)})')
    check(all('pl' not in l for l in log), f'{tag}: pl flags folded in')
    tom = next(l for l in log if l['id'] == 'L9001'); td = next(l for l in log if l['id'] == 'L9000')
    check(tom.get('planned') is True and td.get('planned') is False, f'{tag}: planned flags from the sheet')
    d = page.evaluate("({c: FL_DEBUG.state.data.coach, x: FL_DEBUG.state.data.exLib, s: FL_DEBUG.state.data.servings, b: FL_DEBUG.state.data.bodyAll})")
    check(d['c'] and d['c'][0]['msg'] == 'Hello from sync' and d['x'][0]['rate'] == 9 and d['b'][0]['weight'] == 209, f'{tag}: extras applied from the one reply')
    check(d['s'] and d['s'][0]['grams'] == 40, f'{tag}: servings from the daily history call')
    dd = sorted(x['date'] for x in page.evaluate("FL_DEBUG.state.data.days"))
    check(dd == sorted(x['date'] for x in DAYS), f'{tag}: days merged (older year kept, history, recent) {dd}')
    S['calls'].clear()
    page.evaluate("FL_DEBUG.refresh(true)"); page.wait_for_timeout(800)
    check('history' not in acts(), f'{tag}: history not fetched again the same day')

    # ---- background check: nothing changed -> tiny reply, data untouched
    S['calls'].clear(); n0 = len(page.evaluate("FL_DEBUG.state.data.log"))
    page.evaluate("FL_DEBUG.refresh(false, 'auto')"); page.wait_for_timeout(600)
    sc = [c for c in S['calls'] if c['action'] == 'sync']
    check(len(sc) == 1 and sc[0]['full'] is False and sc[0]['stamp'] == 'S1', f'{tag}: auto check sends the stamp')
    check(len(page.evaluate("FL_DEBUG.state.data.log")) == n0, f'{tag}: unchanged data kept')
    last = (LS(page, 'syncTimes') or [{}])[-1]
    check(last.get('kind') == 'check' and last.get('why') == 'auto', f'{tag}: check timed as kind=check')
    # changed stamp -> full data in the same reply
    S['stamp'] = 'S2'; ALL_LOG.append(row('F1', D(0), 9100)); S['calls'].clear()
    page.evaluate("FL_DEBUG.refresh(false, 'auto')"); page.wait_for_timeout(800)
    check(any(l['id'] == 'L9100' for l in page.evaluate("FL_DEBUG.state.data.log")), f'{tag}: changed stamp brings the new row in one call')
    check(acts().count('sync') == 1, f'{tag}: still one request')
    # 10+ minutes since the last full pull -> full anyway
    page.evaluate("localStorage.setItem('fl-Josh-lastFull', JSON.stringify(Date.now() - 11*60000))"); S['calls'].clear()
    page.evaluate("FL_DEBUG.refresh(false, 'auto')"); page.wait_for_timeout(600)
    sc = [c for c in S['calls'] if c['action'] == 'sync']
    check(sc and sc[0]['full'] is True, f'{tag}: full pull after 10 minutes')

    # ---- batched saves; a new food ends a batch so later saves get its real id
    S['calls'].clear(); S['batches'].clear()
    page.evaluate("""(() => { const s = FL_DEBUG.state;
      s.queue.push({action: 'setDay', body: {date: '%s', done: true}, qid: 'q1'});
      s.queue.push({action: 'addFood', body: {food: {name: 'Kiwi', unit: 'Each', per: 1, cal: 42, tempId: 'TMPK'}}, qid: 'q2'});
      s.queue.push({action: 'addLog', body: {entries: [{date: '%s', meal: 'Snacks', name: 'Kiwi', food: 'TMPK', qty: 1, unit: 'Each', cal: 42, id: 'LK1'}]}, qid: 'q3'});
      s.queue.push({action: 'setDay', body: {date: '%s', water: 2}, qid: 'q4'});
      s.data.foods.push({id: 'TMPK', name: 'Kiwi', unit: 'Each', per: 1, cal: 42});
      return FL_DEBUG.flush(); })()""" % (D(0), D(0), D(0)))
    page.wait_for_timeout(800)
    bs = S['batches']
    check(len(bs) == 2 and [j['action'] for j in bs[0]] == ['setDay', 'addFood'], f'{tag}: first batch ends at the new food {[[j["action"] for j in b] for b in bs]}')
    check(len(bs) == 2 and bs[1][0]['body']['entries'][0]['food'].startswith('F') and bs[1][0]['body']['entries'][0]['food'] != 'TMPK', f'{tag}: next batch uses the real food id')
    check(not page.evaluate("FL_DEBUG.state.queue.length"), f'{tag}: queue empty')
    check(not [c for c in S['calls'] if c['action'] in ('setDay', 'addLog')], f'{tag}: no one-at-a-time requests')
    sv = (LS(page, 'syncTimes') or [])
    check(any(r['kind'] == 'save' and r['sent'] == 4 and r['reqs'] == 2 for r in sv) or any(r.get('Kind') == 'save' and r.get('Changes sent') == 4 for r in S['synclog']), f'{tag}: save timed (4 changes, 2 requests)')
    # a refusal inside a batch keeps that job (and the rest) for a retry
    S['fail_job'] = 'addLog'; S['batches'].clear()
    page.evaluate("""(() => { const s = FL_DEBUG.state;
      s.queue.push({action: 'setDay', body: {date: '%s', water: 3}, qid: 'q5'});
      s.queue.push({action: 'addLog', body: {entries: [{date: '%s', meal: 'Snacks', name: 'Oatmeal', food: 'F1', qty: 1, unit: 'Serving', cal: 150, id: 'LK2'}]}, qid: 'q6'});
      s.queue.push({action: 'setDay', body: {date: '%s', water: 4}, qid: 'q7'});
      return FL_DEBUG.flush(); })()""" % (D(0), D(0), D(0)))
    page.wait_for_timeout(500)
    q = page.evaluate("FL_DEBUG.state.queue")
    check([x['qid'] for x in q] == ['q6', 'q7'] and q[0].get('tries') == 1, f'{tag}: refused job kept with tries=1 {[(x["qid"], x.get("tries")) for x in q]}')
    S['fail_job'] = None
    page.evaluate("FL_DEBUG.flush()"); page.wait_for_timeout(500)
    check(not page.evaluate("FL_DEBUG.state.queue.length"), f'{tag}: retried and cleared')

    # ---- quick taps go out together (saves wait a moment before sending)
    S['calls'].clear(); S['batches'].clear()
    page.evaluate("""(() => { for (let i = 0; i < 3; i++) FL_DEBUG.enqueue('setDay', {date: '%s', water: i}); })()""" % D(0))
    page.wait_for_timeout(300)
    check(not S['batches'] and not [c for c in S['calls'] if c['action'] == 'setDay'], f'{tag}: saves wait a moment')
    page.wait_for_timeout(1000)
    check(not S['batches'], f'{tag}: still waiting at 1.3 s')
    page.wait_for_timeout(1700)
    check(len(S['batches']) == 1 and len(S['batches'][0]) == 3, f'{tag}: three quick taps sent as one batch {[len(b) for b in S["batches"]]}')
    sv = [r for r in (LS(page, 'syncTimes') or []) if r.get('kind') == 'save']
    check(sv and sv[-1].get('srv', {}).get('total') == 400 and sv[-1]['srv'].get('jsetDay') == 300, f'{tag}: save keeps the script timing {sv[-1:]!r}')
    # ---- server timing reaches the Sync Log
    S['synclog'].clear(); page.evaluate("FL_DEBUG.refresh(true)"); page.wait_for_timeout(1200)
    srow = next((r for r in S['synclog'] if r.get('Kind') == 'full' and r.get('Trigger') == 'manual'), {})
    check(srow.get('Server ms') == 2400 and 'log 1200' in srow.get('Server parts', ''), f'{tag}: server timing logged {srow.get("Server ms")!r} {srow.get("Server parts")!r}')
    # ---- script rolled back: falls back to bootstrap and one-at-a-time
    S['mode'] = 'old'; S['calls'].clear()
    page.evaluate("FL_DEBUG.refresh(true)"); page.wait_for_timeout(1200)
    check('sync' in acts() and 'bootstrap' in acts() and LS(page, 'apiVer') == 0, f'{tag}: unknown action -> bootstrap, api 0 {acts()[:4]}')
    page.click('nav.tabs [data-view=prefs]'); page.wait_for_timeout(200); page.screenshot(path=f'{OUT}/fastsync_{tag}.png')
    page.click('nav.tabs [data-view=day]'); page.wait_for_timeout(200)
    check(not errs, f'{tag}: no page errors {errs[:2]}')
    br.close()

with sync_playwright() as pw:
    run(pw, 390, 844, 'phone'); run(pw, 820, 1180, 'ipad')
srv.shutdown()
print('FAILS:', fails) if fails else print('ALL PASS')
