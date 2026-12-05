"""Playwright test: saves retry on their own, flush when hidden, iPad picks up other-device changes every minute. Usage: python3 -I tests/test_autosync.py <repo>"""
import os, sys, json, re
src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'test_sync.py')).read()
exec(src.split('\ndef run(')[0])   # shared harness: data, API stub, static server, check()
FAIL_SAVES = [0]; BOOTS = [0]
def handle2(route, request):
    b = json.loads(request.post_data or '{}') if request.method == 'POST' else {}
    if b.get('action') == 'bootstrap': BOOTS[0] += 1
    if b.get('action') == 'addLog' and FAIL_SAVES[0] > 0: FAIL_SAVES[0] -= 1; return route.abort('internetdisconnected')
    return handle(route, request)

def run(pw, w, h, tag):
    br = pw.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
    ctx = br.new_context(viewport={'width': w, 'height': h}, timezone_id='America/New_York')
    page = ctx.new_page(); errs = []
    page.on('pageerror', lambda e: errs.append(str(e)))
    page.clock.install()
    page.route(API + '*', handle2)
    page.goto('http://127.0.0.1:8765/josh/?k=test'); page.wait_for_selector('nav.tabs')
    def adv(ms):  # fake clock forward in 5 s steps, letting real network replies land between steps
        for _ in range(ms // 5000): page.clock.run_for(5000); page.wait_for_timeout(150)
        page.clock.run_for(ms % 5000 or 1); page.wait_for_timeout(300)
    adv(2000)
    q = lambda: page.evaluate('FL_DEBUG.state.queue.length')
    # a save that fails (phone locked / no signal) is retried on its own within ~15 s
    CALLS.clear(); FAIL_SAVES[0] = 1
    page.evaluate("""(() => { const e = {id: 'LTEST1', date: new Date().toISOString().slice(0,10), food: 'F3', meal: 'Lunch', name: 'Banana', qty: 1, unit: 'Each', cal: 105};
      FL_DEBUG.state.queue.push({action: 'addLog', body: {entries: [e]}, qid: 'qx'}); })()""")
    page.evaluate("window.dispatchEvent(new Event('online'))"); adv(1000)
    check(q() == 1, f'{tag}: failed save still waiting ({q()})')
    adv(16000)
    check(q() == 0 and any(c.get('action') == 'addLog' for c in CALLS), f'{tag}: save retried on its own ({q()} waiting)')
    # going to the background sends anything waiting
    CALLS.clear()
    page.evaluate("""FL_DEBUG.state.queue.push({action: 'addLog', body: {entries: [{id: 'LTEST2', date: '2026-12-05', food: 'F3', meal: 'Lunch', name: 'Banana', qty: 1, unit: 'Each', cal: 105}]}, qid: 'qy'});
      Object.defineProperty(document, 'hidden', {configurable: true, get: () => true}); document.dispatchEvent(new Event('visibilitychange'))""")
    adv(1000)
    check(q() == 0 and any(c.get('action') == 'addLog' for c in CALLS), f'{tag}: save sent when app goes to background')
    # hidden: no minute checks
    b0 = BOOTS[0]; adv(130000)
    check(BOOTS[0] == b0, f'{tag}: no background checks while hidden ({BOOTS[0] - b0})')
    page.evaluate("Object.defineProperty(document, 'hidden', {configurable: true, get: () => false})")
    # open: quietly checks the sheet every minute
    b0 = BOOTS[0]; adv(125000)
    check(BOOTS[0] - b0 >= 2, f'{tag}: checks every minute while open ({BOOTS[0] - b0} in 2 min)')
    check(not errs, f'{tag}: no page errors {errs[:2]}')
    br.close()

with sync_playwright() as pw:
    run(pw, 390, 844, 'phone'); run(pw, 820, 1180, 'ipad')
srv.shutdown()
print('FAILS:', fails) if fails else print('ALL PASS')
