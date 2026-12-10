# EmDash backups and recovery

Use EmDash's native content archives and Cloudflare D1 Time Travel for the CMS. The Photo Studio coordinator supplements them with versioned media copies and its own database snapshot in private R2. No restic, separate encryption password or GitHub Actions job is needed.

Production reuses the former beta stack in place. Resource names, the `owner-beta` library, `beta/` backup keys and operator commands stay unchanged. These commands now address production data despite their beta names; do not treat the old beta configuration as an isolated test environment.

## December 10 cutover backups

Editing was paused before capture. Native EmDash archive `backups/emdash-backup-2026-12-10T09-12-25-0dacb0c5.json` is in `blog-emdash-beta-media`, with a verified readback. The full 84-table CMS snapshot is also retained in `blog-emdash-backups` at `cutover/2026-12-10/cms-before.json`; it restored into local SQLite with matching data and passed integrity/foreign-key checks. Its SHA-256 is `ae61389f3903ad602670e53edb2832c909b52100e509470a4247b0df795598c7`. This full snapshot supplements the native JSON archive; it is not a newly scheduled full-D1 backup.

The existing gap-backup code completed at 09:13:27 UTC and wrote `beta/snapshots/2026-12-10T09-13-27.882Z-47a9e63e-d287-4a48-8991-ed52b25d4633.json`. It covers all 656 objects / 655,960,009 bytes and the idle Studio database, reusing unchanged versioned copies and adding the new CMS archive. A temporary binding-only Worker invoked the job without any public route; it was deleted after the cutover.

