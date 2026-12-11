# Food Log

Lightweight calorie log for Josh (and later Michelle), replacing Lose It!. Follow the `josh-app-dev` skill for shared conventions.

- App: static files on GitHub Pages. `josh/` and `michelle/` are per-person entry pages; shared code in `app.js`, `app.css`, `config.js`.
- Data: Google Sheet "Food_Log" (id `1FQtRjM5_zUAw83Yoq-bi9l8X_Pwzqi9OX6lyKZrub0w`), tabs Profiles, Foods, Meals, Log, Exercise, Days, Body, Plan, Feedback, Coach Notes, Exercises, Servings, Day Plans.
- API: `apps-script/Code.gs`, **bound to the Food_Log sheet** (open the sheet > Extensions > Apps Script; Josh confirmed 2026-11-24, there is no standalone project), deployed by Josh as a web app. Prefer the generic actions (`read`, `append`, `update`, `delete`) for new features so the script doesn't need redeploying.
- Every push: bump `version.json` so open apps reload to the new version.
- Test before pushing: `python3 -I ../fltest/test_app.py` style Playwright run with the API stubbed via page.route.

## Status (2026-11-20 night)
Done: phases 1-2, plan view (Mifflin-St Jeor x1.2 + manual adjustment + weekly goal + weekend extra), week projection, Lose It! plan copied through Nov 30, Michelle's profile + Withings weigh-ins (Withings user MD, id 762641; Josh is 243567), barcode scanning (ZXing from jsdelivr + Open Food Facts), feedback tab.

## Done 2026-11-20 late
- loseit-dietitian skill reworked: Food_Log sheet primary, "Mirror to Lose It!: ON", Withings -> Body for both, Workout Buddy calories -> Exercise (EntryID WB-<Row ID>), Nightly plan refresh steps moved into the skill.
- Scheduled tasks: "Dietitian plan refresh" (was Lose It! plan refresh) and "Workout Buddy calories (sheet + Lose It!)" now just point at the skill. workout-trainer and the morning brief already delegate to the dietitian skill, so no change.

## Cutover done (2026-11-21)
- Josh switched fully to Food Log. loseit-dietitian rewritten with no Lose It! steps (slug kept so tasks still find it; Withings stays in Chrome). site-login-check checks Withings only; morning brief reads the Body tab. Scheduled tasks: "Workout Buddy calories (Food Log)" (renamed, sheet only), "Dietitian plan refresh" and "Workout Buddy trainer (nightly)" prompts no longer mention Lose It!. Planned exercise Source is now "Plan" (older rows "Lose It! plan", treated the same).

## Done 2026-11-20 late (2)
- Saved meals (Meals tab, items JSON; added as separate tickable Log rows), Copy a day (planned if future, exercise Source 'Copied'), Foods N:O formulas pasted as values. Code.gs addFood_ now writes 0/blank for Times used/Last used (redeploy 2026-11-20).

## Open
- Barcode scan confirmed working on Josh's phone 2026-11-20.
- Michelle's dietitian: `michelle-dietitian` skill, hosted in Josh's Claude (run in his "Dietitian plan refresh" task), on top of the shared `food-log-sheet` skill. Josh's dietitian logs her Workout Buddy calories and Withings weigh-ins. Her goals arrived 2026-11-22 (CNGOAL note); Health Auto Export set up on her phone 2026-11-22 and her WB `Watch Calories` = `Shortcut` (Settings row added). Her 2026-11-21 manual run/weights entries were cleared as duplicates of the watch rows.
- Michelle's Cal AI history import: dropped (2026-11-21, little data there).

## Done 2026-11-21
- Change log: `changelog.json` + "What's new" line in the About card (Settings tab), fetched only when opened; dot until read (`newsSeen`/`latestNews` in localStorage). Every push adds an entry in the same commit as the version.json bump.
- Fix: About redraws after the first version check, so a fresh install no longer shows "App version ?".
- Note: `checkVersion()` and the `visibilitychange` reload were always working; an earlier "bug" came from a web fetch truncating app.js.
- Tested in headless Chrome (Playwright, /usr/bin/google-chrome) at 390x844 and 820x1180.

## Exercise work (built 2026-11-21, no redeploy)
- `Exercises` tab (shared): ExerciseID, Activity, Josh cal/min, Michelle cal/min, Notes; seeded from each person's last 20 entries (dropped Calorie Burn Bonus, HealthKit Workout; Eliptical merged into Elliptical). App adds a new activity with his rate when both numbers are entered.
- Rate used for estimates: person's last 10 done, non-estimated entries for that activity, else library rate. The field he types is never overwritten; the filled one is marked EST and saved with Estimate = Yes.
- Exercise tab now has Planned (H) and Estimate (added by gUpdate_). Read via generic `read` (last 30 days), written via generic `update` after `addExercise`. Blank Planned = planned if date > today or Source 'Lose It! plan'.
- Planned burn counts toward Left like planned food (Days formula unchanged).
- Settings tab (view 'prefs', ⚙️) replaced the Sync nav button: Sync card, Meal sections, Extras, About. Plan (view 'settings') keeps plan, progress, level, badges.
- Removed the + nav button 2026-11-21; quick-add idea dropped (Josh, 2026-11-21). The 'add' act handler is still in app.js.
- Progress card: Weight / Fat mass toggle (localStorage progMetric). Goals in Profiles: 'Fat mass goal (lb)' + 'Goal date', 'Weight goal (lb)' + 'Weight goal date' (columns P:Q added 2026-11-21).

