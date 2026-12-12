"""Bike distance shown next to calories on Today's exercise rows. Usage: python3 -I test_distance.py <repo>"""
import sys, re, json
src = open(__file__.replace('test_distance.py', 'test_inbox.py')).read().split('\ndef run(')[0]
exec(src)
ST = D(0).replace('-', '')
EX = [dict(date=D(0), name='Bicycling', min=46, cal=271, source='Apple Watch', id=f'AW-{ST}0735', mi=11.84),
      dict(date=D(0), name='Walking', min=12, cal=58, source='Apple Watch', id=f'AW-{ST}1547', mi=None),
      dict(date=D(0), name='Elliptical', min=30, cal=300, source='Manual', id='Xman1')]
_boot = boot
def boot(person):
    b = _boot(person); b['exercise'] = EX; return b
with sync_playwright() as pw:
    br = pw.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--no-sandbox'])
    for w, h, tag in [(390, 844, 'phone'), (820, 1180, 'ipad')]:
        ctx = br.new_context(viewport={'width': w, 'height': h}); page = ctx.new_page(); errs = []
        page.on('pageerror', lambda e: errs.append(str(e)))
        page.route(API + '*', handle); page.route(re.compile(r'.*cdn\.jsdelivr.*'), lambda r, q: r.abort())
        page.goto('http://127.0.0.1:8765/josh/?k=test'); page.wait_for_selector('nav.tabs'); page.wait_for_timeout(900)
        bike = page.locator('[data-ex]', has_text='Bicycling').locator('.nm small').inner_text()
        walk = page.locator('[data-ex]', has_text='Walking').locator('.nm small').inner_text()
        check(bike == '46 min 11.8 mi (Watch)', f'{tag}: miles on the min line ({bike!r})')
        check(not re.search(r'\d mi\b', walk), f'{tag}: no distance, no miles ({walk!r})')
        man = page.locator('[data-ex]', has_text='Elliptical').locator('.nm small').inner_text()
        check(man == '30 min (Manual)', f'{tag}: manual in parens ({man!r})')
        check(page.locator('[data-ex]', has_text='Bicycling').locator('.cal').inner_text().strip() == '271', f'{tag}: cal cell just calories')
        page.locator('[data-ex]', has_text='Bicycling').scroll_into_view_if_needed()
        page.screenshot(path=f'/tmp/dist_{tag}.png')
        check(not errs, f'{tag}: no page errors {errs}')
        ctx.close()
    br.close()
srv.shutdown()
print('FAILS:', fails) if fails else print('ALL PASS')
