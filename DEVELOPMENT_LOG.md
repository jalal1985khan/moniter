# V-32 development log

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
