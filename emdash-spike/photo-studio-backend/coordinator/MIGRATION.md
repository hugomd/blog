# Photo Studio migration and cutover gates

The beta backend uses isolated buckets, not the production writer's storage.
Do not deploy the local Wrangler files, expose the loopback coordinator, or run
two writers against one catalog. The local rehearsal and remote beta import are
separate procedures; neither switches the production gallery or copies reactions.

## Capture one coherent source

A production export requires a separately approved maintenance window:

1. Block new Studio mutations/transfers. Let accepted processing, archive/restore,
   cleanup and publication finish. Resolve paused/uncertain writes first. Stop the
   Go writer and keep it stopped until the snapshot is complete.
2. Back up its SQLite queue using the online backup API or after shutdown. Save
   the deployed binary/image identity and configuration references, not secret
   values in the repository. Keep the queue backup with the matching R2 snapshot.
3. Export the private, public and protected buckets at their original keys,
   including `catalog.json`, originals, all derivatives, current public index/RSS,
   protected release referenced by the index, historical releases and upload/job
   metadata. Include photo reactions separately; they stay in the existing D1
   database and continue referring to the same photo IDs. Exclude only protected
   `auth-attempts/` visitor rate-limit counters; record that exclusion explicitly.
4. Write `snapshot.json`: `{"version":1,"quiescent":true,"objects":[...]}`.
   Each object has `bucket` (`private`, `public`, `protected`), `key`, `bytes` and
   a lowercase SHA-256 `sha256`. Put bytes at `<export>/<bucket>/<key>`. Check the
   inventory against remote listings and retain the original ETags externally.
   `quiescent` is an operator attestation, not automatic proof of a stopped writer.

The export contains private originals, captions, share keys and password hashes.
Keep it in access-restricted, encrypted operator storage. Never commit it, put it
in a public artifact/Media library, or save real credentials in orb-backup.

## Rehearse without changing the source

From the repository root, with a synthetic export or an appropriately secured copy:

```sh
node emdash-spike/photo-studio-backend/coordinator/migrate.mjs /secure/export /secure/new-local-state
PHOTO_STUDIO_STATE=/secure/new-local-state npm run dev:photo-studio --prefix emdash-spike
```

In an orb, run the second command as a supervised service. The destination must
not exist. Interrupted imports leave the source untouched; rerun into another new
destination rather than overwriting that state. The importer verifies every
inventoried file before writing, streams copies and reads them back for SHA-256
verification, then initializes the private catalog in one SQLite transaction.

Photo and album IDs, original/private derivative keys, order, timestamps, camera
metadata, memberships, archive flags, link keys/hashes, access versions and scrypt
password hashes are retained. Missing BlurHashes are generated from existing
640px derivatives without re-encoding any stored media. Existing hashes are kept.
New uploads use the isolated library-prefixed layout; imported photos retain the
legacy layout, including for previews and permanent deletion. The original
`catalog.json` and public/protected snapshots are copied unchanged. Nothing is
automatically published. Publish after inspecting the preview to expose any
backfilled placeholders; Republish rejects pending changes.

Compare counts/IDs, public and protected visibility, captions, camera fields,
capture/upload dates, covers/order, original/derivative checksums, RSS and reactions.
Exercise public deep links, password/link access, session revocation, image/video
previews, video seeking, archive/restore and delete against **disposable copies**.
Do not test destructive actions against the only copy of an export.

`npm test --prefix emdash-spike/photo-studio-backend/coordinator` rehearses a
synthetic import, restart, deletion and stopped-state restore. This verifies local
application behavior, not a real catalog export or Cloudflare disaster recovery.

## Roll back the local rehearsal

Stop the whole local stack, then copy its entire `PHOTO_STUDIO_STATE` directory
(SQLite, R2 blobs/metadata and processor state) to a protected backup directory.
Restart only one stack against the active directory. To roll back, stop it and
start against an untouched copy of that backup. Never copy open SQLite/WAL files
or combine one database snapshot with another set of R2 objects. Rollback loses
later local changes; preserve the failed state for inspection first.

## Import into isolated beta

Private catalogs, album credentials and originals stay in private storage. Never
attach a raw manifest or prepared catalog to a public report.

1. `captureSnapshot()` in `migrate-remote.mjs` copies the frozen source into a fresh
   `migration-snapshots/<name>` prefix in private beta R2. It checks source ETags,
   destination SHA-256 readback and the final source inventory before writing
   `snapshot.json`. An interrupted prefix is incomplete until that manifest exists.
   Compare the independent host backup using SHA-256 of JSON-encoded
   `[bucket,key,bytes,sha256]` tuples sorted lexically by `bucket/key`, with no trailing
   newline. The old writer may resume after both verified copies agree unless the
   owner chooses to leave it stopped.