The frozen D1 bookmark is `000000b0-00000000-0000513d-3a7ff1b8da825e5b1a313c9ecc2189c3`, subject to normal Time Travel retention. Private local copies and receipts live in `.wrangler/backups/cutover-20261210/` in the cutover orb. Preserve newer production edits before considering any restoration. Routing rollback is described in the [production runbook](README.md#routing-rollback-preserves-newer-data).

## Native CMS archives complement D1 recovery

Beta's existing `emdash:backups` setting enables daily archives with retention of seven files. The CMS Worker configuration runs native maintenance at 03:17 UTC. Archives live under `backups/` in `blog-emdash-beta-media`, whose public R2 access is disabled. EmDash's media route does not serve that prefix.

Native archives include content, drafts, revisions, menus, widgets, collection definitions and selected settings. **EmDash cannot restore this JSON format.** Use D1 Time Travel for the complete CMS database, including accounts, plugin data and reactions omitted from the JSON. Time Travel retention is plan-dependent: seven days on Free, 30 on Paid. Record a fresh bookmark before destructive work; a bookmark does not extend retention. A database recovery does not restore media or Worker secrets.

The gap backup runs at 03:37 UTC in the existing beta Photo Studio coordinator. It copies the four beta media buckets, including native CMS archives, into immutable versioned objects in `blog-emdash-backups`. It snapshots all Studio application tables, preserving the catalog, private album credentials, publication receipts and auto-increment sequences. It streams and hashes media, retains original keys and metadata in the manifest, and reuses unchanged copies. Replacements and deletions in live storage do not remove prior backup versions. No automatic pruning is configured for this supplemental bucket.

Only a completed run writes a dated manifest under `beta/snapshots/` and updates `beta/latest.json`. Active Studio work or a changed catalog/object inventory rejects the run and keeps the preceding recovery point. A failed run may leave unreferenced copies, which are harmless but consume storage. Source checks are optimistic, not a write freeze. CMS archives and Studio snapshots are separate recovery points, not one cross-service transaction.

## Download and rehearse the R2 gap backup

With Wrangler authenticated, from the repository root:

```sh
node emdash-spike/scripts/backup-beta.mjs download-gaps beta-gap-download-YYYYMMDD
node emdash-spike/scripts/backup-beta.mjs verify beta-gap-download-YYYYMMDD
node emdash-spike/scripts/backup-beta.mjs rehearse beta-gap-download-YYYYMMDD beta-gap-restore-YYYYMMDD
```

To recover an older version, pass its complete `beta/snapshots/<filename>.json` key as the optional final argument to `download-gaps`. The CLI reads only backup storage, verifies every SHA-256, and refuses existing local destination directories. `rehearse` restores Studio into SQLite and media into disposable workerd R2, comparing every application schema/row, media byte and metadata value. It does not restore remote data or treat the native JSON archive as a CMS database.

## Full capture remains a local migration rehearsal tool

`scripts/backup-beta.mjs` targets only the existing beta D1, the `owner-beta` Photo Studio Durable Object, and four beta R2 buckets. It never deploys a Worker, publishes content, or restores remote data.

- D1 application schema and rows are captured in one read-only `batch()` transaction. This avoids the query outage associated with D1's SQL export operation. The current database fits this approach; a larger database may exceed API response or query limits and requires a different export strategy.
- The Studio uses Cloudflare's native SQLite export. Both the database and WAL are read together; incomplete archives are rejected. Application tables include publication receipts, jobs, attempts, upload records and the private catalog. Platform-managed tables and alarms are not imported into a new object.
- Active, paused or committing Studio work and uncompleted, unexpired upload plans prevent capture. Accepted processor jobs must finish first. This is an idle-library backup, not a resumable in-flight transfer backup.
- All CMS media, private originals/derivatives, public delivery and protected delivery objects are streamed to private local files with SHA-256, original keys and HTTP/custom metadata. The first backup includes 652 objects / 650,681,220 bytes.
- Application database snapshots and object inventories are compared before and after copying. A changed database, added/deleted object, ETag or upload timestamp causes failure with no completion manifest. This is optimistic consistency checking, not a write freeze; if activity prevents a stable capture, arrange an approved quiet window instead of weakening the checks.
- `manifest.json` is written last. A directory without it is incomplete and must not be uploaded as a successful backup. A failed run leaves its files for diagnosis and must be retried under a new name.

Excluded: transient protected-album login counters, historical `migration-snapshots/` copies already held separately, KV browser sessions, reconstructible renderer caches, uncompleted multipart parts, deployed code/configuration and provider secrets. Preserve source/release versions and the album, Pocket ID, signer and processor credentials separately. Recovery starts with new browser sessions. Keep the frozen legacy migration archive; this backup does not replace it.

## Operator commands

Requires the app's installed dependencies, Node 22.18+ and `unzip`. `CLOUDFLARE_API_TOKEN` is supplied through the operator's secret environment, never command arguments or repository files. It must support the beta D1/R2 remote bindings and Worker metadata/database export operations. The remote binding client may need Workers development-session permissions. Do not reuse an expiring interactive OAuth credential for unattended jobs.

From the repository root:

```sh
node emdash-spike/scripts/backup-beta.mjs capture beta-backup-YYYYMMDD-HHMMSS
node emdash-spike/scripts/backup-beta.mjs verify beta-backup-YYYYMMDD-HHMMSS
node emdash-spike/scripts/backup-beta.mjs rehearse beta-backup-YYYYMMDD-HHMMSS beta-restore-YYYYMMDD-HHMMSS
```

Names resolve only under `emdash-spike/.wrangler/backups/`, outside public assets and ignored by Git. New directories have mode 0700; files have mode 0600. These local files are plaintext and must stay private. Assertions can contain private records, so CLI errors go to private diagnostic files rather than CI output. Never attach dumps, manifests, control exports or diagnostics to a public artifact or CI artifact store.

`rehearse` verifies every checksum before writing to a new local directory. It restores both logical databases into SQLite, checks integrity/foreign keys and compares every application schema and row. It restores all object bytes and metadata into disposable local workerd R2 and reads them back. It refuses existing destination paths. It implements no remote restore command.

## Rehearsal evidence

The live native scheduler stored `emdash-backup-2026-12-08T21-54-16-cff2e5c0.json` on December 8. Its settings still retain seven archives. Coordinator version `a361d605-dcf0-4c82-96c8-cb9cd0a8714f` completed `beta/snapshots/2026-12-08T21-59-45.056Z-3cf6d480-d492-4d2c-b511-b1b4540e9d07.json`: 653 objects / 651,662,108 bytes, including two native CMS archives. A second live run copied zero objects and reused all 653 unchanged versions. The CMS application version was not redeployed; only its cron configuration changed. The coordinator's prior version is `cdcad4e4-eec1-4b74-818f-3ae935748612`.

That R2 snapshot was downloaded to `beta-gap-download-20261208` and restored into `beta-gap-restore-20261208` under private `.wrangler/backups/`. All eight Studio tables, media bytes and metadata matched. The restored real coordinator read 83 photos/videos, four albums and revision 204, then served all 32 public thumbnails from the restored buckets. The copied native archive contained 52 post records, six Pages and 100 revisions. This exercised recovery from R2 rather than reusing the capture orb's media. It did not restore the CMS from native JSON or run D1 Time Travel.

The December 8 snapshot `beta-backup-20261208` and restored copies `beta-restore-20261208` and `beta-restore-20261208-final` are private under `.wrangler/backups/` in the capture orb. The final tooling restored all 83 CMS tables, eight Studio tables (including the sequence table), and every one of the 652 objects and their metadata without differences. The CMS contains 52 post records including unpublished/trashed records, six Pages, 100 revisions and 25 Media records. Studio contains 83 photos/videos and four albums at revision 204; its published catalog contains 32 photos. No private drafts were published or reimported.

A separate local runtime check of that full capture loaded the restored Studio tables into the real coordinator class, read the 83-item library and four albums, and served all 32 public thumbnails from restored R2. It also loaded the CMS into local workerd D1 using bound inserts and compared every application table. This validates the local engines and data, not a remote Cloudflare restore or a complete browser/login recovery. No live restore, production write or Go Studio restart occurred.

Permanent regression coverage exercises exact text including NUL/Unicode, blobs, 64-bit integers, floating-point values, retained auto-increment sequences, R2 metadata, checksum corruption, concurrent database/object changes, active work and refusal to overwrite a restore destination. Real backup contents are not test fixtures.

## Remote data recovery passed on December 9

The [remote rehearsal](https://ampcode.com/threads/T-01a25736-a380-70c7-bb21-bc43b445759c) used a new D1 database, a new Photo Studio Durable Object namespace and four private R2 buckets under `blog-emdash-recovery-20261209`. Its Worker had no public route, workers.dev URL, preview URL, cron, signer or processor binding. All four buckets had public access disabled and no custom domains. Beta and production were not restored, redeployed or switched to these resources.

| Check | Result |
| --- | --- |
| CMS database | All 84 application/sequence tables matched a fresh transactional source capture, including 53 posts and six Pages. D1 foreign-key and quick checks passed. |
| Studio database | All eight application/sequence tables matched the completed R2 backup. The real coordinator read 83 photos/videos, four albums and revision 204. |
| Media | All 653 objects / 651,662,108 bytes restored from backup R2; every SHA-256, size, key and HTTP/custom metadata value matched. |
| Coordinator reads and writes | All 334 private original/derivative references resolved in the verified inventory. All 32 public thumbnails matched their backup hashes; a private-only photo was unavailable through public delivery. Creating and removing an unpublished test album left the published catalog unchanged. |
| D1 Time Travel | A bookmark preceded a deliberate post-title change and a new test table. Restoring that bookmark removed the test table and recovered every original application schema and row. Only the disposable D1 was rolled back. |

The CMS capture completed at 12:33:36 UTC; the Studio/media backup completed at 03:39:15 UTC. These are separate recovery points, not an atomic site snapshot. Two native CMS archives were restored intact with the media; the latest contained 52 posts and six Pages. They were not used to restore the CMS database. D1 Time Travel cannot clone a source bookmark into another database, so the rehearsal seeded a new database from the fresh capture and exercised Time Travel there.

The media restore took about seven minutes, excluding provisioning and operator preparation. The runtime checks completed at 12:44:37 UTC. The disposable namespace, Worker, database, buckets and restored object copies were then deleted. Source backups were retained. Private inputs and reports remain under `emdash-spike/.wrangler/backups/remote-recovery-20261209/` in the rehearsal orb; the guarded operator harness is thread-local, not a supported remote-restore CLI.

For another rehearsal, provision new private destinations, seed D1 with one transaction using bound text/blob values and exact numeric literals, then compare all tables. Bind large post bodies instead of embedding them in SQL: D1 limits each SQL statement to 100 KB. Use `PRAGMA quick_check` and `PRAGMA foreign_key_check`; remote D1 rejects `PRAGMA integrity_check`. Restore the idle Studio snapshot before normal library reads, stream backup objects into the isolated buckets, and verify bytes and metadata after writing. Exercise Time Travel only on the new database, validate coordinator reads and a disposable write, then remove the disposable resources.

This proves remote data restoration and rollback, **not a complete site rebuild**. Runtime-secret recovery, a fresh owner sign-in, signed previews, new uploads/processing, protected-album sessions and the complete CMS/renderer frontend remain untested in a rebuilt remote environment. No synthetic session was counted as an owner login. Recovery from loss of the source D1 itself was not exercised; the clone used a fresh readable source capture rather than a recurring standalone D1 dump.

## Recovery boundaries

The owner chose storage in the existing Cloudflare account. `blog-emdash-backups` has managed public access disabled and no custom domains. Its only lifecycle rule aborts unfinished multipart uploads after seven days. Its copies protect Studio/media against source deletion and orb loss; CMS recovery relies on D1 Time Travel within its retention window. This setup does not survive loss of the whole Cloudflare account.

R2 provides its built-in encryption; no client-side encryption key is used. Keep Worker configuration, the matching application release and existing runtime secrets separately. In particular, retain the complete `EMDASH_ENCRYPTION_KEY` rotation list if encrypted plugin settings are used. Worker secrets are not exported by native backups or the gap job.

Inspect native archive timestamps and gap manifest completion times, not just cron configuration. Gap failures fail the scheduled invocation and appear in Cloudflare logs; native backup failures are logged by EmDash. No independent missed-run alert is configured. The gaps job needs a quiet library and retries on its next nightly invocation. Periodically download and rehearse a backup. Keep the matching application release in the remote repository through an approved Git delivery path; local commits alone are not an off-orb release backup.

A remote recovery needs approval for the exact isolated destination. Preserve the damaged state, stop writers, select a matching D1 recovery point and Studio/media snapshot, restore into isolated resources where supported, restore runtime keys, and verify sign-in, content, photo visibility, bytes and a disposable write before switching traffic. D1 Time Travel restores in place, so never invoke it against beta/production merely as a rehearsal. Remote data restoration and Time Travel passed the December 9 rehearsal; full browser/login recovery remains outstanding. Do not overwrite populated beta/production or restart the old Go writer against its stale catalog.

References: [EmDash backups and recovery](https://docs.emdashcms.com/guides/backups/), [D1 transactional batches](https://developers.cloudflare.com/d1/worker-api/d1-database/#batch), [Durable Object SQLite export](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#export-a-sqlite-database).
