"""Playwright test for the Progress chart's plan projection line, following the plan tab, API stubbed. Usage: python3 -I tests/test_planproj.py <repo>"""
import json, sys, datetime, re, os, threading, http.server, functools
from playwright.sync_api import sync_playwright

REPO = sys.argv[1]
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'shots'); os.makedirs(OUT, exist_ok=True)
API = 'https://script.google.com/macros/s/AKfycbx1Z0lkyHaiQ8n0kCC9TMqATaGZDWtippwscqGsdmSHhXTvDwDencxqDCjdFlsaqbp5Ug/exec'
T = datetime.date.today()
D = lambda n: (T + datetime.timedelta(days=n)).isoformat()
MON = T - datetime.timedelta(days=T.weekday()); NEXT_MON = (MON + datetime.timedelta(days=7)).isoformat(); THIS_MON = MON.isoformat()
EXTRA = {}; EXROWS = []

def profile(person):
    p = {'Person': person, 'Birthday': '1975-06-01', 'Sex': 'Male' if person == 'Josh' else 'Female', 'Height (in)': 70 if person == 'Josh' else 64,
         'Activity level': 'Sedentary', 'Weekly goal (lb/week)': -0.5, 'Manual adjustment (cal)': -300, 'High days': '', 'High day extra (cal)': 0,
         'Weekday adjustment (cal)': 0, 'Weekend adjustment (cal)': 0, 'Meal slots': 'Breakfast, Lunch, Dinner, Snacks', 'Track water': 'No', 'Show target first': 'No', 'Next plan': ''}
    p.update(EXTRA); return p

def boot(person):
    return dict(ok=True, profile=profile(person), foods=[], meals=[], log=[], exercise=EXROWS,
                days=[dict(date=D(0), budget=1, done=False, water=0), dict(date=NEXT_MON, budget=1, done=False, water=0)],
                body=[dict(date=D(-i), weight=210 - i * 0.05, fatPct=25, fatLb=52) for i in range(10, 0, -1)], plan=[], serverTime=datetime.datetime.now().isoformat())

CALLS = []
def handle(route, request):
    _b = json.loads(request.post_data or '{}') if request.method == 'POST' else {}
    if request.method == 'GET' or _b.get('action') == 'bootstrap':   # bootstrap is a POST since 2026-11-24
        person = _b.get('person') or re.search(r'person=(\w+)', request.url).group(1)
        return route.fulfill(status=200, content_type='application/json', body=json.dumps(boot(person)))
    body = json.loads(request.post_data or '{}')
    CALLS.extend(body.get('batch') or [body])
    res = {'ok': True, 'rows': []}
    if body.get('action') == 'read' and (body.get('params') or body).get('tab') == 'Body':
        res['rows'] = [{'Date': D(-i), 'Weight (lb)': 210 - (30 - i) * 0.1, 'Body fat (%)': 25, 'Fat mass (lb)': 55 - (30 - i) * 0.06} for i in range(30, -1, -1)]
    if body.get('batch'): res = {'ok': True, 'results': [{'ok': True} for _ in body['batch']]}
    route.fulfill(status=200, content_type='application/json', body=json.dumps(res))