2. `prepareSnapshot()` verifies the frozen copy and uses the offline converter.
   Store `{catalog,results}` as `prepared.json` inside the private snapshot prefix
   and retain its SHA-256. Compare every original metadata field before importing;
   existing empty camera fields are retained rather than removed as in an edit.
3. Record the current beta coordinator version and empty-library revision, then
   deploy `migration-worker.mjs` using `wrangler.beta.jsonc`. It has no public route
   and temporarily rejects mutations. `restoreSnapshot()` copies into the three
   isolated beta buckets, rejects conflicting immutable keys and backs up/CAS-replaces
   public pointers. Retarget only the copied public catalog/feed URLs to
   `https://beta.hugo.md/studio-photos`; keep frozen source bytes unchanged. Do not
   publish draft catalog changes as part of this URL adjustment.
4. Through an authenticated operator service binding, POST
   `{prefix,digest,expectedRevision}` to `/libraries/owner-beta/_migration/bootstrap`.
   The handler verifies the payload and required media, then atomically installs
   the catalog, photo descriptors and import receipt. It refuses a nonempty library
   or pending work. An identical retry returns the receipt without replacing edits.
5. Compare all paginated metadata/media descriptors, archive state, order, album
   credentials and original hashes. Restore the recorded canonical coordinator
   version to remove the bootstrap endpoint. Check public media, protected anonymous
   denial/share links, private previews and video ranges. Owner-session UI review
   remains separate from these operator checks.

Before bootstrap, rollback means restoring the recorded coordinator version and
leaving the snapshot/copied objects for diagnosis. Restore previous beta public
pointers from `rollback/public/` only after checking for newer publications.
Worker version rollback changes code, not Durable Object or R2 data. After bootstrap,
do not rerun the importer to overwrite edits or delete the library: freeze beta and
export any beta-only changes before a separately approved reset/reverse migration.

### Current beta import and recovery copies

Library `owner-beta` contains legacy revision 202: 83 items (two videos, 12 archived),
four protected albums (one unpublished), and all 83 BlurHashes including 39 backfills.
The source snapshot contains 616 objects / 636814926 bytes. Independent host and R2
tuple digests agree: `80097533d45c6fd4eea40ed5a0ebea33514eac978d296ae1ffff5fd23f7f1dee`.
The private R2 copy is `blog-emdash-beta-processor/migration-snapshots/20261208-r202/`;
the root-only host copy is `/root/studio-snapshots/20261208-r202` on Jegigrat, including
the stopped SQLite queue and original control specifications. Prepared payload SHA-256:
`86d2b0b1dc60d0448f8406bcbb92af0fdeecb541490f20a86735e01caee74313`.
The import changed an empty beta library at revision 10 to revision 202. Its normal
coordinator version is `cdcad4e4-eec1-4b74-818f-3ae935748612`; bootstrap code was removed.

The owner chose to leave the legacy Studio offline: replicas 0 and a Studio-only
ingress gate. Production gallery/login routing and source buckets were not changed.
Resuming Go also needs image recovery: GHCR returned 403, and kubelet deleted its
cached image during the pause at the disk-GC threshold. No image replacement or
credential rotation occurred. The canceled recovery build and exact source evidence
remain under `/root/studio-recovery/20261208-deb3a32`; restoring that writer after new
beta edits still requires the reconciliation described below.

## Before production cutover

- Provision separate private bindings, least-privilege signer credentials, owner
  Access policy, restricted R2 CORS, processor service wiring and observability.
  Keep originals and protected delivery inaccessible as public buckets.
- Implement and rehearse export and coordinated DO/R2 backups for ongoing writes.
  The canonical deployed Worker must not retain the temporary bootstrap route.
  Measure large-video/browser memory and catalog/history size limits; local tests
  are not a capacity guarantee. Review retention for failed originals and staging.
- Run the full import/comparison against a fresh frozen snapshot of the actual
  library. Preserve the gateway session secret if old sessions must survive;
  otherwise explicitly accept a forced login. Do not regenerate album credentials.
- Approve the final write freeze and switch exactly one owner API/writer. Preserve
  the current public domain/object URLs, reaction IDs and visitor gateway contract.
  Keep the old writer stopped; remove the old admin only after acceptance checks.

Before new writes, rollback can return to the frozen old writer and its matching
snapshot. **After any new writes, restarting Go against its stale catalog is not
safe**: first freeze the new writer and export/reconcile its catalog, accepted
work and objects. Remote reverse migration is not implemented here. Public cached
bytes and third-party copies cannot be revoked by restoring a database backup.
