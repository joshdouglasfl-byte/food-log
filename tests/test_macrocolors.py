"""Playwright test for the Today macro chip colors (eaten + planned vs goal), API stubbed. Usage: python3 -I test_macrocolors.py <repo>"""
import json, random, sys, datetime, re, os, threading, http.server, functools
from playwright.sync_api import sync_playwright

REPO = sys.argv[1]
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'shots'); os.makedirs(OUT, exist_ok=True)
API = 'https://script.google.com/macros/s/AKfycbx1Z0lkyHaiQ8n0kCC9TMqATaGZDWtippwscqGsdmSHhXTvDwDencxqDCjdFlsaqbp5Ug/exec'
T = datetime.date.today()
D = lambda n: (T + datetime.timedelta(days=n)).isoformat()

FOODS = [
  # id, name, brand, unit, per, cal, pro, fib, carb, fat
  ('F1', 'Oatmeal', '', 'Serving', 1, 150, 5, 4, 27, 3),
  ('F2', 'Greek Yogurt', '', 'Each', 1, 120, 17, 0, 7, 0),
  ('F3', 'Banana', '', 'Each', 1, 105, 1.3, 3.1, 27, 0.4),
  ('F4', 'Eggs', '', 'Each', 1, 72, 6.3, 0, 0.4, 4.8),
  ('F5', 'Chicken Breast', '', 'Gram', 1, 1.65, 0.31, 0, 0, 0.036),
  ('F6', 'Rice', '', 'Cup', 1, 205, 4.3, 0.6, 45, 0.4),
  ('F7', 'Turkey Sandwich', '', 'Each', 1, 350, 25, 3, 35, 12),
  ('F8', 'Side Salad', '', 'Serving', 1, 150, 3, 4, 10, 10),
  ('F9', 'Hamburger, McDouble', "McDonald's", 'Each', 1, 380, 23, 2, 34, 18),
  ('F10', 'World Famous Fries, Medium', "McDonald's", 'Serving', 1, 320, 5, 4, 43, 15),
  ('F11', 'Protein Shake', '', 'Serving', 1, 160, 30, 1, 5, 2),
  ('F12', 'Almonds', '', 'Gram', 1, 5.8, 0.21, 0.125, 0.22, 0.5),
  ('F13', 'Salmon', '', 'Gram', 1, 2.08, 0.2, 0, 0, 0.13),
  ('F14', 'Broccoli', '', 'Gram', 1, 0.34, 0.028, 0.026, 0.066, 0.004),
  ('F15', 'Coffee with milk', '', 'Serving', 1, 40, 2, 0, 4, 2),
  ('F16', 'Cookie', '', 'Each', 1, 160, 2, None, 22, 8),
  ('F17', 'Pizza slice', '', 'Each', 1, 285, 12, 2.5, 36, 10),
  ('F18', 'Black beans', '', 'Cup', 1, 227, 15, 15, 41, 1),
  ('F19', 'Apple', '', 'Each', 1, 95, 0.5, 4.4, 25, 0.3),
]
FB = {f[0]: f for f in FOODS}
def entry(fid, qty, unit, meal, date, planned=None, i=0):
    f = FB[fid]; k = qty / f[4]
    if unit == 'Serving' and f[3] == 'Gram': k = qty * 28 / f[4]
    n = lambda v: None if v is None else round(v * k, 1)
    e = dict(date=date, time='', food=fid, meal=meal, name=f[1], qty=qty, unit=unit, cal=n(f[5]), pro=n(f[6]), fib=n(f[7]), carb=n(f[8]), fat=n(f[9]), est=False, id=f'L{date.replace("-", "")}{i:03d}')
    return e

rnd = random.Random(7)
LOG = []
for d in range(1, 171):
    day = D(-d); i = 0
    def add(fid, qty, unit, meal):
        global i; LOG.append(entry(fid, qty, unit, meal, day, i=len(LOG)))
    if rnd.random() < 0.3: add('F15', 1, 'Serving', 'Early Snacks')
    b = rnd.choice([[('F1', 1, 'Serving'), ('F3', 1, 'Each')], [('F2', 1, 'Each'), ('F3', 1, 'Each')], [('F4', 2, 'Each')], [('F4', 3, 'Each'), ('F2', 1, 'Each')], [('F1', 1.5, 'Serving')]])
    for x in b: add(*x, 'Breakfast')
    l = rnd.choice([[('F9', 1, 'Each'), ('F10', 1, 'Serving')], [('F7', 1, 'Each'), ('F19', 1, 'Each')], [('F8', 1, 'Serving'), ('F5', 150, 'Gram')], [('F7', 1, 'Each')], [('F18', 1, 'Cup'), ('F6', 1, 'Cup')]])
    for x in l: add(*x, 'Lunch')
    dn = rnd.choice([[('F5', 180, 'Gram'), ('F6', 1, 'Cup'), ('F14', 100, 'Gram')], [('F13', 170, 'Gram'), ('F14', 150, 'Gram')], [('F17', 2, 'Each'), ('F8', 1, 'Serving')], [('F5', 200, 'Gram'), ('F18', 0.5, 'Cup')], [('F13', 150, 'Gram'), ('F6', 0.75, 'Cup'), ('F8', 1, 'Serving')]])
    for x in dn: add(*x, 'Dinner')
    for x in rnd.sample([('F11', 1, 'Serving'), ('F12', 1, 'Serving'), ('F16', 1, 'Each'), ('F2', 1, 'Each'), ('F19', 1, 'Each')], rnd.choice([0, 1, 2])): add(*x, 'Snacks')
