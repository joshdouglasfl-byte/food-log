"""Playwright test: a save iOS froze in the background is cancelled and resent on return; connection hiccups show as
"saving" (not red) for 2 minutes; a refusal from the sheet shows at once. Usage: python3 -I tests/test_resume.py <repo>"""
import os, sys, json
src = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'test_sync.py')).read()
exec(src.split('\ndef run(')[0])   # shared harness: data, API stub, static server, check()
MODE = {'addLog': 'ok'}; HUNG = []
def handle2(route, request):
    b = json.loads(request.post_data or '{}') if request.method == 'POST' else {}
    if b.get('action') == 'addLog':
        m = MODE['addLog']
        if m == 'hang': HUNG.append(route); return          # frozen: never answers
        if m == 'down': return route.abort('internetdisconnected')
        if m == 'refuse': return route.fulfill(status=200, content_type='application/json', body=json.dumps({'ok': False, 'error': 'bad row'}))
    return handle(route, request)

def run(pw, w, h, tag):
    br = pw.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
    ctx = br.new_context(viewport={'width': w, 'height': h}, timezone_id='America/New_York')
    page = ctx.new_page(); errs = []
    page.on('pageerror', lambda e: errs.append(str(e)))
    page.clock.install()
    page.route(API + '*', handle2)
    page.goto('http://127.0.0.1:8765/josh/?k=test'); page.wait_for_selector('nav.tabs')
    def adv(ms):
        for _ in range(ms // 5000): page.clock.run_for(5000); page.wait_for_timeout(150)
        page.clock.run_for(ms % 5000 or 1); page.wait_for_timeout(300)
    adv(2000)
    q = lambda: page.evaluate('FL_DEBUG.state.queue.length')
    banner = lambda: page.evaluate("(document.querySelector('#sync')||{}).textContent || ''")
    red = lambda: page.evaluate("!!document.querySelector('#sync.warn')")
    hide = lambda v: page.evaluate(f"Object.defineProperty(document, 'hidden', {{configurable: true, get: () => {str(v).lower()}}}); document.dispatchEvent(new Event('visibilitychange'))")
    push = lambda i: page.evaluate(f"""FL_DEBUG.state.queue.push({{action: 'addLog', body: {{entries: [{{id: '{i}', date: '2026-12-07', food: 'F3', meal: 'Lunch', name: 'Banana', qty: 1, unit: 'Each', cal: 105}}]}}, qid: 'q{i}'}})""")
    # 1. save sent as the app goes to the background freezes; on return it is cancelled and resent at once
    MODE['addLog'] = 'hang'; push('LR1'); hide(True); adv(1000)
    check(len(HUNG) >= 1 and q() == 1, f'{tag}: background save frozen ({len(HUNG)} hung, {q()} waiting)')
    MODE['addLog'] = 'ok'; CALLS.clear(); hide(False); adv(1500)
    check(q() == 0 and any(c.get('action') == 'addLog' for c in CALLS), f'{tag}: frozen save resent on return ({q()} waiting)')
    check(not red() and 'Not synced' not in banner(), f'{tag}: no red message after resume ({banner()!r})')
    # 2. connection down: quiet "saving" for 2 minutes, then red
    MODE['addLog'] = 'down'; push('LR2'); page.evaluate("window.dispatchEvent(new Event('online'))"); adv(1000)
    check(not red() and 'saving' in banner(), f'{tag}: hiccup shows as saving ({banner()!r})')
    adv(60000)
    check(not red(), f'{tag}: still quiet at 1 min ({banner()!r})')
    adv(70000)
    check(red() and 'Not synced' in banner(), f'{tag}: red after 2 min ({banner()!r})')
    MODE['addLog'] = 'ok'; adv(16000)
    check(q() == 0 and not red() and banner() == '', f'{tag}: clears once saved ({banner()!r})')
    # 3. refusal from the sheet shows straight away
    MODE['addLog'] = 'refuse'; push('LR3'); page.evaluate("window.dispatchEvent(new Event('online'))"); adv(1000)
    check(red() and 'bad row' in banner(), f'{tag}: refusal shown at once ({banner()!r})')
    check(not errs, f'{tag}: no page errors {errs[:2]}')
    for r in HUNG:
        try: r.abort()
        except Exception: pass
    HUNG.clear(); MODE['addLog'] = 'ok'
    br.close()

with sync_playwright() as pw:
    run(pw, 390, 844, 'phone'); run(pw, 820, 1180, 'ipad')
srv.shutdown()
print('FAILS:', fails) if fails else print('ALL PASS')
