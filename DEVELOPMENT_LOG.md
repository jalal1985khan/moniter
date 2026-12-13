# V-32 development log

## 2026-12-13 IST — Duplicate-round backtest consistency and missing-odds accounting

**Status** Local working changes only. No live execution, desktop UI, schema migration or deployment. Experimental strategies remain paper-only; nothing in the live decision path reads the offline report.

### Findings

The walk-forward evaluation in backend/simulation/backtest.js handled repeated round IDs differently from the paper agents in backend/intelligence/history-report.js. Paper excluded every occurrence of a duplicate quote ID while evaluation kept the first occurrence. Every repeat poll also nulled the previous-winner chain, silently dropping the next distinct round from scoring. Conflicting observations of one round were still scored and trained on the first occurrence. Streams without historical odds (the existing exports carry round IDs but no quotes) produced null ROI with no explanation of why rounds were unpriced.

### Fix

- backtest.js now pre-scans round IDs (`row.round || quote.round`). Agreeing repeat polls are one physical round: all observations are excluded from scoring, the round trains once before the split, and the previous-winner chain stays intact, including stale polls arriving after newer rounds. Conflicting observations are excluded from scoring and training and break the prediction chain, matching the disputed-market handling in lib/game.js reviewQuotedRounds.
- Rows after warmup now reconcile exactly: every row is sampled or excluded once, with exclusion counts `duplicateRound`, `disputedRound`, `gap`, `noPrior`, `tiedTime` in `evaluation.summary.exclusions`.
- Unpriced sampled rows are tallied in `evaluation.summary.priceMiss` by reason: `missingQuote`, `roundMismatch`, `quoteTiming`, `missingPrice`. Accuracy and calibration still count unpriced rows; ROI still requires prices.

### Changed files

backend/simulation/backtest.js (modified, additive result shape). tests/backtest-duplicates.test.js (new, synthetic fixtures only). No other file touched; existing uncommitted changes in both repositories are preserved.

### Verification

