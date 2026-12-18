# OCR-05P-M2 independent audit and R1 candidate
18 December 2026 | M1 accepted | M2 HOLD pending live verification

The candidate is a standalone extension snapshot. No change to M1, the original archive, Git history or the remote repository. All line numbers below reference the uploaded source.

## Evidence and scope
- Input OCRManga.zip SHA-256 1c3407ce227713083d6d1f99f8078278ac792a01ea644f6166c029ff75d7c74e. 639 entries, 14,357,480 bytes uncompressed. Selected extension, backend server, manga_translator, test and launcher extracted. No Windows Git metadata to reproduce the accepted dirty-tree hash.
- Extension source manifest SHA-256 before 8b204f6b70e916b15210ab5b2cf241177d08fdb4e4cd6f17685b4cc38b038407 (33 files), after dd6fdb4869752ec73b70d64c1abc1ba23210f9031fd50eb4a036a3abd7945815 (35). Each sorted relative POSIX path + NUL + lowercase SHA-256 of its raw bytes + LF. Exclude dist, node_modules and __pycache__.
- Linux, Node 24.24.0, npm 11.21.3, TypeScript 5.9.3, Vite 6.4.6, Vitest 3.2.7. npm ci --ignore-scripts --no-audit --no-fund --fetch-retries=0 --fetch-timeout=6000 exited 0. The npm http-proxy configuration warning did not prevent installation.
- Original npm run typecheck and npm run build both exited 2 at TS2345. Vite did not run. npm run test exited 1 with 29 passed, 1 failed. Four cases were registered four times because three test files imported a test suite for its fixture. There were 18 unique cases.
- Differential run used only the added fixture.ts and reliability.test.ts on a second copy of the original, with the same dependencies. npm test -- tests/reliability.test.ts exited 1 with 7 failed, 10 passed. See red.log. The original upload was preserved.
- R1 npm run typecheck, npm run build and npm test each exited 0. 35/35 across six files, including all 17 new cases. See types.log, build.log, green.log. Manifest targets, JS syntax and relative imports, HTML asset references, standalone content IIFE and 16/48/128 PNG icons checked. No runtime browser claim.

## Reproduced findings and repairs
Paths under src/background unless qualified. F03–F09 map to the seven differential failures. Severity reflects impact on the M2 gates.

| ID | Severity | Evidence and reproduction on original | R1 behavior |
|---|---|---|---|
| F01 | Blocker | tests/trust-and-fetcher.test.ts:122 passes Uint8Array<ArrayBufferLike> to Response. Run npm run build. | Supply a copied ArrayBuffer. Extract shared fixture to stop duplicate registration. |
| F02 | High | src/content/client.ts:124–139,205–207. Cancel one of two subscribers. Pending entry deleted before acknowledgement. Callback list empty at tests/coordinator-reconciliation.test.ts:365. | Complete locally exactly once, ignore late messages, wait for both subscriptions in test. |
| F03 | High | job-coordinator.ts:571–582,643–656. Lose POST response, return 503 for status. Observed 3 POSTs. GPU count unknown. | Stop on uncertain lookup. Check key after ID 404. Permit automatic resubmission only on confirmed absence. |
| F04 | High | job-coordinator.ts:189–257. Reconnect a pending request without a ledger row. No reply, e.g. after pre-ledger interruption. | Send INTERRUPTED for unmatched request, allow explicit retry. |
| F05 | High | job-coordinator.ts:394–436,470–481,852–880. Delay cache write and attach second identical request. Only 1 of 2 receives a terminal message. | Keep ledger active through cache settlement and snapshot subscribers afterwards. Test includes a failed cache write. |
| F06 | High | job-coordinator.ts:315–352. Repeat same bytes under model A, A, B while stored fingerprint remains A. Observed 1 POST instead of 2. | Refresh health details before cache lookup. One additional authenticated GET per translation, including hits. Cache reads now depend on backend availability. |
| F07 | Medium | api-client.ts:261–279. Declare a result over 32 MiB with a small body. Header accepted. Full body was read before checking actual size. | Use bounded response reader for announced and actual bytes. Test confirms early rejection of declared oversize. |
| F08 | High | job-coordinator.ts:711–779. Return running status for a different key. Original attaches and delivers. | Reject conflicting key, endpoint or job ID. Also check submission key echo when present and stream reattachment ID. |
| F09 | Medium | src/shared/storage.ts:143–151. Seed 149 terminal rows plus 1 active. All 150 persisted. | Keep at most 128 terminal rows for up to 300 seconds on mutation, preserve active rows. This is a new local history policy. |