LOG.append(entry('F1', 1, 'Serving', 'Breakfast', D(0), i=9001))
LOG.append(entry('F17', 2, 'Each', 'Dinner', D(1), i=9002))   # planned for tomorrow
LOG.append(entry('F8', 1, 'Serving', 'Dinner', D(1), i=9003))
EX = []
for d in range(1, 171):
    if d % 3 == 0: EX.append(dict(date=D(-d), name='Bike ride', min=45, cal=410, source='Apple Watch', id=f'AW{d}'))
    if d % 4 == 1: EX.append(dict(date=D(-d), name='Weightlifting', min=60, cal=250, source='Workout Buddy', id=f'WB{d}'))
MEALS = [dict(id='MUJ6YP9LW', name='McDouble Meal', items=json.dumps([
  dict(food='F9', name='Hamburger, McDouble', qty=1, unit='Each', cal=380, pro=23, fib=2, carb=34, fat=18, est=False),
  dict(food='F10', name='World Famous Fries, Medium', qty=1, unit='Serving', cal=320, pro=5, fib=4, carb=43, fat=15, est=False)]), cal=700)]

def profile(person):
    return {'Person': person, 'Birthday': '1975-06-01', 'Sex': 'Male' if person == 'Josh' else 'Female', 'Height (in)': 70 if person == 'Josh' else 64,
            'Activity level': 'Sedentary', 'Weekly goal (lb/week)': -0.5, 'Manual adjustment (cal)': -300, 'Meal slots': 'Early Snacks, Breakfast, Lunch, Dinner, Snacks',
            'Track water': 'No', 'Protein goal (g)': 130, 'Carbs goal (g)': 200, 'Fat goal (g)': 70, 'Fiber goal (g)': 25, 'Show target first': 'No'}

def boot(person):
    return dict(ok=True, profile=profile(person), foods=[dict(id=f[0], name=f[1], brand=f[2], unit=f[3], per=f[4], cal=f[5], pro=f[6], fib=f[7], carb=f[8], fat=f[9], barcode='', est=False) for f in FOODS],
                meals=MEALS, log=LOG if person == 'Josh' else LOG[:400], exercise=EX, days=[], body=[dict(date=D(-i), weight=210 - i * 0.05, fatPct=25, fatLb=52) for i in range(30, 0, -1)],
                plan=[], serverTime=datetime.datetime.now().isoformat())

CALLS = []; PLANS = []; SLOW_COACH = [False]
NOTES = [dict(Date=D(-1), Time='3:00', Person='Josh', From='Dietitian', Message='Old note, already read.', Status='Read', EntryID='CN1'),
         dict(Date=D(0), Time='3:00', Person='Josh', From='Dietitian', Message='Macros for the last 7 days: protein short. Go get it!', Status='New', EntryID='CN2')]
def handle(route, request):
    _b = json.loads(request.post_data or '{}') if request.method == 'POST' else {}
    if request.method == 'GET' or _b.get('action') == 'bootstrap':   # bootstrap is a POST since 2026-11-24
        person = _b.get('person') or re.search(r'person=(\w+)', request.url).group(1)
        return route.fulfill(status=200, content_type='application/json', body=json.dumps(boot(person)))
    body = json.loads(request.post_data or '{}'); CALLS.append(body)
    a = body.get('action'); res = {'ok': True}
    if SLOW_COACH[0] and a == 'read' and body.get('tab') == 'Coach Notes': return route.abort()
    if a == 'append' and body.get('tab') == 'Day Plans': PLANS.extend(body['rows'])
    if a == 'delete' and body.get('tab') == 'Day Plans': PLANS[:] = [r for r in PLANS if r['PlanID'] != body['id']]
    if a == 'read':
        tab = body.get('tab')
        if tab == 'Servings': res['rows'] = [dict(FoodID='F12', Unit='Serving', Grams=28, EntryID='S1')]
        elif tab == 'Exercises': res['rows'] = [dict(ExerciseID='EX1', Activity='Bike ride', **{'Josh cal/min': 9, 'Michelle cal/min': 7}), dict(ExerciseID='EX2', Activity='Weightlifting', **{'Josh cal/min': 4.2})]
        elif tab == 'Coach Notes': res['rows'] = [r for r in NOTES if r['Person'] == body.get('person')] 
        elif tab == 'Day Plans': res['rows'] = [r for r in PLANS if r['Person'] == body.get('person')]
        else: res['rows'] = []
    route.fulfill(status=200, content_type='application/json', body=json.dumps(res))