~~~sh
node --test --test-concurrency=1 tests/*.test.js tests/postgres-demo.js
git diff --check
git -C backend diff --check
~~~

Full serial suite: 159 tests passed, zero failures, skips or cancellations (153 prior plus 6 new). New tests cover an agreeing repeat poll, a stale repeat poll, conflicting observations, an unquoted stream, price-miss reasons and paper/evaluation agreement on duplicate exclusions. The documented CLI example still reports one eligible round and P11 net +0.95. Socket-binding tests require an unsandboxed shell.

### Limitations

`summary.exclusions` counts rows from warmup onward; warmup rows are training by design. `priceMiss` is a stream total, not per walk/holdout period. Holdout ROI remains unavailable for quote-less streams by construction. The legacy lib/game.js reviewQuotedRounds was left untouched because its output feeds quote-bound paper decisions; it still pushes an unquoted duplicate winner into its pattern history twice, which is cosmetic for paper picks but worth a future isolated fixture test.

### Next work

1. Re-run the serial suite from the monitor root after any further change.
2. When a source-aware loader is tested, reuse `summary.exclusions` and `priceMiss` as the per-source reconciliation contract.
3. Consider a fixture test for the reviewQuotedRounds unquoted-duplicate history double-push before touching that path.

## 2026-12-13 IST — Decision diagnostics and first paper baselines

**Status** Local working changes only. Starting revisions are monitor 6ee3280 and backend 03abc55. No migration, deployment, desktop restart or live wager. No new dependencies. Existing desktop controls and betting rules are unchanged.

### Runtime diagnostics

- backend/server.js routes completed decision responses through backend/diagnostics/decision-log.js after claim resolution. Authenticated GET /v1/auto-click/diagnostics returns the caller's newest evaluations first and blockedRequests ranked by reason. Use the existing bearer authentication.
- The window holds 250 evaluations per account for up to 128 recently written accounts per process. It resets on restart. Repeated polls count separately. A preview has no execution authority. A claim reserves a round and does not confirm submission or settlement.
- The server entry point also publishes JSON lines with type v32.decision to stdout. On a systemd deployment inspect with the command below. Retention depends on the host journal. Output may drop under backpressure. No raw requests, receipts, balances or account tokens are logged. Limit access to the journal as round and player data are operational information.
- Missing events can indicate a desktop hold, a stopped capture, network failure, or a rejected request. The journal covers completed evaluations only. Check the existing desktop Activity log alongside it.

~~~sh
journalctl -u v32-backend -o cat --since '10 minutes ago' | grep -F '"type":"v32.decision"'
~~~

### Offline research

backend/intelligence/history-report.js consumes one chronological NDJSON stream from one device. Each line has t (epoch milliseconds), n (winner 8–11), optional gap and quote with round, t and back prices. The existing CSV lacks quotes. Supply the commission percentage explicitly. Example with synthetic data only follows.

~~~sh
node backend/intelligence/history-report.js 5 <<'DATA'
{"t":1000,"n":10}
{"t":2000,"n":11,"quote":{"round":"demo2","t":1500,"back":{"10":3,"11":2}}}
DATA
~~~

Expected one eligible round and P11 net +0.95 units. The report counts observed winners over six trailing windows. Transition counts skip gaps and tied timestamps. Paper scoring compares fixed P10, fixed P11 and previous winner using a one-unit Back stake on a common subset with pre-result quotes. Duplicate quote IDs are excluded from scoring. ROI is a fraction. Historical counts assume clean input and cannot establish predictive skill. No execution latency or fill model is included.

### Verification

Run from the monitor root with Node and local PostgreSQL tools initdb and pg_ctl on PATH. The PostgreSQL smoke test creates a disposable cluster.

~~~sh
node --test tests/{history-report,diagnostics,rules,edge-betting,receipt-review}.test.js tests/postgres-demo.js
git diff --check
git -C backend diff --check
~~~

68 focused checks passed. New tests are tests/diagnostics.test.js and tests/history-report.test.js. Extended tests/postgres-demo.js checks authenticated account isolation and claim collisions. The full browser suite has not been rerun for this milestone.

### Next work

1. Extend the offline report with exclusion counts by reason, source-specific deduplication and fixtures for repeated round IDs across devices. Keep the existing one-source input contract until a source-aware loader is tested.
2. Add walk-forward evaluation with an untouched holdout, report sample sizes and uncertainty, and compare against a fixed baseline. Keep experimental outputs offline.
3. Add a separate round-level diagnostics summary that distinguishes repeated polls, previews and claims. Verify a claimed round followed by a duplicate poll is never counted as a missed round.
4. Run the full suite before release with node --test --test-concurrency=1 tests/*.test.js tests/postgres-demo.js. Review both Git diffs and include the new backend directories when packaging. Never commit .import files or user data.

## 2026-12-13 IST — Pre-submit cancellations and round diagnostics

The screenshot at 01:17:38 used a shared error for several pre-submit checks. It cannot establish which one fired. The previous desktop treated any detail object as evidence of an attempt. In lib/clicker.js, server.js and desktop/{main,activity}.js a pre-submit cancellation now carries a skip flag and explains the observed condition. A rejected final market check ends slip preparation immediately. The desktop records the age and validity of expired approvals and consumes a bound claim even if it arrived late. An uncertain click still requires review. No cutoff, odds or session limit was relaxed.

The authenticated diagnostics response now includes rounds. Each entry summarizes visible execution polls by account and round, ignores previews, and preserves a successful claim when subsequent polls were rejected. This window cannot determine actual placement. Check the desktop log for late cancellations.

The offline report now records one exclusion reason per excluded paper row. Add --by-source after the commission percentage to split interleaved NDJSON rows by device_id before evaluating duplicates, transitions and scores. Each stream must still be chronological. Keep device totals separate. No modeled returns are live results.

Updated tests include tests/edge-betting.test.js, tests/activity.test.js, tests/diagnostics.test.js and tests/history-report.test.js. Rerun with the full suite command above. The next research milestone is walk-forward validation. For operational diagnostics, correlate the desktop final status with the server claim using round ID and time, keeping uncertain receipts separate. Do not replay a claim to debug a cancellation.

Verification and release status. The full suite passed 144 tests, including the isolated PostgreSQL cluster and browser demo. The focused rerun passed 27 tests including the final UI and expiry cases. Both staged diffs passed whitespace checks. Backend main 6c2fcc9 was pushed. Desktop 1.0.5 was locally ad hoc signed, verified, installed and restarted on Apple Silicon. The previous build is in desktop/dist/review-1.0.5/previous-1.0.4.app. Ubuntu deployment remains pending. No schema migration is required.

## 2026-12-13 IST — Intelligence, simulation and validation

Local work in backend/intelligence, simulation and strategies adds a seedable 32-card deal with tie redraws, exact odds cross-check, Wilson intervals, transition counts, null simulation and gap-aware permutation tests. Frequency and transition flags use 0.025 each, with the largest cell deviation tested jointly. These are exploratory screens. They do not prove independence. Authenticated GET /v1/history/research?deviceId=<uuid> runs the history report on the latest 1000 device rows in a bounded background worker. A missing commission defaults to zero and is shown in the report. No live strategy consumes the report.

The nine paper agents score identical prediction rows. All four players require pre-result prices for shared commission-adjusted ROI. A separate bankroll stops on ruin. Walk-forward scoring starts after 20 rows, with four time folds and a frozen final 20% holdout. Previous winner uses only an observable prior outcome. Rows without prices can count for accuracy only. The original three-agent paper report remains available with its original eligibility rules. No profitability claims. Tests in research.test.js, history-report.test.js and postgres-demo.js passed eight checks on synthetic inputs. Next verify lifecycle and visual evidence with isolated fixtures. No deployment.

## 2026-12-13 IST — Round lifecycle and session recovery

The monitor's lib/execution-journal.js timestamps approval receipt, submission and completion. server.js and desktop/main.js report classification to authenticated POST /v1/auto-click/execution. Only an exact account, session, device, round and observation claim can accept a report. Replays must match. A restarted desktop drains up to 100 queued diagnostic records without replaying wagers. A failed request retries on later observations. The existing submission journal, consent and native review remain in force. A missing report is unknown.

GET /v1/auto-click/lifecycle?deviceId=<uuid> combines device-scoped recent decision polls, skip-analysis.js and 100 durable PostgreSQL claims. The execution durations use desktop timestamps. Server decidedAt uses server time. A verified receipt requires a unique matching quote before reconciliation.js attributes a win or loss. Review outcomes are user reports. Legacy reviews without exact identity remain unlinked. No schema migration. Keep the backend checkout nested beneath the matching monitor checkout. Both repositories need their new files. The research endpoint is read only.

Verified tests/execution-journal.test.js, tests/receipt-review.test.js and tests/postgres-demo.js against temporary journals and a private PostgreSQL cluster. They exercise interrupted submission, a resumed active session, retry, idempotence, collisions, receipt holds, review, settlement and latency. Next inspect visual evidence when a claim enters review. No production changes.

## 2026-12-13 IST — Independent visual verification

Desktop main samples a closed market through Electron capturePage. lib/visual-sampler.js checks the live round before and after reading pixels, discards stale captures and requires two agreeing frames. lib/visual.js finds four aligned white cards, reads rank glyphs and adjacent yellow score digits, and sends only numbers and round identity. The local text-density samples in lib/glyphs.js are reproducible with node scripts/glyphs.js using the existing test browser. No photographs, third-party card assets, external OCR, or model libraries are used.

The backend validates the capture ID, closed market, age, rank and score arithmetic. GET /v1/browser/verification?deviceId=<uuid> lists up to 100 observations including verified, mismatch, missing-result after 150 seconds, and unresolved ties. Conflicts cause receipt review. A visual win cannot settle a missing browser result. tests/visual.test.js covers pixel rendering, all eight ranks, totals, tie, mismatch, missing result and canceled captures. tests/postgres-demo.js checks capture identity, database retention and lifecycle integration.

Scope is the vertical four-player layout with first-card totals. Tie redraws, hidden panels, other fonts, occlusion and video artifacts may leave results unverified. Synthetic Chrome canvas frames were tested. Production video accuracy has not been measured. Before any release, compare closed-market captures against labeled recordings and investigate disagreements without clearing any wager hold. The Mac ARM64 1.0.6 build was ad hoc signed and verified in desktop/dist/research-1.0.6. Packaged modules loaded successfully. No installation or server deployment.

## 2026-12-13 IST — Validation audit

Two local historical streams were evaluated separately with all nine paper agents and the frozen split. Both had eligible unseen outcomes but no complete common holdout prices. Accuracy and calibration are measurable. Holdout ROI is unavailable. A synthetic reversal test confirms that a training advantage can disappear in the holdout. Tests deliberately cover both priced and unpriced cases. No paper predictions feed the live decision path. Retain the current model definitions before testing them prospectively. Re-run the serial suite from the root after any changes.

Final serial verification on 2026-12-13 passed 153 tests with zero failures, skips or cancellations. Node syntax checks and both repository diff checks passed. Local working copies only.

## 2026-12-13 IST — Session-scoped Back and Lay combinations

The user requested production implementation with the count and side selected from history. New History-based sessions can explicitly opt in through the desktop 1.0.7 start confirmation. Cancel aborts session start. Single-position sessions retain existing behavior. The separate POST /v1/session/start-positions route requires positionProtocol 1 and positions set to history or an explicit {back,lay} plan. The latter accepts an array of other player numbers or "others". Older servers cannot silently accept a combination request as single-position play.

The backend applies normal session, timing, market and strategy gates first. backend/positions.js requires 100 unique attributed non-gap rounds for the adaptive plan, uses three-standard-error Wilson bounds with the configured fee, and can skip. The most frequent player is the candidate Back, and up to three others are considered for Lay. These defaults are implementation assumptions, not evidence of a reliable return. The auto-click amount caps total planned exposure. Each leg gets the same whole-rupee stake rounded down. Reserve the sum of stakes for Back and the greater of stake or liability per Lay, with no credit for offsets. Model commission on positive net market earnings. No progression or changes to the five-second cutoff.

lib/position-executor.js validates all legs and requires each new structured receipt to match player, side, odds and amount. Weak evidence, timeouts and partial execution stop the remaining legs. Any unresolved exposure prompts review. PostgreSQL stores one basket per claim, individual statuses, and aggregate settlement in existing JSONB columns. The desktop never replays a claim to obtain a missing report. backend/diagnostics/combination.js serializes combination reservations and checks earlier unresolved exposure. The research report compares 15 subsets for each of four targets using a 100-unit cap on common historical rows with pre-result odds. Earlier records may lack Lay prices. There is no verified live return.

Verification covers tests/positions.test.js, tests/edge-betting.test.js and tests/postgres-demo.js. Use the serial suite command above. For deployment update both the root and nested backend together, migrate the existing schema if needed, restart v32-backend, check readiness, then use the matching Mac client. Never deploy .import files, database credentials or browser profiles. The configured SSH server timed out twice. The public readiness endpoint alone cannot verify the release. The Mac build is under desktop/dist/positions-1.0.7. No live wager was used for verification.

### Release verification for combinations
Updated lib/clicker.js to preserve the observed cutoff reason when the capture poll wins the race. Refreshed and verified the ad hoc signature of the 1.0.7 Mac build. Serial suite reported 162/164 with the unrelated untracked overlay animation test and its parent failing. All six overlay checks passed in isolation. Browser cutoff test passed in the serial run. No production deployment or live receipt verification. Next step is to deploy both main branches on the confirmed host and verify readiness before installing the matching desktop.

## Main branch release follow-up
Included the remaining public dashboard changes, design metadata, Mac documentation and overlay tests. JavaScript syntax checked. The production readiness endpoint responded but SSH timed out. Verify both deployed Git revisions before restarting the service.

## Mac 1.0.8 build
Built desktop/dist/release-1.0.8 from de0dadb for arm64 using electron-builder with extraMetadata.version=1.0.8. Verified app metadata, bundled source comparisons, ad hoc signature and ZIP integrity. Six position and journal checks passed. No installation or live execution. Next step is to install the app and verify a demo session.

## Calculation log · Mac 1.0.9
Backend diagnostics/calculations.js, server.js, rules.js, positions.js and shared lib/edge.js emit bounded opt-in calculation lines. Root server.js adds execution and receipt steps. desktop/main.js and activity.js expose them in the existing Activity log for both views. Logs retain up to 60 activity entries per window, cleared on exit. No schema or strategy changes.
Serial suite passed 165/165 with PostgreSQL and simulated game fixtures. Rechecked both desktop views after adding review details. Verified locally signed Apple Silicon build and ZIP under desktop/dist/release-1.0.9. Regenerate preview with node scripts/preview-calculations.js > desktop/dist/release-1.0.9/preview.html (3 synthetic examples, 90 rows verified in Chrome).
Local only. Release both repositories together and update the desktop. An older backend returns summary reasons only. No live bet or production verification.

## Confirmed Back and Lay receipts · Mac 1.0.10
lib/confirmed-bets.js, lib/store.js and server.js append verified single positions and each verified combination leg to account-local confirmed-bets.ndjson. desktop/main.js, preload.js, live.html, toolbar.html and history.html show session counts and stakes, current-round positions, cumulative Lay liability and paged dated confirmations across local sessions. No historical reconstruction or external/manual bet import. Times are local confirmation times.
After fixing the no-session cache guard, the serial suite passed 167/167 including tests/confirmed-bets.test.js and tests/edge-betting.test.js. Verified local ad hoc signature, packaged files and ZIP under desktop/dist/release-1.0.10. Sample overlay.png and history.png use synthetic data. No deployment or live wager. Next step is to install this build and check the strip in a demo session. Detailed backend calculation traces still require the paired server changes.

## Recovery controls and result attribution · Mac 1.0.11
Monitor settings and dashboard now support 1–100 prediction hits (default 2) and Reset pause on Save. lib/game.js validates the target. backend/server.js and backend/rules.js persist and enforce the reset using server time. server.js mirrors the pause without clearing receipt review. Updated desktop activity, settings, sidebar and session messages. The desktop detects the actual RidersExch card32 page after lobby navigation and forwards its table flag to the server. Faster embedded closed-table updates and transition reporting preserve evidence for the existing short-gap rule. Ambiguous or conflicting results still require review.
170/170 tests passed serially including the 503 ms gap replay for wins and losses, PostgreSQL settings, recovery and desktop controls. Verified local 1.0.11 arm64 signature, bundled files and ZIP. No production push, installation, live wager or session change. Next step is to deploy both repositories, then install desktop and validate actual capture with a demo table. No schema changes.

## Windows 1.0.11
desktop/windows.cjs and desktop/package.json build assisted NSIS installers and portable ZIPs with npm run dist:win and npm run dist:win:arm64 from desktop. Outputs in desktop/dist/release-1.0.11/windows include SHA256SUMS.txt. Packages use the HTTPS login and exclude Mac-specific server.json and the old forced process shutdown script. Verified PE architectures, app version, source contents, compressed payloads and matching ZIP/installer executables and asars. Unsigned local builds. Next step is a Windows demo install and runtime check on each architecture. No deployment or live bet.

## Session limit choices · Desktop 1.0.13
Supersedes the unused 1.0.12 build. desktop/risk-controls.js, monitor and session forms expose separate budget, loss, profit, time and 2× switches and a settlement-only option. lib/game.js normalizes disabled values. backend/server.js saves choices in the existing JSON limits and freezes them on start. lib/edge.js keeps preflight checks for legacy sessions and uses reached thresholds for settlement-only sessions. desktop/main.js skips automatic balance reporting during unresolved execution in this mode. Other execution safeguards stay in place. One loss can exceed an enabled threshold.
174/174 passed serially including PostgreSQL and full-stake overshoot. Three UI tests rerun after final wording changes. Ad hoc Mac build and unsigned Windows x64 and ARM64 installers and ZIPs verified under desktop/dist/release-1.0.13. No Windows runtime or live game testing. Local only. Deploy paired root and backend changes before using the new desktop, then verify controls in a demo session. No schema change.

## 1.0.13 release handoff
Paired desktop, shared rules, receipt tracking and tests with backend 67a647f. Serial release rerun passed all 174 tests including PostgreSQL. Production deployment is left to the operator. Deploy both main branches together and verify settings in a new demo session. Live execution remains unverified.

## Automatic sizing · 2026-12-13
backend/sizing.js, rules.js and positions.js use the configured amount as a per-round ceiling including Lay exposure. Desktop monitor and confirmation describe the cap. Size from the weakest conservative fee-adjusted historical EV, with 100 unique attributed rounds needed to increase beyond minimum. Double positive EV to interpolate the range, apply streak boost within cap and round intermediate increments down to ₹100. Single caps below ₹100 stay smaller. Combinations skip unless each leg can stake ₹100. This heuristic has no demonstrated predictive advantage.
Updated rules, positions and PostgreSQL fixtures. Serial node --test --test-concurrency=1 tests/*.test.js tests/postgres-demo.js passed 176/176. Local only, no live orders or deployment. Next verify calculation traces in demo with a ₹1,000 cap before release.

## Automatic sizing release handoff
Paired desktop wording and fixtures with backend 15cab35. Rules, positions and PostgreSQL tests passed again before push. Deployment remains with the operator. Verify demo sizing before live use.

## Desktop 1.0.14 · local UI build
Built committed monitor.html and main.js from c778832 using electron-builder version and output overrides under desktop/dist/release-1.0.14. Verified the ad hoc Apple Silicon signature, archives, Windows x64 and ARM64 installer payloads, packaged source, and checksums. Loaded the packaged settings form in Chrome with a mock bridge and verified a ₹10,000 save. Windows packages unsigned. No Windows runtime test, installation, production deployment or live bet. Install on a test device and verify demo calculations against backend 15cab35.

## Independent Lay session · 1.0.15
desktop/main.js offers independent evaluation at session start. backend/server.js persists the named mode in existing session limits. backend/rules.js, positions.js, sizing.js and lib/edge.js separate strategy waits from global gates and evaluate a Back candidate and the best independent Lay across four players. Require explicit fee, 100 attributed results and positive conservative EV for each side. One shared cap, equal stakes, no same-player opposition. Existing single and history choices remain available.
180 serial tests passed including tests/positions.test.js and tests/postgres-demo.js. Isolated API test also confirmed a Lay-only claim. Offline replay found no qualifying side in 38 paired quotes, which cannot establish predictive performance. Verified ad hoc Apple Silicon 1.0.15 archive and packaged main.js. No Windows rebuild, push, production deployment, app installation or live execution. Next test the new session dialog against the paired backend in demo.

## Independent Lay release handoff
Paired desktop session selection, shared edge evaluation and tests with backend 2b973f3. All 57 focused tests passed before push. Production deployment remains with the operator. Deploy both repositories together and verify the session choice in demo.

## Auto and Fixed amounts · Mac 1.0.16
desktop/monitor.html aligns settings inputs and exposes Auto (default) or exact Fixed stakes. desktop/main.js requires server confirmation. lib/game.js validates and stores amount mode and whole-rupee fixed stake in preferences. backend/server.js advertises support. backend/rules.js and sizing.js use exact fixed stakes with no streak boost, preserving the existing round cap and liability checks. A combination that cannot fit skips in full.
Browser, rules, positions and PostgreSQL fixtures cover mode persistence, alignment, and execution. Serial suite 182/184 with one overlay timing failure and its parent, isolated overlay rerun 6/6. Extended PostgreSQL check passed including ₹150 Lay at 3.5 reserving ₹375. Apple Silicon 1.0.16 ZIP, ad hoc signature and packaged files verified. No Windows build, push, deployment, installation or live play. Deploy both repositories and test saved modes in demo before rollout.

## Back + Lay modes · Mac 1.0.17
desktop/main.js offers a new session choice with Medium, Aggressive and Attack. desktop/monitor.html exposes fee selection for all strategies. backend/server.js, rules.js and positions.js keep the chosen Back strategy, rank the other players by positive conservative Lay return after fees from at least 100 unique results, and allow up to 1, 2 or 3 Lays within the cap. Back can proceed alone. Existing limits, pause, claims and receipt handling remain. Tests in positions.test.js and postgres-demo.js cover caps, modes, protocol, waits and session persistence.
Serial suite passed 187/187. Verified ad hoc Mac arm64 1.0.17 ZIP, packaged sources and eight simulated dialog paths. Replaying 33 matched Back bets using prior quotes gave no added Lays across all three modes. No evidence of faster profit. No Windows build, push, install, deployment or live orders. Next deploy paired repositories to demo and check the selected session mode and calculation log.

## 1.0.17 release handoff
Desktop settings, shared validation and session choices pair with backend 0fc415d. All 67 focused tests passed on the release rerun. Deployment and installation remain pending. Verify both revisions together in demo.
