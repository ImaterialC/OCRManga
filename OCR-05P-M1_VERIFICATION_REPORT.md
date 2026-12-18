# OCR-05P-M1 Backend Verification Report

Date: 2026-12-18  
Result: **M1 not accepted**. The lifecycle regression gate failed; live verification was stopped before server startup.

## Tested revision and diff identity

- Repository: `D:\OCRManga\manga-image-translator`
- Branch: `ocrmanga/sugoi-ja-en-only`
- HEAD: `d7ede06e605a52a8918929c13ae8b24a719ec3ba`
- Working-tree diff identity (SHA-256 over `git diff --binary` plus the four untracked files' paths and content hashes): `0ec6e8566725f486bdf771a5c7530ed4cfaf65cd7be59d733cae587585aa6f2a`
- Tracked diff: 11 modified files, 2,401 insertions and 601 deletions. Untracked: `server/auth.py`, `server/jobs.py`, `test/test_server_lifecycle.py`, `test/test_sugoi.py`.
- The approved plan and coding handoff were not found in the searched `D:\OCRManga` workspace or project checkout. Implementation scope against the handoff is therefore **UNVERIFIED**.

## Commands and results

| Command | Exit | Result |
|---|---:|---|
| `.\.venv\Scripts\python.exe -m unittest discover -s test -p "test_sugoi.py" -v` | 0 | PASS, 11 tests in 0.184 s |
| `.\.venv\Scripts\python.exe -m unittest discover -s test -p "test_server_lifecycle.py" -v` | 1 (interrupted) | FAIL/stopped. Three auth tests passed. The idempotency test failed; the following queue test emitted an asyncio event-loop binding error and stalled. No suite summary/count was produced. |
| Targeted reproduction: set `PYTHONPATH=.;test`; run the `test_idempotency_dedup_mismatch_409_and_reconciliation_zero_duplicate` method via `unittest.TextTestRunner` | 1 | FAIL, reproducible assertion at `test/test_server_lifecycle.py:572`: expected status 409, got 200. One test ran. |

The full lifecycle command was stopped after the observed failure, as required. Its output also included `RuntimeError: <asyncio.locks.Event ...> is bound to a different event loop` from `server/myqueue.py:129`, raised by `wait_in_queue` at `server/myqueue.py:355` while the next queue-saturation test was running. No core fix or test modification was attempted.

## M1 verification gates

| Gate | Status | Evidence |
|---|---|---|
| Worker pre-lock validation and double-release prevention | UNVERIFIED | Tests exist (`test_fraction_unpickling_error_before_lock_never_wedges_worker`, `test_simple_execute_pickle_failure_releases_lock_once`); suite stopped before reaching them. |
| Fraction/IFDRational and EXIF image normalization | UNVERIFIED | `test_exif_ifdrational_orientation_and_modes_normalize_cleanly` exists but did not run. |
| Cancellation and actual worker completion | UNVERIFIED | Cooperative cancellation test exists but did not run; no live inference was attempted. |
| Atomic idempotency, key mismatch 409, reconciliation without duplicate inference | FAIL | Targeted test reproduces HTTP 200 instead of expected 409 at line 572; later reconciliation assertions in that test were not reached. |
| Subscriber isolation | UNVERIFIED | `test_subscriber_detach_vs_cancel_and_bounded_retention` exists but did not run. |
| Aggregate budget saturation and reservation release | FAIL / UNVERIFIED | Queue test started and emitted a different-event-loop `asyncio.Event` error; saturation and release assertions did not complete. |
| Authentication and Host/Origin rejection | PASS (unit) | `test_unauthenticated_health_minimal_and_routes_require_auth`, `test_host_origin_and_explicit_extension_pairing`, and `test_local_ui_session_cookie_and_result_path_traversal` passed before the suite failure. |
| Internal nonce rejection | UNVERIFIED | Nonce/RPC allowlist test exists but did not run. |
| Authenticated local UI compatibility | PASS (unit); UNVERIFIED (live) | Local session unlock test passed; real browser unlock/render was not attempted. |
| Stream truncation and terminal result validation | UNVERIFIED | Stream protocol test exists but did not run; no real result stream was produced. |
| Timeout, crash recovery, nonce rotation, circuit breaker | UNVERIFIED | Recovery test exists but did not run. |
| Offline model validation | UNVERIFIED | Offline Sugoi validation test exists but did not run. |
| Live authenticated startup and health | UNVERIFIED | `D:\OCRManga\start_translator.bat` was not started because lifecycle verification had failed. |
| Real Sugoi GPU translation, terminal status 0, decoded image | UNVERIFIED | No live inference was attempted. |
| Disconnect during inference and subsequent lease safety | UNVERIFIED | No live inference was attempted. |
| Live job reconciliation without duplicate inference | UNVERIFIED | No live request was attempted. |
| Unauthorized request rejection (live) | UNVERIFIED | No live server was started. |
| No unexpected model download attempts | UNVERIFIED | Launcher was not started; no model access/download attempt occurred during this verification. |

At the pre-start check, ports 8000 and 8001 had no listeners. The launcher was not run, so there are no server logs, live GPU results, disconnect evidence, reconciliation evidence, or UI rendering evidence. No firewall changes, dependency installs, or model downloads were made. No unrelated process was stopped.

## Protected-file evidence

- Current `manga_translator/translators/sugoi.py` SHA-256: `21dcd0dbbf2290e0de8cccca241abcdb99cf3e7b243c10b9f11950efc594430b`
- Base `HEAD` version of `manga_translator/translators/sugoi.py` SHA-256: `4798454e7b6230018bb63b226f20be15d8a9d87923792db9f7fcf318363e373a`
- The current Sugoi file differs from the available `HEAD` base; no pre-implementation hash or handoff was available to attribute or verify that change. Historical preservation is **not claimed**.
- Current `test/test_sugoi.py` SHA-256: `83799f2d12eb077be148bc97a50981af5cade47de32b407ee281844d0cb6c43e`. It is untracked at the tested revision, and no pre-implementation copy/hash was available. Historical preservation is **not claimed**.

## Final Git status

Branch `ocrmanga/sugoi-ja-en-only`; HEAD remains `d7ede06e605a52a8918929c13ae8b24a719ec3ba`.

```text
 M manga_translator/mode/share.py
 M manga_translator/translators/sugoi.py
 M server/args.py
 M server/index.html
 M server/instance.py
 M server/main.py
 M server/manual.html
 M server/myqueue.py
 M server/request_extraction.py
 M server/sent_data_internal.py
 M server/streaming.py
?? server/auth.py
?? server/jobs.py
?? test/test_server_lifecycle.py
?? test/test_sugoi.py
```

No unexpected status changes were observed after verification. The requested report itself is outside the source repository at `D:\OCRManga\OCR-05P-M1_VERIFICATION_REPORT.md`.