class Q(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
srv = http.server.ThreadingHTTPServer(('127.0.0.1', 8767), functools.partial(Q, directory=REPO))
threading.Thread(target=srv.serve_forever, daemon=True).start()

fails = []
def check(cond, msg):
    print(('PASS ' if cond else 'FAIL ') + msg)
    if not cond: fails.append(msg)



# Today: oatmeal eaten (already in LOG); plan lunch + dinner so protein lands short, carbs/fat fine
for k, x in enumerate([('F7', 1, 'Each', 'Lunch'), ('F17', 2, 'Each', 'Dinner'), ('F11', 1, 'Serving', 'Snacks')]):
    e = entry(x[0], x[1], x[2], x[3], D(0), i=9300 + k); e['planned'] = True; LOG.append(e)
GOAL = dict(pro=130, carb=200, fat=70, fib=25)
def expect(date, settled=True):
    rows = [l for l in LOG if l['date'] == date]
    out = {}
    for k, g in GOAL.items():
        t = sum(l[k] or 0 for l in rows)
        if k in ('pro', 'fib'):
            if not settled: out[k] = 'green' if t >= g else 'gray'
            else: out[k] = 'green' if t >= g else 'amber' if t >= g * .85 else 'red'
        else:
            if not settled and t <= g: out[k] = 'gray'
            else: out[k] = 'green' if t <= g else 'amber' if t <= g * 1.1 else 'red'
    return out

def chips(page):
    return {k: page.locator(f'.mac[data-macro={k}]').get_attribute('class') for k in GOAL}

def run(pw, w, h, tag):
    br = pw.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
    for person, hour in (('josh', 10), ('michelle', 10), ('michelle', 21)):
        ctx = br.new_context(viewport={'width': w, 'height': h}, device_scale_factor=2, timezone_id='America/New_York')
        page = ctx.new_page(); errs = []
        page.clock.set_fixed_time(datetime.datetime(T.year, T.month, T.day, hour, 5))
        page.on('pageerror', lambda e: errs.append(str(e)))
        page.route(API + '*', handle); page.route(re.compile(r'.*cdn\.jsdelivr.*'), lambda r, q: r.abort())
        page.goto(f'http://127.0.0.1:8767/{person}/?k=test'); page.wait_for_selector('nav.tabs'); page.wait_for_timeout(900)
        c = chips(page)
        if person == 'josh':
            exp = expect(D(0))
        else:
            exp = expect(D(0), settled=hour >= 20) if any(l['date'] == D(0) for l in LOG[:400]) else {k: ('red' if hour >= 20 and k in ('pro', 'fib') else 'green' if hour >= 20 else 'gray') for k in GOAL}
        for k in GOAL:
            check(f'mac-{exp[k]}' in (c[k] or ''), f'{tag} {person} {hour}h: {k} is {exp[k]} ({c[k]})')
        if person == 'josh':
            check(page.locator('.mac[data-macro=pro] .mac-plan').count() == 1, f'{tag}: protein shows w/ plan line')
            check(page.locator('.mac[data-macro=pro] .mac-pl').count() == 1 and page.locator('.mac[data-macro=pro] .mac-goal').count() == 1, f'{tag}: bar has planned part + goal line')
            page.locator('.mac[data-macro=pro]').click(); page.wait_for_timeout(200)
            check('on' in page.locator('.mac[data-macro=pro]').get_attribute('class'), f'{tag}: tapping a chip still selects it')
            page.locator('.mac[data-macro=pro]').click(); page.wait_for_timeout(200)
        page.locator('.macros:has(.mac)').first.screenshot(path=f'{OUT}/maccol_{tag}_{person}_{hour}.png')
        check(not errs, f'{tag} {person}: no page errors {errs[:2]}')
        ctx.close()
    br.close()

print('expected josh today:', expect(D(0)))
with sync_playwright() as pw:
    run(pw, 390, 844, 'phone'); run(pw, 820, 1180, 'ipad')
srv.shutdown()
print('FAILS:', fails) if fails else print('ALL PASS')
