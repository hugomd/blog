# Durable Photo Studio coordinator

The coordinator creates durable multipart upload plans, finalizes originals into retryable jobs, recovers interrupted processing, verifies staged output, and commits a private draft photo. A separate private signer generates real AWS SigV4 capabilities. It runs in Workers with SQLite-backed Durable Objects and R2. The owner-authorized native EmDash API fronts it locally and on isolated beta; see [Native Photo Studio](../../README.md#native-photo-studio). Production storage and its Go Studio remain unchanged.

## Run the proof

Requires Node >=22.15, FFmpeg and FFprobe on PATH. From the repository root:

```sh
npm ci --prefix emdash-spike/photo-studio-backend/processor
npm ci --prefix emdash-spike/photo-studio-backend/coordinator
npm run check --prefix emdash-spike/photo-studio-backend/coordinator
npm test --prefix emdash-spike/photo-studio-backend/coordinator
```

The suites start the existing Node/Sharp/FFmpeg processor and Miniflare/workerd. `coordinator.test.mjs` retains the capability-token storage fixture for targeted processing fault injection. `uploads.test.mjs` runs the actual signer Worker and Miniflare's experimental S3 endpoint, using disposable local-only credentials. It makes real HTTP SigV4 GET/PUT requests, including multipart uploads. Both generate JPEG and H.264/AAC video fixtures, and verify canonical hashes, unchanged originals and durable receipts. SQLite and R2 persist in isolated directories under `.amp/in/orb-backup/photo-coordinator-proof/` and `.amp/in/orb-backup/photo-upload-proof/`. No Cloudflare credentials or remote bindings are used. Everything is stopped at the end.

The pinned Miniflare 5 beta uses its exported `convertV4MiniflareOptions()` adapter for bindings and `resourcePersistencePath` for actual persistence. Coordinator restarts dispose and recreate the entire Miniflare/workerd runtime against that directory; they are not mock object reconstruction or a simulation of host power loss. Processor interruption uses SIGKILL and a new Node process with empty scratch space. The fixture storage server buffers only these small synthetic files; the coordinator hashes/copies object bodies as streams.

## Control API

All routes are under `/libraries/<library>/`. A library name deterministically selects one Durable Object. The HTTP API accepts only a **trusted, owner-authenticated EmDash backend caller**. Library names and IDs are not authentication: the native plugin owns the browser authentication/authorization boundary, not this Worker. Keep it reachable only by private service bindings. No public preview is implemented here. Helpers use JavaScript private methods, not externally callable RPC methods.

| Method | Route | Contract |
| --- | --- | --- |
| POST | `uploads` | Persist/recover a bounded transfer plan; server chooses the photo ID, key and multipart upload. |
| GET | `uploads/<requestId>` | Recover plan metadata and associated job, without storage URLs or credentials. |
| POST | `uploads/<requestId>/parts/<number>` | Issue a short-lived, exact-length signed PUT for that one multipart part. |
| POST | `uploads/<requestId>/finalize` | Complete/verify the original, then durably accept its one processing job; 202 only after acceptance. |
| POST | `jobs` | Accept an existing private original; return durable job/receipt with 202. |
| GET | `jobs?after=<cursor>` | Return up to 25 retained jobs in acceptance order and a continuation cursor. |
| GET | `jobs/<requestId>` | Return state, current attempt, progress and fixed error code; never capability URLs or raw processor diagnostics. |
| POST | `jobs/<requestId>/retry` | Explicitly resume paused work or retry rejected conversion. Prepared outputs remain pinned. |
| GET | `photos/<photoId>` | Return a committed private draft record; 404 until its atomic commit. |
| GET | `library?offset=<cursor>` | Read 60 photos, albums, optimistic revision, retained actions and public/protected publication diffs. |
| POST | `library/change` | Save validated photo/album metadata, memberships or order privately, guarded by the current revision. |
| POST | `library/actions` | Durably accept publish/republish, archive/restore or delete with an immutable request ID. |
| POST | `library/control` | Cancel a queued action or retry paused work; effects already started cannot be cancelled. |

Direct job submission is `{requestId, photoId, kind, sourceSha256, sourceBytes, sourceEtag}`. Request IDs are `<13-digit Unix milliseconds>-<32 lowercase hex characters>`; photo IDs are 32 lowercase hex characters. Kind is `image` or `video`; source ETag is unquoted. New originals exist at `originals/<Durable Object ID>/<photoId>`. The upload-plan API chooses that key. The separate [offline import rehearsal](MIGRATION.md) preserves legacy photo IDs and exact original/derivative keys instead; no remote import endpoint exists.

An identical request returns the same job, including when complete or the queue is full. Changed input under the same request ID returns 409. A second request ID cannot reserve the same photo. Unknown requests older than 24 hours or over five minutes in the future are rejected. Terminal receipts are retained for at least 24 hours after their last transition and pruned on acceptance; pending/paused work is never evicted. Limits are 100 pending jobs and 1000 retained jobs; full queues return 429. Source limits match the processor: 30 MiB images and 512 MiB videos. Acceptance checks object existence, size and ETag; the processor verifies source SHA-256 and actual media validity.

## Upload and signing contract

Create a plan with `{requestId, filename, sourceBytes, sourceSha256}`. The owner client generates a fresh request ID once; the authenticated EmDash backend forwards it to its fixed server-configured library, never trusting an arbitrary browser library selector. Preserve the same request ID on retries. JPEG/PNG/MP4/MOV extensions and size bounds match existing Studio. Identical retries return the same photo/multipart upload; changed input returns 409. New IDs must be within five minutes of server time. Plans last one hour, use 8 MiB parts, and are capped at 1000 retained plans per library. Plan records older than expiry plus 24 hours are pruned on new plan creation. A crash between R2 multipart creation and persisting its ID can orphan an incomplete multipart upload, never a completed original; R2's incomplete-MPU lifecycle must reclaim it (default seven days). Known concurrent losers are aborted.

Request each part URL as needed. Its SigV4 signature binds PUT, the bucket/key, upload ID, part number, exact `Content-Length` and an expiry of at most ten minutes, capped by plan expiry. Upload a fixed-length Blob/byte buffer; do not manually set the browser-forbidden Content-Length header. Save returned ETags client-side (a lost part acknowledgement is recovered by re-uploading that same part). Finalize with `{parts:[{partNumber:1,etag:"unquoted-etag"},...]}` in contiguous order. The coordinator checks count/order and R2 validates those ETags. No browser capability can initiate, complete, abort, list or read an original. Old part URLs stop working when their multipart upload completes.

Finalization first HEADs the original, recovering an unknown completion even after transfer expiry. It checks total bytes, then atomically accepts the processing job and alarm through the existing acceptance path. Missing/invalid parts do not enqueue a job; a full queue leaves the completed original intact for retry. Once the original exists, `{}` is sufficient to retry finalization without retaining the parts list. An unaccepted request still has the existing 24-hour request-ID limit. A retained accepted receipt wins before plan lookup, even after plan pruning. Accepted source objects are not deleted on transfer expiry. **202 means durable processing acceptance, not successful decoding or publication.** The processor verifies the original SHA-256 and actual media before a draft can commit.

`signer.ts` has its own `wrangler.signer.jsonc`, generated binding types, no R2 binding and no public route. Only it receives `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` secrets. Its configured endpoint/bucket are not supplied by callers. It accepts `POST /upload-parts` with `{sourceKey,uploadId,partNumber,partBytes,expiresAt}`, or `POST /attempts` with the existing descriptor request. It whitelists namespaced original keys, attempt-specific exact output sets and bounded expiry; callers cannot request arbitrary verbs, catalogs, canonical derivative keys or another bucket. Use a bucket-scoped R2 Object Read & Write credential for isolated beta, never account-admin or existing production storage credentials.

The real signer does **not** enforce source ETag or create-only staging through unsigned HTTP headers or pretend S3 query conditions. The coordinator checks source ETag before dispatch, only issues original multipart-part writes, and the processor verifies source SHA-256. Completed original immutability assumes no other broad-credential writer overwrites this isolated namespace. Attempt staging PUTs are reusable/overwritable until expiry; attempt fencing, persisted expected hashes, R2 checksum-verified promotion and create-only canonical writes prevent changed staging from silently committing. URLs are bearer capabilities, not instantly revocable permissions. Status/error responses never include them.

`STORAGE_ENDPOINT` is the account S3 origin for deployment; the local proof includes Miniflare's `/cdn-cgi/local/r2/s3` prefix. The deployed beta processor's URL-admission wrapper stays unchanged and requires the actual beta bucket paths. The beta signer has bucket-scoped credentials and CORS restricted to the beta origin, with GET/HEAD/PUT and exposed ETag. Real remote signed uploads, processing and preview bytes were checked through a private service-bound caller; an authenticated owner-browser upload remains unverified.

## Durable transitions

- **Acceptance:** The job, photo reservation, idempotency fingerprint and recovery alarm commit in one storage transaction before 202. Recheck deduplication after the R2 HEAD await. New work never postpones an earlier alarm.
- **Dispatch:** Persist an opaque attempt ID and deadline first. Obtain capabilities for the accepted original and that attempt's exact output keys, then persist the complete descriptor before sending it to the processor. Identical dispatch retries use identical descriptors, including after restart.
- **Recovery:** Check `attempts/<attemptId>/complete.json` before trusting processor status or retrying an unknown result. Expired attempts are abandoned before a new ID is allocated. Only the current attempt can prepare or commit. Late old completions remain unreferenced staging.
- **Verification:** Match manifest version, attempt, source hash, kind, dimensions, expected file set, bounded sizes, MIME types and metadata allowlist. Stream SHA-256 over every staged file. Persist the validated manifest as a prepared intent before copying any derivative.
- **Promotion:** Copy one file per alarm to `photos/<Durable Object ID>/<photoId>/<name>`, with create-only conditions and an R2-verified SHA-256. Existing keys must have the exact expected bytes. Unknown writes reconcile against the same prepared intent. Different bytes pause the library; they are never overwritten. Prepared jobs resume without encoding again or depending on the continued presence of their completion marker.
- **Commit:** Insert the draft photo and mark the same receipt/job/attempt successful in one SQLite transaction, after all promotions. R2 objects are private; their existence alone never creates a visible photo.

Alarms re-arm before external I/O. They perform a short start/status request, bounded manifest/hash verification, or a single-file promotion, never hold open an encode. The default poll interval is one second and attempt timeout is 16 minutes, exceeding the processor's 15-minute hard task limit. The suite shortens them to 75 ms / four seconds to exercise real alarms. Three expired attempts pause for an explicit retry. Six consecutive I/O failures also pause. An explicit retry grants up to three further attempts; a prepared commit keeps its existing attempt and expected output. Invalid media is rejected without blocking later uploads. Paused storage/conflict work deliberately blocks that library's later jobs.

`PRIVATE_MEDIA` is the coordinator's local R2 binding. `PROCESSOR` is a private fetch service with the existing processor `/jobs` contract. `SIGNER` receives `POST /attempts` with `{attemptId, sourceKey, sourceEtag, outputs, expiresAt}` and returns `{sourceUrl, outputs, expiresAt}`. Capability origin, bucket/path, exact outputs and expiry headroom are checked. The older fault-injection fixture additionally enforces source ETag/create-only staging; the real SigV4 signer's guarantees and limits are described above. Signed descriptors stay only in private DO storage while needed, and are cleared after success, rejection or abandonment. They are not included in status responses or logs.

## Executed recovery coverage

The runtime suite covers:

- Real image and video commits, eight simultaneous duplicate requests, conflict handling and separate-library object keys.
- Restart immediately after acceptance, and restart while a video is staging.
- A successful processor start whose response is lost, and a completion PUT whose response is lost after storage commits it.
- SIGKILL after partial staging, fresh-process retry, and a complete old attempt arriving before its replacement finishes.
- Conflicting canonical bytes, pause across restart, post-verification same-length staging corruption, R2 checksum rejection, and resuming the prepared intent after repair.
- Wrong-source, wrong-hash, forbidden metadata, missing-file and duplicate-name completions, without draft/catalog visibility or canonical copies.
- Invalid media releasing the serial lane, explicit retry with a fresh attempt, bounded exhausted retries, and resuming after capacity returns.
- Invalid/stale/oversized requests, a full 100-job pending queue, overflow rejection, pagination and retained acceptance across restart.
- Real signed multipart image/video transfers; six concurrent plan creations and six finalizations; stale part capabilities cannot overwrite a completed original.
- Two-part transfer over the 8 MiB boundary, restart between parts, missing/bad/out-of-order ETags, and resumed transfer without regenerating the original key.
- A completed original without an accepted job, recreated explicitly through R2 completion before restarting workerd; a discarded acceptance response; full-queue recovery after restart and capacity returns.
- Wrong-length signed PUT rejection, total-size mismatch, wrong digest rejection before draft commit, cross-library plan isolation, method/key/query/expiry tampering, forbidden signer scope, and real URL expiry.
- A test-only coordinator clock advances past transfer expiry and plan pruning: incomplete uploads fail, completed originals still accept within the request window, and retained jobs remain discoverable after plan deletion. No clock/testing route is present in the production handler.

## Publication and library lifecycle

`library.mjs` owns the private catalog and action receipts in SQLite. Synchronous
metadata saves use optimistic revisions. Publish freezes both audience projections
at acceptance, verifies/copies existing derivative bytes, writes protected and
public releases, conditionally switches the public pointer, then writes RSS.
Unacknowledged writes reconcile against their exact saved intent. Conflicts pause
instead of overwriting a second writer. Republish rejects pending changes before
acceptance, so a rejected request cannot lock the editor.

Archive/restore batches allow 1–1000 distinct photos, up to 100 pending actions.
Disjoint batches can wait behind each other; overlap is rejected. Completed
receipts remain for at least 24 hours, with a 1000-record admission cap. Retry and
cancellation preserve the same receipt. Archive/delete redact both historical
audiences and the live index before RSS, without publishing other drafts. Delete
then removes original, private/public/protected derivatives and known staging
objects before removing the photo and album references in SQLite. Restore keeps
memberships but never writes a publication. The Action tab exposes progress and
paused work. Processing can continue while a library action is paused.

The internal `/delivery/` protocol allows only delivery manifests/media and the
existing protected gateway's bounded login-limit records, never originals. It is
a private service-bound storage adapter, not an authorization endpoint. The
visitor gateway still validates current publication membership and sessions.

`library.test.mjs` covers audience isolation, password/link compatibility, video
ranges, session revocation, a committed index with a lost acknowledgement,
restart/retry, historical redaction, unrelated drafts, original deletion and
queued-action deduplication/cancellation. `api.test.mjs` also publishes real
processed uploads through EmDash's authenticated routes. `migrate.test.mjs`
reopens an imported legacy layout with the normal Worker, deletes an original,
and recovers it from a coherent stopped-state backup.

## Still outside this proof

The default Wrangler configuration names only local placeholders; do not deploy it unchanged or attach existing buckets. `wrangler.beta.jsonc` and `wrangler.signer.beta.jsonc` are deployed with private service bindings, disabled workers.dev/preview URLs and isolated beta storage.

The native editor, public/protected publication and visitor gateway work locally and are deployed on isolated beta, with the full legacy library imported from matching host/R2 snapshots. Owner-session review of the imported library, ongoing coordinated DO/R2 backups and reverse migration remain cutover gates. There is no server-side multipart listing or automatic orphan collector. Cancel stops browser transfers and retains their resumable receipt; accepted jobs remain durable. Do not lifecycle-delete a source or prepared staging object still referenced by an accepted job. Automated local suites use synthetic or already-public inputs. It adds no end-to-end encryption: originals remain private bytes, with R2 encryption at rest when deployed.

`POST /photos/<photoId>/preview` accepts only `{variant}` (`640.jpg`, `1280.jpg`, `2560.jpg` or `video.mp4`). A committed photo in that library must contain that variant. The coordinator derives the canonical key and asks the private signer's `/previews` route for an exact-object GET capability with at most 60 seconds' lifetime. The signer rejects original/staging/manifest scopes. Native EmDash calls this only after its owner/role/CSRF checks; no original read URL or general bucket access goes to the browser. Video supports byte ranges. New canonical derivatives carry `private, no-store`, also requested through a signed response override. These URLs are bearer capabilities until expiry, not instant revocation or protection against saving already-authorized bytes. The UI removes the media at expiry and requires another authenticated mint to refresh it.

The complete loopback-only local runner and browser receipt/recovery behavior are described in the [spike README](../../README.md#native-photo-studio). `api.test.mjs` additionally exercises preview authorization, committed-only/library scoping, hashes/MIME/cache control, range reads, key/method tampering and actual expiry. The runner uses fake local S3 credentials and never connects existing buckets; its unauthenticated local backend listener and dev-only bridge must not be exposed or deployed.

The recovery suites establish application-level recovery and SigV4 enforcement locally, not Cloudflare's production replication/failover behavior or maximum-size video memory/CPU cost. The beta smoke check also exercised private metadata/order saves, explicit publication and protected album login/media/revocation against real services. It does not replace owner-session verification. The production visitor gateway remains unchanged; the old Go Studio is intentionally offline at the owner's request.

Platform contracts: [SQLite transactions/output gates](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/), [alarm semantics](https://developers.cloudflare.com/durable-objects/api/alarms/), [R2 conditional writes/checksums](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/), [R2 presigning](https://developers.cloudflare.com/r2/api/s3/presigned-urls/).

## Frozen library import into isolated beta

The [migration procedure](MIGRATION.md) covers the stopped-state snapshot, independent checksum comparison, private R2 copy, empty-library bootstrap and rollback limits. The temporary `migration-worker.mjs` entrypoint is service-bound only and must be removed after import. This imports into separate beta storage; it does not switch production or keep the two libraries synchronized.