class Q(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = http.server.ThreadingHTTPServer(('127.0.0.1', 8767), functools.partial(Q, directory=REPO))
threading.Thread(target=srv.serve_forever, daemon=True).start()

fails = []
def check(cond, msg):
    print(('PASS ' if cond else 'FAIL ') + msg)
    if not cond: fails.append(msg)

def settings_calls():
    out = []
    for c in CALLS:
        if c.get('action') == 'saveSettings': out.append(c['settings'])
        for q in (c.get('ops') or []):
            if q.get('action') == 'saveSettings': out.append(q['settings'])
    return out
def ls(page, k, d='null'): return page.evaluate(f"(() => {{ const k = Object.keys(localStorage).find(x => /^fl-\\w+-{k}$/.test(x)); return JSON.parse(k ? localStorage.getItem(k) : '{d}'); }})()")
def prof(page): return ls(page, 'data')['profile']
def queued(page, action): return [q for q in (ls(page, 'queue', '[]') or []) if q.get('action') == action]

def open_page(pw, w, h, person='josh'):
    br = pw.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
    ctx = br.new_context(viewport={'width': w, 'height': h}, device_scale_factor=2)
    page = ctx.new_page(); errs = []
    page.on('pageerror', lambda e: errs.append(str(e)))
    page.route(API + '*', handle); page.route(re.compile(r'.*cdn\.jsdelivr.*'), lambda r, q: r.abort())
    page.goto(f'http://127.0.0.1:8767/{person}/?k=test'); page.wait_for_selector('nav.tabs'); page.wait_for_timeout(600)
    return br, page, errs

def all_saved(page):
    # everything the app sent or still has queued
    s = settings_calls() + [(q.get('body') or q.get('params') or q).get('settings', {}) for q in queued(page, 'saveSettings')]
    return s


def run(pw, w, h, tag):
    EXTRA.clear(); CALLS.clear()
    EXTRA.update({'Fat mass goal (lb)': 40, 'Goal date': D(56), 'Weight goal (lb)': 190, 'Weight goal date': D(56), 'Next plan': json.dumps({'from': NEXT_MON, 'set': {'Weekly goal (lb/week)': -1}})})
    br, page, errs = open_page(pw, w, h)
    page.click('nav.tabs [data-view=settings]'); page.wait_for_timeout(300)
    CUR = sum(55 - (30 - i) * 0.06 for i in range(7)) / 7
    gap = (datetime.date.fromisoformat(NEXT_MON) - T).days
    # Next week onward (default): this week's -0.5 until Monday, then -1
    txt = page.locator('.plan-proj').inner_text()
    exp = CUR - 0.6 * (0.5 * gap + 1 * (56 - gap)) / 7
    check('Next-week plan (lose 0.5 lb/wk, then lose 1 lb/wk; 60% of it fat, as in the last 4 weeks)' in txt and f'{exp:.1f} lb' in txt, f'{tag}: next-tab callout {txt!r} expects {exp:.1f}')
    check(page.locator('svg.prog path.plan').count() == 1, f'{tag}: plan line drawn')
    check('Next-week plan' in page.locator('.plan-legend').last.inner_text(), f'{tag}: legend names the next-week plan')
    page.locator('svg.prog').scroll_into_view_if_needed(); page.screenshot(path=f'{OUT}/planproj_{tag}_next.png', full_page=True)
    # This week: -0.5 throughout
    page.click('[data-pscope=this]'); page.wait_for_timeout(200)
    txt = page.locator('.plan-proj').inner_text(); exp = CUR - 0.6 * 0.5 * 56 / 7
    check('This-week plan (lose 0.5 lb/wk; 60% of it fat' in txt and 'then' not in txt and f'{exp:.1f} lb' in txt, f'{tag}: this-tab callout {txt!r} expects {exp:.1f}')
    check('never reaches the goal' not in txt and 'goal around' in txt, f'{tag}: gives a goal date')
    page.screenshot(path=f'{OUT}/planproj_{tag}_this.png', full_page=True)
    # maintain on this week -> never reaches
    page.select_option('#goalsel', '0'); page.wait_for_timeout(300)
    check('never reaches the goal' in page.locator('.plan-proj').inner_text(), f'{tag}: maintain never reaches goal')
    # weight metric works too
    page.click('[data-pmetric=weight]'); page.wait_for_timeout(200)
    wt = page.locator('.plan-proj').inner_text()
    check('fat' not in wt and 'Next-week plan (maintain' in wt or 'This-week plan (maintain' in wt, f'{tag}: weight view has no fat split {wt!r}')
    check(not errs, f'{tag}: no page errors {errs[:2]}')
    br.close()

with sync_playwright() as pw:
    run(pw, 390, 844, 'phone'); run(pw, 820, 1180, 'ipad')
srv.shutdown()
print('FAILS:', fails) if fails else print('ALL PASS')