## Apple Watch workouts (2026-11-21; needs one redeploy)
- iPhone Shortcuts can't read Health workouts (no Workouts type in Find Health Samples on Josh's iOS), so the shortcut plan was dropped. Health Auto Export (paid iPhone app, REST API automation, Workouts, JSON) posts to the script URL with `?source=hae&person=<Josh|Michelle>&key=<API_KEY>` (Apps Script can't read headers). doPost routes that to `haeWorkouts_`, which maps the watch name via `HAE_ACTIVITY` (unlisted names kept as-is), takes activeEnergyBurned (or activeEnergy; kJ converted) and calls `addExercise_` with Source `Apple Watch`, EntryID `AW-<start yyyyMMddHHmm>`; repeats are skipped, so a look-back window is safe. IDs: Josh `AW-<stamp>`, others `AW-<stamp>-<initial>` (2026-11-22, after Michelle's 8:20 ride collided with Josh's; needs redeploy). `haeLegacyRow_` also skips her older unsuffixed rows (same person) so they aren't re-added. Her existing rows were renamed to `-M` ids on 2026-11-22 (her unsuffixed 9:36 ride had blocked Josh's), so the legacy check is now just a safety net.
- App-side dedupe (2026-11-22): `watchReplaced()` in `I()` drops planned rows from `exByDate` that an unhandled Apple Watch row (Planned blank) replaces, same rule as the loseit-dietitian skill (one for one, same activity with golf variants as one, closest minutes, near-tie within 10 min: day's first watch workout takes the longer plan); hidden rows go in `exHidden` and a ⌚️ note under Exercise lists them. The dietitian sets handled watch rows to Planned No. Test: `tests/test_watchmatch.py`.
- Settings > Apple Watch card: last Apple Watch row received + "Copy Health Auto Export URL" (each person's own link).
- Workout Buddy setting `Watch Calories` = `Shortcut` (per person) stops its keypad once that person's watch workouts arrive; loseit-dietitian drops planned rows Apple Watch rows replace, and flags sessions that never arrived.

## Feedback batch 2026-11-21 afternoon (no redeploy)
- Swipe left on a log entry reveals Delete (bindSwipe/swipeDelete; Undo re-adds via addLog). Food list: restaurant tag + "last <day>" (from the 365-day log). defaultAmount(): restaurant food with a Servings 'Serving' row opens at 1 serving. Day view shows "Saved as <meal>" when a slot's foods match a saved meal. foodSheet's first calorie figure now converts units (toFoodUnits).
- Foods brands filled 2026-11-21: 62 from names, 9 from always-co-logged restaurant; F00591 "French Fries, Medium" (128 g) left without a brand (used at both Whataburger and McDonald's); new F01616 McDonald's World Famous Fries, Medium (320 cal, US posted).
- 2026-11-21: Food_Log and Workout Buddy sheets switched from America/Los_Angeles to America/New_York (Code.gs reads TZ from the sheet; date-only values are TZ-free serials, so stored dates didn't move). HAE still uses each workout's own local time.

## Coach notes (2026-11-21)
- Coach Notes tab (Date, Time, Person, From, Message, Status New/Read, EntryID): dietitian messages, read via generic `read` after load (`loadCoach`), shown as a "From your dietitian" card at the top of today (unread only, last 3) with Got it (queued generic `update` Status = Read) and Reply (Tell my dietitian). Inbox: ✉️ `mailBtn()` top-right of every header (`.mail-row`, after the first top row) with an unread badge opens `coachSheet` (all notes, newest first, unread bold with Got it). The old "📬 Coach notes" link under the tell buttons was removed 2026-11-22.
- Fix 2026-11-22 (Josh: "saw a dietitian note but it disappeared"): `refresh()` replaced state.data without carrying `coach`, so returning to the app hid the card until loadCoach finished (or for good if that read failed). Now carried over like exLib/dayPlans. Test: `tests/test_inbox.py`.
- Michelle's dietitian (michelle-dietitian skill) and trainer run in Josh's Claude for now; nightly tasks reply through Coach Notes. Her goals come from her reply to Josh's starter email ("Your dietitian and trainer"); the CNGOAL note marks that step done.
- Michelle's setup link button removed 2026-11-21 (her devices are set up); a new device uses `michelle/?k=<key>`.
- Restaurant foods: 102 of 109 are already per Serving/Each/Piece, so no extra Servings rows needed.

## Barcode scanner v2 (2026-11-21)
- zxing-wasm 3.1.7 IIFE reader from jsdelivr (`ZXingWASM.readBarcodes`, formats EAN13/EAN8/UPCA/UPCE, tryHarder); its wasm loads from fastly.jsdelivr.net. Replaced @zxing/browser, which missed many codes on iPhone (640x480 stream).
- Live: getUserMedia 1920x1080 ideal, continuous focus and up to 2x zoom where supported; reads every ~120 ms, alternating the guide-box area (80% x 50%) and the full frame, downscaled to 1280 wide. "Take a photo instead" (`input capture=environment`) decodes a full-res still. Hint after 9 s.
- Saved-food barcode match ignores leading zeros (UPC-A vs EAN-13).
- Tested with Chrome's fake camera fed a blurred, rotated UPC-A (y4m) and a photo file, API and CDN stubbed.

## Target first (2026-11-21)
- Profiles column R `Show target first` (Yes/No; blank = on for Michelle only), toggled in Settings > Extras via `saveSettings`. On: the today card shows Target / Food / +Exercise / Left vs target, plus "N left of your target · M left with exercise". Set: Josh No, Michelle Yes.

## Quick entries become foods (2026-11-21)
- Quick entry has two buttons: "I'm sure of the calories" (Estimate No: the dietitian never changes calories) and "my dietitian can adjust" (Estimate Yes). Either way it adds a Foods row (Unit Serving, Per 1, cal as typed or 0, Source `Quick entry`) via `addFood` (temp id swapped on sync) and logs it with that FoodID, so it shows in search/suggestions. Same name + calories + sure/adjust choice reuses the existing food. The dietitians fill macros (and calories only when 0) nightly; they never change a number the person typed.

## USDA type-ahead (2026-11-21; deployed and FDC_KEY set by Josh, confirmed working)
- Code.gs `foodSearch` {q}: POST to FoodData Central /foods/search (Foundation, SR Legacy, Survey, Branded; pageSize 25) with Script Property `FDC_KEY` (DEMO_KEY fallback, 30/h), returns up to 15 {fdcId, name, brand, type, per100 {cal, pro, fib, carb, fat}, servingG, servingText}, deduped, kcal only, cached 6 h per query; skips the script lock. Key never goes in the repo (USDA deactivates keys found online).
- App: in My foods, after 3+ letters a "From USDA" section lists results not already in Foods (name|brand match, ALL-CAPS names title-cased). Tap = addFood (Unit Gram, per-gram values, Source `USDA <fdcId>`) + Servings 'Serving' row when the serving is in g/ml, then the food sheet. Before the redeploy the call fails quietly and the section hides.

## Add sheet steadiness (2026-11-21)
- While searching, renderModal swaps only `#addres` (results) when the same add modal/tab/slot is open (the meal chooser row was removed 2026-11-21: the slot comes from the tapped "+ Add food" and the title says "Add to <slot>"), so the `#q` input node, focus and iOS keyboard stay put; the add sheet is `.sheet.tall` (fixed 92% height) so it doesn't resize as results change; the overlay follows `visualViewport` (top/height) so the sheet sits above the keyboard; `html.modal-open` stops the page behind from scrolling.
- Search input: type=search, enterkeyhint=search, autocorrect/autocapitalize/spellcheck off. iOS's form bar (up/down/✓ above the keyboard) can't be hidden from a web page.

## Macro banner (2026-11-21)
- Today banner: Protein / Carbs / Fat / Fiber chips (`MACROS`, `state.macro`, not persisted). Tapping one shows that macro per entry (`macroCell`, blank = orange "— g") and per meal header; tap again clears. Macro goals (added same evening): Profiles S:V 'Protein goal (g)', 'Carbs goal (g)', 'Fat goal (g)', 'Fiber goal (g)' (blank = none), edited in Plan > Macro goals card via saveSettings. Chips show 'v / goal g' + bar; protein/fiber = minimum (green when met), carbs/fat = limit (red when over).

## Developer feedback 2026-11-21 night
- Bug (since 2026-11-20 unit dropdowns): foodsave called closeModal() before reading #funit, so the entry fell back to the food's base unit (2 Serving saved as 2 Gram). Now reads the unit first. Fixed Michelle's affected rows 10579, 10580, 10584 (Log). loadServings also keeps local servings (sv.local) the sheet doesn't have yet.
- .qty-row .field inputs shrink (min-width 0) so the iPad date box fits; Apple Watch card's HAE URL copy button removed (Josh: no longer needed); restored 2026-11-22 for Michelle (always shown on her page; on Josh's only until his first watch workout arrives).

## Meal Wizard (2026-11-21; no redeploy)
- 5th nav tab `wiz` (🪄 Wizard). Code: the "🪄 Meal Wizard" section of app.js (`wiz*`/`wz*`). State `state.wiz` saved in localStorage key `wiz` (date, items, ex, noEx, chk, tol, name). Runs fully in the browser on the 365-day bootstrap log; no new script actions.
- Targets: calories = `budgetFor(date)` + plan exercise; macros = Profiles goals (protein/fiber minimums, carbs/fat limits, as on the banner). `w.chk[k]` false = ignored (default on when a goal exists). Tolerance `w.tol` {cal 50, g 10}.
- Candidates (`wzCands`, cached): eaten Log rows of the last 180 days. Per food: slots it was logged in, and its logged amounts normalized by `wzPortion` (weight logs -> servings in 0.5 steps when the food has a Serving, else grams rounded to 5/10; other units to 0.25), top 4 by count. Saved meals count as one item when a date+slot's foods match one (`mealSig`). Foods with blank values for a checked macro are skipped. Slot habits: share of logged days a slot has food (rarely used slots stay empty most rolls) and its usual item count (cap 3).
- Wand (`wzSearch`): 30 restarts of weighted-random fill (weight sqrt(times eaten in that slot)) plus a 120-step hill climb (swap / other amount / add / remove) on a penalty past tolerance; any restart that meets all checked targets can win (weighted to familiar foods), so rerolls differ; else the closest, with misses shown ("Protein 18 g short"). Locked items stay (manual + pulled items start locked). No repeats in a day.
- Exercise: with "No additional exercise" off and food short, tries his top 4 activities of the last 180 days at median minutes/calories and suggests one (`kind 'suggest'`, Keep to make it real). Apply and Save skip unkept suggestions.
- Pull in day copies a day's Log/Exercise rows in as locked `pulled` items with `src` (row id) + `srcDate`; Apply skips those rows on their own date so nothing doubles.
- Apply: the wizard date plus chosen weekdays for 1-4 weeks (max 28 days, today or later). Per date and slot: if the slot has food (other than its own pulled rows) it's skipped, unless Replace is on and everything there is planned (then those planned rows are deleted first). Rows go through `addEntries` (+ `update` Planned = Yes for today); exercise via `addExercise` with Source `Plan` + Planned Yes, skipped if the day already has that activity.
- Day Plans tab (created by the first generic `append`; per person): PlanID (`DP...`), Person, Name, Items (JSON), Exercise (JSON), Calories, Protein (g), Carbs (g), Fat (g), Fiber (g), Updated, Notes. Items JSON: `[{slot, food (FoodID or ''), name, qty, unit, cal, pro, fib, carb, fat, est, group?, groupId?}]` (a saved meal is expanded to its foods with `group` = meal name, `groupId` = MealID). Exercise JSON: `[{name, min, cal}]`. Same name for the same person = update (generic `update`). Read via generic `read` (`loadDayPlans`, keeps queued changes). The dietitians use these when pre-filling days (food-log-sheet skill, "Saved day plans").
- Hooks: the add sheet/food/meal/quick-entry/exercise sheets check `wizOf(m)` (a `wiz: true` modal in the back chain) and drop results into the plan instead of the log.
- Tested: `tests/test_wiz.py` (Playwright, API stubbed; phone + iPad; blank-day wand, locks, swaps, unchecked targets, infeasible, exercise suggestion on/off, manual add, saved meal, pull in day, apply/replace/eaten-safe, save/load plans, Michelle page).

## Exercise details (2026-11-22; readWB needs a redeploy)
- Tapping a done exercise: `exDetails(e)` above the edit form: start-end from the AW id stamp, cal/min, 90-day usual for the same activity (`exKey`, needs 3+), records (longest / most calories / highest cal/min vs earlier workouts in 30/90/365 days), Nth today / this week. Compares only against workouts before this one.
- Lifting (`isLift`: Weight Lifting etc. or Source Workout Buddy): `liftDetails` reads Workout Buddy Sets via the new Code.gs `readWB` {tab Sets|Progress|Exercises, person (blank = Josh), since} (opens the WB sheet by id, read-only; no WB key needed). Picks sessions whose Session ID HHMM starts within the watch workout (from 15 min before); none = no session shown; no watch time = all that day. Shows sets per exercise, total reps, lb moved, PRs (top weight ever, or more reps at the top weight). Before the redeploy readWB fails and the section hides. Test: `tests/test_exdetails.py`.

## Next week plan (2026-11-22; no redeploy)
- Plan card toggle `state.planScope` ('next' default, reset to 'next' whenever the Plan tab opens; 'this'). Next = card, bars and schedule sheet show next Monday's plan; goal/manual/schedule edits go through `savePlanScoped` into Profiles W `Next plan` (header added 2026-11-22) as JSON `{from: next Monday, set: {plan fields}}`; fields equal to the current plan are dropped, empty set = cleared. This = edits the current fields as before.
- `profileFor(date)` swaps `set` in for dates >= `from`, so `planFor`/`budgetFor` give next week's budgets now. `promoteNextPlan()` (start of `syncBudgets`) copies the set into the current fields and clears `Next plan` once today >= from. Note `.plan-next` with summary + "Keep current plan" (`cancelnext`, Undo). Dietitians: food-log-sheet skill describes `Next plan`. Test: `tests/test_nextplan.py`.

## Fixes 2026-11-22 noon
- `bgRender()`: background loads (refresh, loadPlanned/ExFlags/Coach/Servings/Body, version check) no longer redraw under an open sheet, and wait while a select/input in #app has focus (redraw on its blur). Redrawing under an open iOS picker closed it (Josh: weekly goal/adjustment pickers vanished).
- Exercise edit: planned or Estimate entries open with `estField 'cal'`, so calories follow minutes (activity rate, else the entry's own cal/min `m.ownRate`); measured entries keep both numbers. Test: `tests/test_nextplan.py` (exedit, picker).

## Feedback 2026-11-22 evening (no redeploy)
- Settings > Sync: `Last sync` now reads localStorage `lastSync`, saved on every bootstrap fetch that leaves no queued changes (before, it showed `serverTime` from the last data swap, so a tap that didn't swap data left it stale). Sync now calls `refresh(true)`: toast "Synced ✓" / "N still waiting" / "Sync failed: ...".
- Today's Exercise heading: "(Next Watch update h:24 AM/PM)" from `WATCH_RUN` {min 24, first 7, last 22}, matching the "Food Log hourly" scheduled task (cron 24 7-22 ET). Change both together. Test: `tests/test_sync.py`.
- HAE double-ups (2026-11-22; needs redeploy): Josh's HAE sent only new workouts, so a late-syncing golf round was missed; he set the automation to the last 7 days. The first 7-day send added 9 watch copies of Nov 16-20 workouts already in the sheet (Lose It! history, Workout Buddy); rows deleted. `haeWorkouts_` now skips days before `HAE_SINCE` (Josh 2026-11-21) and workouts matching a done non-watch, non-planned row (`haeOtherRows_`/`haeMatch_`: same day, same `haeKey_` activity, cal within max(10, 10%), minutes within max(5, 20%), one for one per post). HAE_Log notes now end with the reason (added / already added / zero-length / before / already logged as <id>). Tested with a vm harness on the real 18:48 payload.
- Lose It! still writes its old plan into Apple Health as 23:59:59 zero-length workouts; skipped, but Josh should turn off its Health access.
- HAE date range (2026-11-22): Josh's automation is now Date Range **Default** (full previous day + today so far, runs several times a day; per HAE's guide "Previous 7 Days" = the 7 full days before today, excludes today). Confirmed with his 19:20 send. Lose It! data deleted from Apple Health (reinstalled, Delete All Data, uninstalled).
- Add food > Meals: `pastMeals` now lists eaten meals only (no planned/future), all slots, newest first (within a day later slots first); repeats once at their latest date (Josh's choice over slot-first). The old smart score is computed but unused for ordering. `test_wiz.py` "cookie allowed once fiber is unchecked" is occasionally flaky (random wand).

## Meal search + brand tags (2026-11-22 night; no redeploy)
- Add food > Meals: `#q` search box (shares `m.q` with My foods, so the term carries when switching tabs — Josh 2026-11-22; same results-only swap). Search matches saved-meal names plus each item's name and brand (`mealText`/`brandOf`); while searching, `pastMeals(slot, date, true)` looks over the whole 365-day log (else 120 days, 30 rows), up to 60 results; dates outside this year show the year.
- Brand / restaurant label (`brandTag`, `.brand`: plain bold muted text + ' ·', no pill background since 2026-11-23 per Josh) on day log entries and meal lists, from the food's Brand column. Only ~135 of ~1,640 Foods rows have a brand (Lose It! history has none); set F01217/F01222 Jimmy Dean and F01487 Sizzli 2026-11-22. Test: `tests/test_meals.py`.

## Brand editing (2026-11-23; no redeploy)
- Log item sheet (`entrySheet`) has a Brand / restaurant field (`brandField`, `#ebrand` + `<datalist id=brandlist>` of `allBrands()`), on the food (Josh's choice), so every log of it follows. Saved with Save (`entrysave`), or "Save brand" on read-only older Lose It! entries (`brandsave`). `saveBrand` snaps case-only differences to an existing spelling and sends generic `update` {tab Foods, values {'Brand / restaurant'}}; `swapFoodId` also rewrites queued Foods updates for temp ids. Test: `tests/test_brand.py`.
- Foods backfill 2026-11-23: 45 obvious brands from names (Big Mac, Quarter Pounders, Shamrock Shake -> McDonald's; IHOP, Cinnabon, Premier Protein, Costco, Publix, Kirkland, etc.), and normalized Mcdonalds/Chick-fil-a/Freddys/Logans spellings. Generic items (fries, nuggets, wings, shakes) left blank for Josh.
- 2026-11-23 (Josh): F00591 "French Fries, Medium" (128 g) is now Whataburger, 420 cal per 128 g (3.28125/g; macros unchanged). Planned Nov 28/29/30 rows set to 420. Saved meal MU0DIZ7SC (McDonald's McDouble Meal) switched to F01616 McDonald's fries (320) so it no longer uses the Whataburger fries.
- 2026-11-23 (Josh): today's lunch fries (Log row 10618, was F00590 generic "French Fries, Medium" 400) switched to F01616 McDonald's World Famous Fries, Medium (320). Saved meal "McD QP Med Meal" now uses F01616 (850 total). F00590 stays generic (also used at Whataburger). Josh confirmed F00291 "Cheeseburger, Double" is McDonald's (brand set) and its planned lunches Nov 24, 25, 27, Dec 1, 2, 3 now use F01616 (320).
- 2026-11-23 macros from posted nutrition (Josh asked): F00291 McD Double Cheeseburger P25/Fib2/C34/F24; F00294 QP w/ Cheese P30/2/42/26; F01446 Whataburger w/ cheese P34/4/62/32 (Whataburger + large American slice); F00591 Whataburger med fries per 128 g P5/4/52/21. Applied to today's and planned Log rows and the McD QP Med Meal; past rows untouched. Calories left as Josh logs them (QP 530, Double 430, Whataburger 680).
- 2026-11-23 (Josh) posted values: F00294 QP 520, F00291 Double Cheeseburger 440, F00689 McDouble 390 (P22/2/32/20); today's/planned Log rows and saved meals (McDouble meals 710, McD QP Med Meal 840) updated. F00589 French Fries, Large -> McDonald's 480 (7/6/65/23; two old Burger King logs used it); F00590 + F00592 medium -> McDonald's 320; F00594 small 230 (3/3/31/11); F01003 Pie, Baked Apple -> McDonald's 230 (2/1/33/11); F01605 + F01000 (Pie, Apple, logged with Whataburger) -> Whataburger 270 (3/2/34/14); new F01639 Whataburger French Fries, Large 560 (7/6/70/28; Foods grid was full, added with values.append); McNuggets F00018/F00334 per piece 42.5 (2.25/0/2.5/2.5), F00315 4pc -> McDonald's 170; F00718 Honey -> McDonald's 50 (C12); F00976 Patty Melt Jr. -> Whataburger 640; F00977 Patty melt -> Whataburger 950; F01561 Patty Melt (double) 1050 -> 950 posted (49/1/45/61); F01562 Patty Melt Single = the Jr. (Josh), set 640 (28/1/45/37). Snack Wrap F00321 and Vanilla Cone F00763 tagged McDonald's.

## Rename + exercise swipe (2026-11-23; redeployed by Josh 2026-11-24, food rename across Log confirmed working)
- Exercise rows swipe left to Delete like food (`bindSwipe` covers `.entry[data-ex]`, `swipeExDelete`; Undo re-adds with the same EntryID via addExercise + generic update Planned/Estimate).
- Food rename (Josh's choice: the saved food, all logs, both people): `nameField`/`saveName` in the log item sheet (also on read-only older entries via "Save name & brand"). Sends generic `update` Foods {Name}, generic `update` Meals {'Items (FoodID x qty)'} for saved meals containing it, and new `updateWhere` {tab Log, match {FoodID}, values {Food}} (Code.gs `gUpdateWhere_`, needs the redeploy). Entries without a FoodID rename just that row.
- Queue jobs can be `{optional: true}` (`enqueue(a, b, {optional:true})`): on a server refusal they're set aside at once with no error shown, so updateWhere before the redeploy fails quietly (Foods/this entry still rename; older Log rows keep the old name in the sheet).
- Exercise rename (Josh's choice: this entry only): `#xname` in the edit sheet, saved by `exupd` as Activity. Library (Exercises tab) untouched.
- Test: `tests/test_rename.py`.

## Security (2026-11-24; needs one redeploy + new keys)
Review findings adopted by Josh; same model in Workout Buddy.
- Keys live only in Script Properties: `KEYS` {key: {p: person, t: made}} for the app, `HAE_KEYS` for Health Auto Export (haeWorkouts only). The person always comes from the key; the request's `person` is ignored. Old shared `API_KEY` still works until `dropOldKeys()` sets `LEGACY_OFF`. No key configured = every call refused (was: open).
- Generic actions only reach `GENERIC_TABS` (read/append/update/delete/updateWhere lists in Code.gs); add a tab there when a feature needs one (that is a redeploy). Per-person tabs: reads filtered to the caller, update/delete only on the caller's rows, appends stamped with the caller, Person never changeable. Only Day Plans may be created by append. `updateWhere` = FoodID -> Food rename only. `readWB` = the caller's rows.
- Formulas: a value must be `{f: '=...'}`; plain text starting with = + @ (or - not before a number) is stored with a leading apostrophe; IMPORT*/IMAGE/HYPERLINK/WEBSERVICE refused.
- App: key from `#k=` (old `?k=` rewritten once), dropped from the address in the Home Screen app; bootstrap is a POST; `<meta name="referrer" content="no-referrer">` on every page; bootstrap echoes `person` and the page refuses another person's key. Barcode reader self-hosted in `vendor/zxing-wasm-3.1.7/` (npm tarball, sha256 reader.js 1c61f43a…, wasm 33c8c50b…); no CDN code at runtime. Test: `tests/test_security.py`.
- Apple Watch card's copy button removed: HAE URLs carry HAE keys and come from `newKeys()`'s log.

### Rotate keys (also the first-time setup)
1. Sheet > Extensions > Apps Script > select `newKeys` > Run. View > Logs (Execution log) shows each person's setup link and Health Auto Export URL.
2. On each device: delete the old Home Screen icon, open that person's setup link in Safari, Share > Add to Home Screen, then open the new icon and paste the whole setup link into its box once (iOS 26 'Open as Web App' drops the #fragment from the saved icon, so the icon starts without the key; found 2026-11-24). Get links to devices by Universal Clipboard (own Apple ID) or AirDrop (Michelle), never text/screenshot.
3. On each iPhone: Health Auto Export > the REST API automation > replace the URL with that person's new HAE URL.
4. When every device works: Run `dropOldKeys` (keeps each person's newest keys, turns the old shared key off).
5. The Execution log is visible only to Josh and expires on its own. Never screenshot or text the links.
- Fix 2026-11-26 (Josh: ✓ on lunch items flipped back then returned; a deleted breakfast came back): background reads (bootstrap in `refresh()`, `loadPlanned`, `loadExFlags`, `loadCoach`, `loadDayPlans`) could start before a save landed and finish after it, then overwrite the local change. `editGen` now goes up on every `enqueue` and every save that lands; a read whose `editGen` changed while in flight (or with queued changes) is dropped, and `refresh()` retries once after 4s. Test: `tests/test_race.py` (in-page fetch mock with slow reads; the old code fails its delete check).

## Delete meal (2026-11-28; no redeploy)
- Day view: "Delete meal" (`data-delmeal`, `.del-line`) right after "+ Add food" on any meal with planned items that have an EntryID. Opens `delMealSheet`: all planned = "This will delete the entire meal. Are you sure?"; some eaten = "This will delete the N planned items in this meal. The M item(s) you've marked as eaten will stay. Are you sure?"; plus count, calories, slot, day; Cancel / Yes, delete. Yes = `deleteMeal(date, slot)`: one `deleteLog` per planned row (`mealPlanned`). Eaten rows never go (Josh 2026-11-28), and with nothing planned the button is hidden. Toast Undo re-adds through `addEntries` and re-marks planned. Josh asked 2026-11-28 (planned meals he changes his mind on).
- Test: `tests/test_delmeal.js` (jsdom; Playwright couldn't download a browser in that session): `NODE_PATH=<dir with jsdom>/node_modules node tests/test_delmeal.js .`

## Macro chip colors (2026-11-30; no redeploy)
- Today chips (`macroChip(k, lb, x)`): color from eaten + planned (`x[k]`, planned rows included) vs goal. Protein/fiber: green ≥100%, amber 85–99%, red <85%. Carbs/fat: green ≤100%, amber ≤110%, red >110%. Gray (`mac-gray`) while the day is open: no planned rows, not Done, not a past date, before 8 PM local (carbs/fat already over a limit still color; a minimum already met shows green).
- Bar `.mac-track`: solid = eaten (`.mac-ea`), faint = with plan (`.mac-pl`), `.mac-goal` line at 83.33% (bar = 120% of goal). Status line `.mac-st` ("N g short/left/over", "On track", "Goal met"); "N w/ plan" when planned food carries that macro. Wizard chips keep their own `.mac-bar`/met/over styles. Josh approved the design canvas first. Test: `tests/test_macrocolors.py`.

## Sync label (2026-12-02; no redeploy)
- Josh: top said "Saving…" during sync, and Settings showed last night's Last sync for a minute after the sync looked done. Cause: `state.syncing` covered only `flush()` (queued saves); the bootstrap read after it had no indicator and `lastSync` is saved only when it lands. Now `refresh()` counts `state.fetching` for its whole run; `renderSync()` shows "Syncing…" for either and live-updates Settings `#lastsync` ("Syncing now…" → new time) and `#syncbtn`. Test: `tests/test_sync.py` (holds the bootstrap route).

## Plan projection on Progress (2026-12-02, no redeploy)
- Progress chart adds a purple "plan" line + callout (`.plan-proj`) from today's 7-reading average. Follows `state.planScope`: This week = this week's weekly goal throughout; Next week onward = this week's goal until next Monday, then `planFor(nextWeekStart())` goal. Weight view applies the weekly goal 1:1. Fat mass view scales it by `fatShare` = fat-mass trend / weight trend on the same weigh-ins (last 28 days, else 90; needs weight falling ≥0.25 lb/wk; clamped 0–1; none = 1:1 with a note), shown as "N% of it fat" (Josh 2026-12-02). Ends at the goal date (or +28 days). Test: `tests/test_planproj.py`.

## Auto sync + meal "not eaten yet" (2026-12-05; no redeploy)
- Josh: lunch logged on the phone (then phone locked) didn't reach the iPad until he reopened the phone, and the open iPad never picked it up until Settings > Sync. `enqueue` already flushed at once; the save was cut off by iOS suspending the page, and nothing retried until the next foreground. Now: `api()` uses `keepalive` (bodies < 60 KB) and a 30 s abort; `flush()` reschedules itself every 15 s while the queue has jobs and the page is visible (`retryT`); `visibilitychange` hidden and `pagehide` call `flush()`; a 60 s `setInterval` calls `refresh()` while visible and idle. Safe on retry: addLog/addExercise skip existing EntryIDs. Test: `tests/test_autosync.py` (Playwright clock).
- Meal sheet: "Add as not eaten yet" (`mealsaveplan`, today or earlier, not in the wizard) adds the items then `markPlanned(true)`. Test: `tests/test_meals.py`.

## Sync on resume (2026-12-07)
- Josh kept seeing "Not synced (2 waiting): Fetch is aborted" on strong Wi-Fi; it cleared itself. Cause: the save sent on hide was frozen by iOS, blocked the queue on return, then hit the 30 s abort. Now `inflight` tracks request controllers; on becoming visible they are aborted and `flush()` (which now returns its running pass, `flushP`) resends before `refresh()`. Safe because addLog/append skip IDs already written.
- `renderSync()`: network-type errors (`NET_ERR`) show as "N saving…" for `ERR_GRACE` (2 min) before the red banner; server refusals show at once. About/Sync card still show the raw last error. Test: `tests/test_resume.py`.
- Pre-existing test issues: `test_meals.py` "last year turkey meal" fails (date-dependent), `test_delmeal.js` needs jsdom.

## Faster sync + Sync Log (2026-12-08; needs one redeploy + setupArchive)
Josh: syncing felt slower (the 2026-12-02/05 changes made it more visible). He approved all four speedups and timing.
- **Sync Log** (timing): every sync is timed on the device (`logSync`): Trigger (open/resume/auto/manual/retry/save), Kind (full/check/save), Script (old/new), Save ms (queued saves), Download ms (bootstrap/sync), Extras ms (old script's 6 follow-up reads), Total ms, Changes sent, Requests, Result, Device (iPhone/iPad/Other). Buffered in localStorage `syncTimes` (newest 1000) and appended to the `Sync Log` tab (generic append, created on first write, Person from the key) in batches of up to 200 once the script is API 2 (10+ waiting, or on open/resume/manual). Rows before the redeploy are the "before" baseline. Server trims Sync Log to `SYNC_LOG_MAX` 20000. Not shown in the app (Josh's choice); read the tab to compare.
- **API level**: bootstrap/sync reply `api: 2`; the app stores `apiVer` and only then uses `sync`, `history` and `batch`. `unknown action` (script rolled back) drops it to 0 and goes back to bootstrap + 6 reads + one-at-a-time saves.
- **One request** (`sync` {stamp, full, from}): bootstrap data with Log/Exercise from `from` (first of last month, `winFrom()`) plus `extras` {exLib, coach, servings, body} (the old loadExLib/loadCoach/loadServings/loadBody) and Log `pl` / Exercise `pl`,`es` flags (old loadPlanned/loadExFlags), folded in by `applyFlags` (Log: date >= today -> Planned === 'Yes'; earlier rows only Yes/No; Exercise: Yes/No + Estimate).
- **Change check**: `stamp_()` = MD5 of Script Property `CHANGED` (bumped by every write through the script, not Sync Log appends) + every tab's last row (catches rows the dietitian adds via the Sheets API). The 60 s interval sends the stamp (`full: false`); same -> `{same: true}`; else full data in the same reply. Open, resume, manual and any check 10+ min after the last full pull (`FULL_EVERY`, `lastFull`) are full, which catches in-place edits made outside the script (dietitian macro fills, Planned No) within 10 minutes.
- **Batched saves**: `batch` {jobs:[{action, body}]} (max 50; `BATCH_OK` actions, GENERIC_TABS checked per job) runs in order under one lock and stops at the first refusal. The app sends up to 25 queued jobs; an addFood ends a batch so later jobs get the real FoodID via `swapFoodId`. Per-job results go through `jobDone` / `jobFailed` (same retry/optional rules as before).
- **Smaller downloads**: the app keeps rows older than `from` from its own copy; `history` {from: today-365, to: from} refreshes them once a day (`histDay`; a bootstrap reply counts, since it already holds the year). Suggestions, meal search and the wizard still see 12 months.
- **Log Archive**: `archiveLog()` moves Log rows dated before the first of the month 12 months ago (13 months kept) to `Log Archive` (same columns), after freezing those dates' Days Eaten SUMIFS as numbers; deletes bottom-up in runs. `setupArchive()` (run once from the editor) adds a monthly trigger (1st, ~3 AM) and archives now. Skills keep writing to Log; food-log-sheet notes Log Archive for older history.
- Tests: `tests/test_fastsync.py` (Playwright: old script, redeploy, one-call sync, history, check/same, 10-min full, batches incl. new-food split and refusal, rollback), `tests/test_code_gs.js` (node vm SpreadsheetApp mock: bootstrap/sync/history/stamp/batch/Sync Log/archive). Dates in the mock must come from the script's realm (`CDate`).

## Sync timing round 2 (2026-12-09; needs one redeploy)
- First day of Sync Log (Script new): full syncs ~14 s Josh / ~9 s Michelle, checks ~3 s (the per-call floor), single saves 2-3.6 s; two quick saves went as 2 requests. No old-flow baseline was captured (no device synced between the app push and the deploy).
- Code.gs `timer_()` laps per section in `sync_`/`bootstrap_`/`data_`: stamp, log, exercise, profiles, foods, meals, days, body, plan, xExercises, xCoach, xServings, xBody, total -> reply `t`. App logs it as Sync Log `Server ms` (total) + `Server parts` ("stamp 300, log 1200, ...").
- `gAppend_` writes all new rows in one setValues (was one write + per-cell date format per row, under the lock) and formats date columns once.
- Saves wait `SAVE_WAIT` 800 ms after the last enqueue (`saveT`), so bursts go as one batch; `flush()` (hide, sync, retry) sends at once. Tests that check calls right after a tap wait 1.5 s now (test_meals, test_wiz).
- Not done: keeping a download when a save lands mid-read (the `readStale` retry). Replaying local edits over server data risks the 2026-11-26 revert bug; revisit once full syncs are faster.
- Trims (2026-12-09, Josh adopted all 5 from the decision board; needs one redeploy). First per-section sample (Josh iPhone 9:53): stamp 1398, log 1537, exercise 2965, days 2830, body 401 + xBody 535, xServings 426, others ~1.9 s; script 11.6 s of 13.7 s.
  1. `tailRows_(tab, from)`: sync reads Log/Exercise/Days bottom-up in `TAIL_CHUNK` 300-row chunks until a chunk reaches dates `TAIL_MARGIN_DAYS` (14) before `from` (rows are appended at the bottom). Bootstrap and history still read whole tabs.
  2. Days: sync sends Days from `from` on (`days_()`); `history` adds `days` (today-365 to from) and the app keeps Days older than a year from its own copy (streaks/badges).
  3. `STAMP_TABS` = Log, Exercise, Days, Body, Coach Notes, Foods (was every tab).
  4. Body read once: `data_` builds `bodyRows` (generic row objects) for `extras.body`.
  5. Servings moved from sync extras to `history` (once a day); a new serving size can take a day to reach another device (its own device has it at once).

## One-call reads (2026-12-10; needs the Sheets service + one redeploy)
- After the trims (Dec 9 PM): full syncs ~5.8 s script (Michelle) / 5.8-7.2 s (Josh), each per-tab read costing ~0.15-0.8 s regardless of size, plus 1.5-3.5 s per call of web-app overhead; bottom-up Log read was slower (3-4 calls). Josh chose both fixes.
- Log is read in one go again (no `tailRows_`), and `ensureIdCol_` is no longer called on reads (EntryID columns exist; writes still ensure them).
- `batchRead_(names)`: Advanced Service "Google Sheets API" (identifier `Sheets`) `Values.batchGet`, UNFORMATTED_VALUE + SERIAL_NUMBER, all tabs in one call. Date-like headers (`Date`, `... date`, `Birthday`, `Updated`) become noon-UTC Dates (`serialDate_`, so `ymd_` works in any TZ; `gOut_` prints them as plain days); `Time` fractions become "HH:mm". Rows padded to the widest row. `src_(names, from)` gives tabs from the batch, else falls back to per-tab reads (tail for Exercise/Days) when the service is off. sync reads DATA_TABS + Exercises + Coach Notes in one call; history reads Log, Exercise, Days, Servings in one call. `objRows_` replaces gRead_ for the extras. Server parts gain `read` (the batch) and `oneCall` 1/0.
- `stamp_` counts column A of `STAMP_TABS` in one batchGet (majorDimension COLUMNS) when the service is on.
- `authorizeSheets()` (run once from the editor) triggers the permission prompt for the new scope.
- Test: `tests/test_code_gs.js` mocks `Sheets.Spreadsheets.Values.batchGet` and checks one-call output equals the per-tab output for every field.
- First one-call sync (Josh iPhone 2026-12-10 14:22): read 436 ms for every tab, but mapping took log 813, exercise 1797, days 497, body 512 ms: `Utilities.formatDate` in `ymd_` per row. Download was 19 s against 4.3 s script (first call after the deploy).
- Fix (needs one more redeploy): `ymd_` formats noon-UTC days in plain JS and caches every result per timestamp (`ymdCache_`).
- After the ymd_ fix (Josh iPhone 14:25): script 1.5 s (stamp 360, read 426, body 732, rest ~0), app 3.9 s; checks ~2.6 s app / 0.5 s script. Body's 0.7 s was gOut_ still calling formatDate per row for the body rows; gOut_ now uses ymd_ (needs a redeploy, optional).

## Save timing (2026-12-11; needs one redeploy)
- After one-call reads (Dec 10-11): full syncs ~3 s app / ~0.8 s script, checks ~2.3 s app; saves are now the slowest: single change 2.4-4 s, bursts 4.4-11 s over 2-3 requests. Josh asked to speed up saves.
- `REQ_` = per-request `timer_()` set in `handle_`; laps auth, lock, work, mark, plus `lap_()` steps inside writes (addLog_: aHeader, aIds, aWrite, aDay; gUpdate_: uHeader, uFind, uOwner, uWrite; batch: j<action> per job). Write replies carry `t` (reads keep their own). The app sums `t` over a flush pass and logs it on `save` rows (Server ms / Server parts).
- Per-request caches: `SH_` (sheet objects, via `sh_`/`gSheet_`) and `HDR_` (header rows, via `gHeader_`, also used by `ensureIdCol_` and `ownsRow_`). Callers that add columns push onto the cached array, so it stays current.