## Additional source review
- High, service-worker.ts:247–275 and src/popup/popup.ts:181–203. The diagnostic always submitted directly and returned a full base64 preview. It did not exercise coordinator cache lookup or restart. R1 generates the small input in the popup, sends through ContentPortClient and decodes the reassembled preview. Verify in Chrome. The old internal test_translate_synthetic message was removed.
- Medium, src/shared/protocol.ts:73–113 and cache-db.ts:149–167,195–209. Repeated partial-frame copying grew quadratically. getAll loaded every cached binary for stats and eviction. R1 fills a prechecked frame buffer incrementally and scans one record at a time. Cursor work remains linear in cache size. No browser peak-memory measurement.
- Defensive controls reviewed against R2 section 8. M1 uses the header token and paired extension origin. R1 requires trusted local storage access before token operations, disallows redirects on authenticated backend calls, retains manual remote-image redirects with credentials omitted, checks Port identity metadata and limits pending messages before validation. Dynamic registration updates are serialized. Existing tests cover selected mocked sender, permission and redirect cases. No live browser, DNS resolution guarantee or security certification. Dedicated offensive testing was outside this review.
- The status parser uses big-endian five-byte framing. M1 server/sent_data_internal.py:29–35 and M2 src/shared/protocol.ts:17–23 agree on 32 MiB, 4 KiB, 16 KiB, 64 B, 64 B. Port delivery rejects over 25 MiB explicitly. M1 server/request_extraction.py:29–32 and M2 defaults agree on 25 MiB upload, 40 million pixels, 16,384 px edge and 256 KiB config. M2 cache budget is 250 MiB. No persistent cache TTL was added.

## M1 contract evidence
- Static pairing and health fields, job lookup/stream/result/cancel and multipart image/config checked against server/main.py:156–199,238–290,408–417 and server/request_extraction.py:451–518. M1 requires lowercase hex64 in server/jobs.py:27–38. The client uses original bytes, canonical config, model fingerprint and endpoint. M1 separately fingerprints normalized pixels, dimensions and mode in server/jobs.py:49–65. These have different purposes. Equality of the two digests is not required.
- Executed uploaded Config.model_validate and canonical_config_json on the minimal R2 preset and actual M2 defaults. Both exactly matched the M2 serialization, 1,231 bytes, SHA-256 22ced4efc43d4f15a2eb31e3d6c0447aa4440fe004d8a609471e42971e57e5b1. Pydantic 2.13.4 in sandbox versus reported 2.14.0 on Windows. Temporary harness substituted only the unavailable OmegaConf import used by the inactive GPT config path. No model imports or downloads. Other presets remain unverified.
- contract.py passed an M2-generated key to the real M1 job store, exercised create, detach, attach, completion and retained reuse on one ID. Zero active slots after completion. Stream statuses 4,0 parsed one byte at a time by M2, exact 82-byte synthetic PNG verified by Pillow. No HTTP server, real worker or inference ran. See contract.log.
- To rerun the isolated contract harness from a temporary folder, place the original extracted backend under base/manga-image-translator, the candidate under work and copy audit/{contract.py,parity.py,config.json} into that folder. Install extension dependencies and run from the temporary folder:
~~~sh
for name in hash protocol; do
  work/node_modules/.bin/esbuild work/src/shared/$name.ts --bundle --platform=node --format=esm --outfile=$name.mjs
done
python contract.py
~~~
config.json is the captured candidate serialization. To regenerate from work on Node 24 use:
~~~sh
node --input-type=module -e "import {canonicalJsonStringify as s,CANONICAL_OFFLINE_SUGOI_CONFIG as c} from './src/shared/defaults.ts';process.stdout.write(s(c))" > ../config.json
~~~

## Remaining gates and limits
1. Load the packaged ocrmanga-extension/dist in a dedicated Windows Chrome profile. Keep the existing checkout intact. Verify pairing, real permission grant/revoke and registration, trusted storage and preview. No credentials in logs. Browser executable missing in sandbox. Chrome behavior and GPU checks remain UNVERIFIED.
2. Open popup/popup.html as a persistent extension tab. Repeat the identical synthetic input. Require a decoded preview, cache hit and no second translation POST. For restart use an uncached run with observed running state, stop the actual MV3 worker, verify same job ID, one inference and a single final delivery. A fast synthetic run that finishes before stop is inconclusive.
3. Remaining test gaps include popup lifetime, real network interruption, concurrency during a last-subscriber cancellation, session quota exhaustion, sustained aggregate memory across parallel jobs, actual browser decode and opaque redirects. Some mocks use header-only PNG fixtures and injected decoders. No proof of universal race freedom. The 128/300s ledger policy can cause explicit interruption for a sufficiently late reconnect. Uncertain status ends automatic retry and can require manual recovery.
4. Keep M2 on HOLD until required live gates pass. No M3 work or release is included. Use audit/changes.diff for review against the uploaded source. The package includes the extension and evidence only.
