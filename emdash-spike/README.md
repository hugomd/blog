# EmDash blog

Astro + EmDash 1.7.0 serves **https://hugo.md/** using the former beta Workers and storage. The beta hostname is retired. Local development uses **local** D1, R2 and session storage; use disposable sample text because the development sign-in shortcut grants demo-admin access. The deployed CMS uses Pocket ID mapped to the existing owner account, with EmDash enforcing sessions and permissions.

## Production reuses the existing stack

The December 10 cutover promoted beta in place, without copying data or renaming resources. The internal `blog-emdash-beta` names and `owner-beta` library remain; there is no separate beta testing site.

`npm run build:production --prefix emdash-spike` builds for `https://hugo.md` with Pocket ID, secure session cookies, no development photo fixtures and public indexing enabled. Private albums and iA Writer endpoints retain their no-index policy. Existing photo catalogs use the current site's delivery URLs without republishing pending edits or changing captions.

The frontend and coordinator `wrangler.production.jsonc` files target the **same Workers and resources** as their beta configs. The frontend's `hugo.md/*` Worker route runs in front of the existing proxied Pages DNS record, preserving the Hugo origin for routing rollback. The beta custom domain was detached. All Workers still disable workers.dev and preview URLs. Deploying either the beta or production config now changes the live stack; neither is a harmless preview.

| Component | What stays in place |
| --- | --- |
| Frontend `blog-emdash-beta` | Existing D1 bound as both `DB` and `REACTIONS`, session KV, CMS media R2, Pocket ID client, secrets and login rate-limit namespace |
| Photo coordinator | Existing Worker, `PhotoLibrary` namespace, `owner-beta` library, media buckets and backup bucket; only gallery/media origins change |
| Photo signer and processor | Existing deployed services and credentials; keep their `wrangler.signer.beta.jsonc` / `wrangler.beta.jsonc` configurations |
| Hugo renderer | Existing service, container and R2 render cache; keep `renderer/wrangler.jsonc` |

The native EmDash backup schedule remains 03:17 UTC and the coordinator gap backup remains 03:37 UTC. Gap backups continue under `beta/` in `blog-emdash-backups`, retaining their existing history. The existing `backup-beta.mjs` CLI and [recovery runbook](BACKUPS.md) still address these same resources after promotion. Treat those commands as production operations once traffic moves; the word “beta” no longer implies disposable data.

## Cutover checks passed; owner acceptance remains

Frontend version `7c0627b0-32c1-43a8-987d-f2e5bdd54a25` and coordinator version `5863495c-0d16-45f3-9cb3-0866e740d4f9` serve production. All non-variable resource/secret bindings and both backup schedules matched their pre-cutover settings. The existing Pocket ID client already accepted the production callback; no client or secret replacement was needed. Processor-bucket CORS and the iA Writer plugin origin now use `https://hugo.md`.

Beta editing was paused before the [fresh cutover backups](BACKUPS.md#december-10-cutover-backups). The published beta selection carried over unchanged: 32 photos and 25 likes, versus the former Hugo selection of 35 photos and 24 likes. No omitted photo was republished and no imported counter was added twice. The stopped Go Studio stayed stopped. Existing `photos.hugo.md` media and its legacy feed remain unchanged; new publications appear through `hugo.md/photos/` and its feed.

Ten live page/feed/catalog/discovery endpoints returned 200. English, French and photo feeds matched the pre-cutover published content after the origin/date changes; the public photo catalog and likes also matched. Three existing thumbnails matched the legacy media hashes. Checked responses contained no beta URLs, public pages/feeds were indexable, the production Pocket ID redirect used the correct callback, and the anonymous users API returned 401. Chromium rendered the homepage and loaded the photo grid; opening a photo displayed the viewer and its existing six-like count.

Complete a fresh owner sign-in, upload/publication and iA Writer acceptance on the owner's device. Browser cookies are host-scoped even though session storage is reused. Reconnect iA Writer using `https://hugo.md/ia-writer/`; its previous connections were preserved, but a native-client publishing test was not repeated. Runtime-secret recovery and a full rebuilt-site login remain outside these checks.

For subsequent releases, build with `build:production` and deploy `dist/server/wrangler.json`; the `dist` directory contains whichever frontend target was built last. Use the coordinator's production config if it changes. The signer, processor and renderer needed no cutover-specific redeploy.

## Routing rollback preserves newer data

The new route is `000628c3dd11497fa4fa2b16ed0cfb32` in zone `777d9e4d9041576f62c3bd6c8031a6a3`. Removing that exact `hugo.md/*` route returns requests to the retained Pages project `blog` through the unchanged `blog-cti.pages.dev` CNAME. Record and reconcile any post-cutover writes before returning writers to Hugo; routing rollback does not merge CMS changes or likes into the old site. Do not restore an old database over newer edits.

Returning the editor to beta also requires restoring its custom domain, iA Writer origin and processor-bucket CORS. The prior frontend version is `6a269769-1ff5-4c3f-a9d0-054f871269ce`; the prior coordinator is `a361d605-dcf0-4c82-96c8-cb9cd0a8714f`. Confirm routes and cron schedules separately from code rollback. Prior settings, deployment IDs, CORS, DNS, the D1 bookmark and verification receipts are private under `.wrangler/backups/cutover-20261210/` in the cutover orb. Obtain approval before rollback.

## Public blog caching

Blog HTML and English/French RSS opt into Astro's Cloudflare route cache for **24 hours**, without serving stale content during refreshes or errors. EmDash's native publication/unpublication and menu, widget, taxonomy and settings writes request purges for matching tags. All blog HTML carries the posts/pages collection tags, including archives and recent-post widgets. A failed purge or direct database write can leave old content visible until the TTL expires or a later purge succeeds. New Worker versions start with separate caches.

Blog HTML finishes rendering before response headers are committed, so nested layout/widget cache hints and rendering failures are accounted for. Cache misses and signed-in blog views therefore wait for the full HTML render; media still streams. Add new blog page route patterns to `src/route-cache.mjs` when extending the theme.

Only anonymous successful GET/HEAD responses opt in. Cookies, Authorization, signed-in users, preview/edit queries, errors and private responses disable this route cache. `Vary: Cookie, Authorization, Host` separates anonymous hits from requests needing authentication and host-specific URLs. Photo delivery, protected albums, admin and APIs remain outside this route cache; their existing cache policies are unchanged. Browsers revalidate HTML; RSS retains its existing one-hour browser/feed-reader freshness, which an edge purge cannot revoke.

Public `/photos` requests run through the existing photo handler before EmDash initializes its runtime or queries CMS tables. The gallery owns its publication checks, likes validation and delivery cache: catalog entries expire after 30 seconds and public image derivatives remain immutable. Anonymous, query-free public HTML also has a 30-second Worker cache, with an explicit expiry bound and `X-Photo-Cache: MISS/HIT`. Browser and outer-CDN headers remain `no-store` so another cache cannot extend that window. Requests with Cookie or Authorization headers, query strings, errors and protected albums bypass the HTML cache. Security headers are preserved. Protected albums under `/photos/private/`, Studio administration and all other routes retain the full CMS middleware pipeline.

Production version `41eda104-f957-4d6f-bba7-0974c5b14975` deployed this photo routing change on December 11. Public photo responses no longer carry CMS initialization timings; private-album responses still do. The catalog, likes, feed and homepage bodies matched the pre-deployment captures, anonymous admin access remained 401, and a nonexistent private album remained a no-store 404. Direct viewer links, next-photo navigation and closing worked in Chromium. All bindings, secret names and the backup schedule were preserved; the previous frontend version is `2b0dfbfc-8ae5-4f1c-8aa9-47bf1370755f`.

The routing change's live measurements did **not** demonstrate a speedup. Across five before and ten after navigations through SEA, median HTML first-byte time was 92 ms before and 98 ms after; largest-photo paint was 456 ms before and 490 ms after. A second five-load after batch alone measured 500 ms for largest-photo paint. Each navigation used a fresh Chromium session at 1280×720 and 2× density, without network throttling or CDN purges; these are orb measurements, not Melbourne device timings. An initial baseline was discarded because two LCP captures preceded the photo paint entry; both reported sides used the same corrected capture procedure. That version still fetched the catalog separately before discovering image URLs. The live catalog response advertises a one-day browser cache lifetime, despite the Worker's 30-second cache policy; deployment did not change that header.

Public photostream and individual-photo HTML embed the current published catalog already read for social metadata, along with the photo tiles. The server removes its redundant fetch preload and escapes the JSON so captions remain inert and survive URL translation unchanged. A small inline grid script lays out and reveals images before the gallery module downloads; the module reuses those nodes on the initial stream view. Retries and static legacy shells still fetch the catalog, and private albums still require their authenticated endpoint. Unpublished photos remain excluded, and curated album order is preserved.

The server-rendered grid and short HTML cache are local changes, not yet deployed. Local browser checks at 390, 800 and 1280 pixels showed images painted with the gallery module blocked, then the same image nodes and unchanged tile positions after it loaded. The Workers-runtime test verifies HTML MISS → HIT → expiry, publication changes, HEAD bodies and private/authenticated/query bypasses. Production paint timings for these changes remain unmeasured.

Production version `a5f341ec-a033-4dc4-a361-797f786fa8b6` deployed this catalog change on December 11, replacing `41eda104-f957-4d6f-bba7-0974c5b14975`. Five fresh-browser loads before and ten after, using the same SEA procedure, measured median first-image request at 225 → 210 ms, visible-image response completion at 572 → 486 ms, HTML first byte at 100 → 95 ms, and largest-photo paint at 452 → 494 ms. All ten after loads made zero catalog requests, down from one; **this does not demonstrate a paint-speed improvement**. The two after batches measured 520 and 480 ms median paint time; the first post-deployment navigation's 1,264 ms paint remains included. An interrupted baseline batch was discarded after browser startup failed. HTML's compressed body grew from 3,874 to 7,212 bytes, replacing the separate catalog response; the old preload already overlapped the script and stylesheet downloads.

Live checks confirmed that embedded photos/albums match the public API exactly, no fetch preload remains, and direct photo links, next-photo navigation and closing work without a catalog request. The catalog, likes, feed, homepage and anonymous access-control responses matched the before captures in both after batches. Local browser checks covered static fallback, empty galleries, malformed-data retry recovery, curated order and private authorization; regression tests also cover script-closing captions, publication freshness and protected-data exclusion. All production bindings, secret names and the daily backup schedule were preserved.

The adapter enables Workers Caching in the generated deployment config. Production version `00e1f453-b631-4bdc-9310-01a966a353a5` deployed these changes on December 10. Live checks through SEA observed anonymous HTML and both feeds transition from `MISS` to `HIT`; homepage first-byte time was 1,889 ms on the miss and 37–39 ms on two hits. Cookie, Authorization and preview/edit probes returned `BYPASS` with `private, no-store`. This is a small same-deployment cold/warm sample, not a general latency benchmark. Publication-triggered tag purges, global propagation and real owner-session editing still need a live acceptance check; no production content was changed to test them.

External theme/gallery CSS, fonts and JavaScript use build-generated SHA-256 URLs under `/assets/`, with `Cache-Control: public, max-age=31536000, immutable` from the generated `_headers`. Fonts are fingerprinted before rewriting and hashing CSS, so a font change also changes its referring stylesheet URL. The theme's main CSS stays inline, with hashed font references matching the font preloads; auxiliary CSS keeps its async loading and noscript fallback. Gallery JavaScript and Quicklink are served directly by Workers Static Assets. Stable legacy asset URLs remain available without immutable caching for older HTML. Astro continues to manage its own `/_astro/` assets. These rules do not change HTML, catalog or protected-media cache policies.

`/photos/` is the only gallery. The old `/studio-photos` route and its script variant are removed, without redirects. Delivery still translates historical URLs inside stored catalogs to `/photos` without changing stored publications or pending Studio edits.

Live checks verified every generated asset's SHA-256 and immutable header, zero transferred bytes for gallery CSS/JavaScript/font on a repeat Chromium visit, and 404 responses without redirects for the removed gallery paths. The homepage's post titles/links, photo catalog and likes matched the pre-deployment captures. The favicon deployment, all resource bindings and secret names, and the `17 3 * * *` CMS backup schedule were preserved. The prior frontend version is `1b38335b-8ea7-4e35-bb62-25ceb91b85be`; obtain approval before a code-only rollback.

## Run

Requires Node 22.12+, npm and the repository's pinned Hugo **0.111.3 extended** (`bin/hugo`, managed by Hermit). From the repository root:

```sh
npm ci
npm ci --prefix emdash-spike
npm run db:init --prefix emdash-spike
# Keep the private renderer running in a separate terminal:
node emdash-spike/renderer/server.mjs
# In the other terminal:
npm run dev --prefix emdash-spike -- --port 4321
```

The development sign-in shortcut initializes the schema and signs in a demo admin. Content now uses the native importer, because EmDash's seed API cannot preserve publication timestamps or import identity. After the first sign-in, stop the server, find its local SQLite file by the `ec_posts` table, and run `node emdash-spike/scripts/import-posts.mjs "$LOCAL_DB" --fixtures`, then `node emdash-spike/scripts/import-pages.mjs "$LOCAL_DB"`. Restart the server afterward. Existing imported entries are skipped, not overwritten. In an Amp orb use a supervised service instead of the last command:

```sh
amp orb service start hugo-renderer --command 'node emdash-spike/renderer/server.mjs' --port 4322
amp orb service start emdash-spike --command 'npm --prefix emdash-spike run dev -- --port $PORT' --port 4321 --portal
```

Use the EmDash portal URL it returns; do not expose the renderer. These services are not yet persisted in `.amp/services.yaml`. Restart the renderer after changing Hugo templates, configuration or repository content metadata, and rerun `prepare:fixtures` after CSS changes.

## What to try

- `/`: ten existing English/French posts plus two embed laboratories, backed by EmDash. URLs retain `/post/<slug>/` and `/fr/post/<slug>/`.
- `/_emdash/admin/content/posts`: edit the **Hugo Markdown** block or the **Static social quote** block. EmDash saves changes privately; use **Publish changes** to update the public page. Posts enable drafts, revisions and preview.
- `/post/shortcode-parity/`: all ten shortcodes, including multi-paragraph sidenotes, Chroma line numbers/anchors/highlight ranges, real social embeds, images, gist and the original gallery. On narrow screens, toggle sidenotes by click, Enter or Space.
- `/post/emdash-embed-lab/`: a smaller source-editing example plus a native structured static quote block.
- `/photos/`: the existing gallery HTML, CSS and JavaScript, generated from this repository. Try albums, viewer, next/previous, zoom, browser history, deep links and likes.
- `/_emdash/admin/plugins/ia-writer/connections`: native iA Writer setup, app approval and revocable draft-only keys. Configure its settings before using the HTTPS identity `/ia-writer/`. The plugin creates private CMS drafts without the old bridge or publishing database. See [setup, routing and recovery](src/ia-writer/README.md).

The owner confirmed that the native iA Writer plugin works on beta. The device and exact scenarios were not recorded, so this does not establish every login, retry or publication scenario on every device. The automated suite separately performs its HTTP draft-capture and explicit CMS publication flow. Amp portals can require authentication that a native client's HTTP requests cannot supply; use beta for device acceptance.

## Site routes deployed to beta

The route-completion changes are deployed to beta as Worker `0838c1ee-5aa1-4425-b89f-280545bf8c9f`. `import-pages.mjs` imports six public documents into a native **Pages** collection: About, Now, Friends, Reading and both previous Now updates. It preserves their Markdown, dates and paths, supports private edits and explicit publication, and skips prior imports after edits, renames, unpublication or trash. It does not reimport posts, change the owner’s prose or import unpublished drafts. The CLI remains local-only; run it against an existing local database with the server stopped.

The approved December 8 beta import used a fresh SQL export and Time Travel bookmark, a restored SQLite rehearsal and a guarded 34-statement D1 batch. The six pages matched the rehearsal; existing posts, private drafts, revisions and unrelated tables remained unchanged. The private backup and plan are in `emdash-spike/.wrangler/backups/pages-release-20261208/` in the release orb. The plan receipt is `dc712ca2eca358812eb508da34ceb7db03b3c88be12622d3e35cafaca7a83fc0` in `hugo_d1_site_runs`; retrying it reports already applied. The pre-release Worker was `c8d2ed38-d27a-4f61-afea-a7539cbc0256`. These are local recovery files, not recurring off-orb backups. Do not restore the bookmark over newer edits; preserve and reconcile subsequent data first.

`/archive/` and `/tags/<slug>/` read published posts, grouped by their displayed year/month. French archives and tag links use `/fr/`, including the same default-language term fallback as post pages. Missing-tag status is set before page streaming. `/index.xml` and `/fr/index.xml` render the complete published Portable Text through the same components as post pages, including Hugo shortcodes, covers and static quotes. Feed links and image URLs are absolute; gallery images do not require lazy-loading JavaScript. A rendering error fails the feed rather than omitting an item. Deployed feeds contain the latest 20 English posts and the one French post. The native sitemap includes six Pages and 50 posts; encoded nested-page links redirect to their original slash-separated URLs.

The RSS revision follows [EmDash 1.7's blog starter feed](https://github.com/emdash-cms/emdash/blob/f01edae9d63ea0a86d4906601223c9fd222ed561/templates/blog-cloudflare/src/pages/rss.xml.ts): the latest 20 posts per locale, native publication dates, `lastBuildDate`, and `public, max-age=3600`. EmDash ships a template route, not a core RSS endpoint or a full-text toggle. Our full-text extension retains Portable Text/Hugo rendering in each item's description, the existing `/index.xml` URLs and GUIDs, and localized site identity. Capture provenance is read once for the selected entries instead of once per article. Readers may retain a published feed for one hour, including after edits or unpublication; EmDash middleware keeps authenticated edit-mode/draft responses private and uncached.

Beta Worker `0325997c-8d3b-4f44-b398-8d5cf5726b61` deployed this feed on December 9. Five sequential requests before and after deployment measured median first-byte time falling from 12.065 s to 2.165 s (82%); this combines the 49-to-20 item limit with batched provenance reads, not a same-item-count benchmark. Warm responses report three database queries instead of 51. No CDN cache hit was observed, so these timings do not claim edge-cache acceleration. All retained English/French item XML, including full HTML, dates, links and GUIDs, matched the prior feed exactly. Photo catalogs/feeds remained byte-identical, and representative pages returned complete HTML. The CMS backup schedule remains `17 3 * * *`; bindings and secrets were preserved. Production and the stopped Go Studio were untouched. Code-only rollback is the prior frontend version `08c81e42-3061-4065-934c-67555a000ca2`; no database restore is required. Obtain approval before a rollback. Source changes remain uncommitted/unpushed.

Header/footer links to migrated destinations now stay on the current site. Existing CMS menu records, labels, ordering and unrelated external links remain unchanged. Automatic summaries remain out of scope: homepage cards use authored descriptions or only their title/date/cover and read-more link.

### Openring

Open **Openring** at `/_emdash/admin/plugins/openring/feeds` with plugin management permission. The editor starts with the 13 Hugo sources. Enter up to 24 public RSS or Atom URLs, one per line. **Save and refresh** fetches them immediately. Clearing the list hides the section. The existing Worker trigger at 03:17 UTC runs the daily EmDash refresh; no additional trigger is needed.

English and French posts show the five newest articles, one per feed, from plugin storage. Requests and builds never fetch feeds. Until the first successful refresh the section stays hidden. Failed feeds keep their previous article and appear in the editor; removing a feed drops its cached article. Each feed has an eight-second timeout and a 2 MiB limit.

No public search interface existed in the Hugo theme. EmDash's search widget remains unsupported here: its stock extractor does not index the custom Hugo Markdown blocks. Enabling that widget without a Markdown-aware indexing solution would produce incomplete results. The beta `/photos/` switch is deployed, as described below. Search, final owner acceptance and production cutover remain separate work.

## Backups and restore rehearsal

The promoted stack uses native EmDash daily content archives with seven-file retention and D1 Time Travel for complete CMS recovery. Native JSON archives have no built-in restore command. A nightly job in the existing Photo Studio coordinator covers the missing Studio database and four media buckets, retaining versioned copies in private R2 without restic or GitHub Actions. The [backup runbook](BACKUPS.md) records schedules, exclusions, download/restore commands and rehearsal evidence. Remote data restoration and Time Travel passed on disposable resources; full login recovery and independent missed-run alerts remain unverified or unconfigured. The rehearsal did not change production or restart the stopped Go Studio.

## Checks

```sh
npm test
npm test --prefix emdash-spike
npm run test:integration --prefix emdash-spike
npm run build --prefix emdash-spike
```

The unit suite compares all 50 published posts plus two other public shortcode pages with an independent whole-site Hugo build, normalizing only asset URLs. It also exercises all ten names with a parameter-rich fixture and checks resource delivery, cache invalidation and visible failures. Social test snapshots in `test/fixtures/social.json` were retrieved from public Twitter syndication and soykaf.org APIs on 2026-12-07; tests run offline against those responses.

The integration suite requires both services and initialized local databases. It intentionally targets loopback only. It checks exact imported block source, locale routes, unauthenticated rejection, authorization-code replay, draft isolation, duplicate capture after slug changes, explicit publication, private revisions, stale-write conflicts, unpublication, gallery routes and local likes. It creates disposable captured drafts and increments a fixture like. Restore the fixture seed in a fresh local database if you have edited its source. Stop the dev server before building to avoid Vite output contention.

## Full published-post import rehearsal

The development site's twelve fixtures remain separate from the complete import. To import all 50 published posts into a standalone **local SQLite database**, including the English/French translation group:

```sh
npm run prepare:fixtures --prefix emdash-spike
node emdash-spike/scripts/import-posts.mjs .amp/in/orb-backup/emdash-beta-import/database.sqlite
```

This imports directly into the final native schema. Titles, slugs, dates, status, translations and tags use CMS controls; description, cover/caption, TOC, sequence, tag display order and additional social images use named fields. Aliases become native redirects and the primary social image uses native SEO. The exact Markdown body remains editable. Source files stay in Git; the internal `hugo_imports` table holds only identity and original date-offset provenance. Drafts and laboratory fixtures are excluded. Reimports skip existing entries even after rename, edits, unpublication or trash. Conflicting unrelated slugs fail. Pass `--media-report report.json` when importing into a database containing the staged Media records to link covers by content hash; without it, source cover URLs remain external images.

`test/import.test.mjs` checks source preservation for every imported post, live revisions, translation grouping, rename/edit/unpublish followed by reimport, and restoration of every SQLite table from a full database backup. This test is a local recovery rehearsal. The standalone database is not wired to the development server, and the CLI does not import into remote D1.

## Native body conversion (deployed to beta)

`scripts/content-d1.mjs prepare <baseline.sqlite> <new-working.sqlite> <new-plan.json>` rehearses the conversion on a new SQLite copy and creates a checksummed, guarded beta D1 plan. It converts the current stored body and every revision independently for entries in `hugo_imports`, including the six Pages. It preserves draft/live pointers, publication status, dates, slugs, translations and unrelated records. The original database remains the rollback archive. Rerunning on converted content does nothing. The original importers intentionally still ingest Hugo source; run this conversion after importing new source documents.

Paragraphs, headings, emphasis, links, simple nested lists, images, ordinary code and video iframes become native editor blocks. Heading identities retain old fragment links and the site builds the TOC from native headings. Code highlighting still uses Chroma, batched once per body rather than once per code block. Images with generated renderer URLs must match ready CMS media by content hash; the tool stops on missing assets rather than persisting disposable renderer URLs.

The **100 Days To Offload** notice and **GitHub Gist** have dedicated custom block forms. The notice's post number is now body content. EmDash 1.7's plugin API exposes standalone blocks with Block Kit fields, but no inline-extension hook or nested rich-text field. Inline sidenote paragraphs, footnotes, complex lists, styled media, rich captions and special code-highlight options therefore remain explicitly labelled **Imported HTML fragment** blocks. This is partial native editing within every document, not a claim that every element has a visual editor. These fragments retain the existing trusted-author rendering boundary. Capture content keeps its sanitization and provenance rules.

Beta received the conversion on December 9 with plan `8143ff5a073cba545a5ae7adea9c5dd4e4e953b7a51f8558e224f8b20203de2b` and frontend Worker `25c2b375-504c-4551-ab1d-088b1601f15a`. The fresh backup contained 53 posts, six Pages and 100 revisions; only the 50 imported posts, six imported Pages and their 100 revisions changed. The three unrelated posts stayed unchanged. All 83 original application tables matched the fresh local rehearsal after application, with the migration receipt added separately.

A binding-free maintenance Worker froze beta before the D1 export and Time Travel bookmark. EmDash's native backup generator produced `backups/emdash-backup-2026-12-09T11-55-51-dd44339e.json` in the existing private CMS storage, verified by readback without pruning older archives. Protected exports, the bookmark and the plan are in `.wrangler/backups/native-release-20261209/` in the deployment orb. A temporary read-only frontend kept editing paused during validation. All 56 published bodies matched the live pre-conversion baseline for visible text, code, links, heading IDs and image references; both full-text feeds, 20 managed image byte hashes and three photo catalog/feed controls also matched. Native media-usage repair completed for all 53 posts and six Pages. Desktop and narrow Chromium checks confirmed seven TOC targets and no horizontal overflow. Editor/custom-field saves and draft isolation were verified locally; live owner-session editing was not repeated.

Beta editing has reopened with its original bindings, secret names, variables and daily backup schedule. Production remains unchanged. The prior Worker is `584217a3-860c-4dd6-b765-8759fac8fe8b`; it does not support converted bodies, so a code-only rollback is insufficient. Do not restore the pre-conversion database over subsequent author edits: freeze again, preserve newer data and plan a forward repair or reconciled restoration first.

Before applying remotely, obtain approval, freeze CMS writers, take fresh native/D1 backups and a Time Travel bookmark, prepare a new plan, and deploy the matching frontend components to **beta only**. With the same binding-only beta config used by earlier migrations, `content-d1.mjs check <plan.json> <beta-config.json>` is read-only; `apply` submits one atomic batch with in-batch stale-state guards and a retry receipt. Keep writers frozen through validation, and rebuild EmDash's media-usage index after the direct content updates. Do not restore the baseline over later owner edits. Recheck owner editing, published bodies, TOCs and feeds before unfreezing. Production cutover requires separate approval.

## Blog images in the Media library

Stage the published posts' inline images, covers and social-preview images locally:

```sh
npm test --prefix emdash-spike
node emdash-spike/scripts/import-blog-media.mjs .amp/in/orb-backup/blog-media-import
```

The importer reads the independent Hugo render created by the tests, so code examples are not mistaken for images. It excludes drafts, photostream content and images inside social embeds. It preserves original bytes (including animated GIFs), dimensions, existing alt text and figure captions, and prefixes filenames with the post slug for discovery. EmDash's content-hash format prevents duplicates; reruns preserve edited library metadata. The staging directory contains native EmDash media rows, object files, an insert-only `insert-media.sql` and a source-to-media mapping/report. Source failures are reported explicitly, including redirects rather than downloading a homepage as an image.

Remote import is a separate, authorized data operation: target only `MEDIA` and `DB` in `wrangler.beta.jsonc`, upload each planned object with its MIME type, read it back and compare its hash, then apply the insert-only SQL. Inspect the destination's existing records first; never overwrite existing objects or unfinished uploads. No schema changes or Worker deployment are needed. Check registered records and repeatability afterward. The import does not alter post Markdown, publication state or existing asset URLs; the library copies are available for reuse, but legacy Markdown references are not native EmDash media-usage references.

The **25 available images are imported into the deployed Media library**. Every R2 object was read back byte-for-byte, all 25 ready records matched the staged metadata, repeated SQL added no duplicates, and the post records remained unchanged. There are **8 unavailable historical screenshot URLs** across `monash-ninja`, `roll-your-own-screenshot-service-with-s3` and `the-perfect-weechat-setup-2`. Those `i.hugo.sx` URLs redirect to the homepage and have no matching repository files. Recovering them requires another source; the importer does not fabricate replacements or modify those posts.

## Native post metadata

Native `tag` terms and optional `featured_image`, `cover_caption` (Markdown), `toc` and `sequence` fields are deployed to beta. Covers use EmDash's `Image` inside the original figure markup; captions and TOC use the pinned Hugo renderer. `/post-cover/<media-id>` serves only ready images referenced by a published, non-trashed post, with no caching so unpublishing revokes that route. Tags retain Hugo's labels, URL slugs and display order. The deployed beta uses locale-aware tag archives on the current site. Native removals are authoritative.

The schema seed describes new installations; **it does not migrate an existing collection**. `scripts/migrate-metadata.mjs` explicitly expands an initialized schema and independently migrates the live columns and staged draft, appending revisions without publishing prose or modifying old snapshots. It reuses ready Media records by content hash from the importer report, never hard-coded IDs. Missing covers or incompatible schema abort the operation. Existing native values and assigned terms win. Migration receipts prevent retries from resurrecting removed tags or other metadata.

**Translation tags:** the first migration merges the tags from all locales into a deduplicated shared set, matching EmDash 1.7's translation-group assignments and default-language term fallback. Both versions of `this-blog-is-decentralised` therefore display `100DaysToOffload`, even though the original French post had no tags. Original frontmatter and translation grouping stay unchanged. Subsequent native tag edits apply to both languages; existing assignments and cleared migrated groups are preserved on retries. This intentional display difference is no longer a full-site migration blocker.

New installations need only the native importer, not the historical backfills. To use ready Media covers in the local fixture site, stop its server, load the staged `insert-media.sql` into its local DB and upload the objects into its local R2 bucket, then import fixtures:

```sh
node emdash-spike/scripts/import-posts.mjs "$LOCAL_DB" --fixtures --media-report "$MEDIA_REPORT"
```

Use `wrangler d1 execute DB --local --config wrangler.jsonc --file …` and `wrangler r2 object put emdash-local-media/<storageKey> --local --config wrangler.jsonc --file … --content-type …` from this directory. Do not replace an existing development database with a fresh import: that would discard its sessions and edits. Existing legacy databases need the cleanup below. The integration suite expects twelve fixtures and local cover objects.

**Restoring an old revision:** the final cleanup converts every historical snapshot independently, including explicit null/false values, before dropping the old columns. Restores therefore replace newer metadata correctly and remain editable without a compatibility guard. Body/cover/TOC changes remain drafts until published. Tags, publication dates, slug/status, SEO and redirects follow EmDash's live-metadata semantics rather than body-revision semantics.

### Final cleanup is deployed to beta

`scripts/finalize-metadata.mjs` removes `legacy_source`, `legacy_metadata`, `source_key` and `date` from both the schema and every post revision. It retains live and draft heads, revision IDs, authors, times, prose, translations and publication state. Internal source identity and original offset dates move to `hugo_imports`; tag ordering and extra social images become named fields; aliases and primary social images use native redirects/SEO. Existing SEO records, including intentional clears, remain authoritative. Unknown frontmatter, missing revisions, unmigrated publication dates or conflicting redirects abort instead of silently dropping information.

Beta applied the cleanup on December 8 with plan `c71567b76a299abf5dcd22073fd7dbab9ead497b6522cc613a3e680422f03a15`, followed by Worker `c8d2ed38-d27a-4f61-afea-a7539cbc0256`. A binding-free maintenance Worker stopped public writes before the fresh export and Time Travel bookmark. The 234-statement batch preserved all 50 posts and 100 revisions, migrated one alias and two SEO images, and removed the four legacy columns. All 82 application tables matched the rehearsal, apart from the migration receipt and database-clock timestamps on newly created fields/SEO records. The prior application version is `c1090b0a-6fa8-458e-a9b5-7fa58bf38bff`; the private export, bookmark and rehearsal are in `.wrangler/backups/ia-writer-20261208/` in the deployment orb. These local backups are not recurring off-orb backups. Writes have reopened: do not restore that bookmark without first preserving and reconciling newer data.

Rehearse against an untouched backup with the earlier metadata and publication backfills already applied. The baseline is the lossless archive of original imports and revisions; retain it securely outside the editable CMS. From `emdash-spike/`:

```sh
node scripts/metadata-d1.mjs prepare-finalize "$BASELINE_SQLITE" "$NEW_WORKING_SQLITE" "$MEDIA_REPORT" "$NEW_PLAN_JSON"
```

The working database contains the cleanup; the baseline is opened read-only. The plan uses the same guarded, atomic D1 executor described below. It must be generated from a **fresh frozen beta export**, not an old rehearsal. Before a remote application, obtain approval for the write freeze, D1 column deletion and matching Worker deployment; save a fresh SQL export, Time Travel bookmark and the previous Worker version. Stop every writer, including admin, publishing, reactions and scheduled jobs, and verify the freeze. Review the plan, run `check`, then `apply`; deploy the matching application while beta stays offline. Compare all application tables with the rehearsal, test representative posts, resources, redirects and the editor, then reopen writes. Do not run old importers/backfills after cleanup.

If the batch fails, D1 rolls the whole batch back. If the response is lost, retry the same plan: its receipt prevents replay. If post-apply validation fails before reopening writes, keep beta offline, restore the fresh pre-cleanup Time Travel bookmark and previous Worker, then verify both before reopening. A Worker rollback alone cannot restore dropped columns. After writes reopen, a whole-database restore could lose newer posts, photos, sessions or likes; freeze again and reconcile them first. Remote Time Travel restoration is not rehearsed by the local tests. For local rollback, stop the app and restore the untouched SQLite backup. Never publish backup exports or plans: they may contain private drafts.

**Publication semantics:** tags are immediately live, unlike cover/caption/TOC/sequence drafts. The native iA Writer plugin creates tags and TOC values on its private draft; it rejects supplied covers. Select a cover from the Media library in EmDash after capture.

The SQLite backfill uses a real transaction. For D1, `scripts/metadata-d1.mjs` rehearses that same migrator on a **new local copy of a fresh export**, capturing only allowlisted metadata writes with bound parameters. It applies those writes **in place, in one atomic D1 batch**—no database clone, post reimport, binding swap or multi-batch restore. Schema/data guards run inside the batch, so stale plans abort without overwriting edits. A completion receipt makes retrying the same plan safe after a lost response, even if later native edits exist.

From `emdash-spike/`, with protected absolute paths (the baseline/plan can contain private content):

```sh
node scripts/metadata-d1.mjs prepare "$BASELINE_SQLITE" "$NEW_WORKING_SQLITE" "$MEDIA_REPORT" "$NEW_PLAN_JSON"
# Read-only remote preflight; requires the binding-only config in the runbook.
node scripts/metadata-d1.mjs check "$NEW_PLAN_JSON" "$MIGRATION_CONFIG"
# Remote write: only during the approved, verified beta write freeze.
node scripts/metadata-d1.mjs apply "$NEW_PLAN_JSON" "$MIGRATION_CONFIG"
```

The [D1 migration and rollback procedure](https://ampcode.com/artifacts/d1-metadata-migration-21a2df9a-e7ef-4f67-867a-7511f1e9417b) records the **approved beta execution on 2026-12-07**. A temporary binding-free 503 Worker took beta offline; deployed schedules were empty. A fresh export and Time Travel bookmark preceded the 306-statement batch. All 78 application tables matched the reviewed local rehearsal afterward, including unchanged original post data, old revisions and likes. Beta reopened with the metadata-aware app and updated renderer; both D1 bindings still use the original database. The application has no permanent maintenance gate. Time Travel restores the whole D1, including likes/auth state: never restore the old bookmark blindly now that writes have reopened. Remote Time Travel restoration and recurring independent backups remain untested/unconfigured. Native Media usage indexing cannot detect old image URLs inside Hugo Markdown, and this offline metadata writer does not rebuild that index; do not use it to authorize media deletion.

Checks: the full 50-post rehearsal covers 33 tags, 57 shared assignments, five covers, matching English/French tag resolution, independent unpublished metadata/prose, rename/unpublish/trash, intentional clears, complete rollback, retries and old-revision compatibility. A translation regression also covers distinct tags from each language, deduplication of overlapping tags and shared removals surviving retries. HTTP integration covers native-only creation, original cover bytes, caption Markdown, matching TOC anchors, sequence edits, immediately-live tags, draft isolation and actual admin restore. Deployed checks confirm all 50 rendered bodies match the repository's Hugo reference, five cover images match their original bytes, both translation tags resolve, and the 35-photo catalog/deep links/album and 15 like counters remain intact. CMS Access protection and production `hugo.md` remain unchanged. The fixture-writing iA/admin integration tests run locally only.

`test/metadata-d1.test.mjs` runs the 50-post migration against disposable **workerd D1**, including a private draft and unrelated likes. It verifies rejection of a concurrent edit between preflight and batch, rollback after a late constraint failure, all application-table data against the SQLite rehearsal (new database-clock timestamps must instead match apply time), foreign keys and retries preserving subsequent edits. This is not a remote D1 or Time Travel restore test.

## Native timestamps, navigation and widgets

This slice is deployed to the isolated beta and migrated locally. Post detail pages, pagination and recent-post widgets use EmDash's `publishedAt`. Imported posts keep their original calendar day while that instant is unchanged; new or re-dated posts use the CMS site timezone (initialized to Melbourne). iA captures retain their supplied date without becoming public. Publication-date edits are immediately live; republishing or restoring a body revision does not reset them. `created_at`, `updated_at`, body drafts, revision history and publication status are not rewritten by the backfill. Final cleanup removed the old custom `date` field: use the editor's native publication-date control. Original imported date offsets remain in `hugo_imports`.

Under **Navigation**, `primary` and `footer` have separate English/French menus. The theme keeps the existing four/three-item header limits and special CC, obfuscated-email and Lightning footer controls. Ordinary footer links are CMS-owned. Content references resolve through EmDash, including French paths. The deployed beta localizes migrated destinations without changing saved menu records. A missing menu falls back to the original shell, but an intentionally empty menu stays empty.

Under **Widgets**, the **Below content** area renders rich content, localized menus and recent posts using the existing blog typography. It starts empty, without adding a sidebar or changing the default layout. Recent posts use this theme's locale-aware permalinks (not the generic `urlTemplate` setting), count (1–20), optional dates and cover thumbnails. Widget content/titles are shared across languages; menu and post queries use the page language. Other built-in components (search, archives, categories and tags) are not wired up and display an explicit unsupported message. Openring and the photostream's independent gallery layout are unchanged.

After fixture initialization and the metadata migration, stop the dev server and back up its existing local SQLite file. Then run from the repository root, using the file identified by its `ec_posts` table:

```sh
npm run prepare:fixtures --prefix emdash-spike
node emdash-spike/scripts/migrate-site.mjs "$LOCAL_DB"
# Review the before/after timestamps, then apply locally:
node emdash-spike/scripts/migrate-site.mjs "$LOCAL_DB" --apply
```

The first application takes each imported entry's **current live custom `date`** as authoritative, not the source archive or staged draft date; review any pre-existing native publication-date edits in the dry run before applying. It changes only the native timestamp/version and collection date configuration, and initializes missing settings, menus and the widget area. A transaction rolls back failures; per-entry receipts preserve subsequent native timestamp edits on retry. Existing menus and areas—including deliberately cleared ones—are never reseeded. This separate initialization is required because EmDash's seed API replaces menu/widget contents even with `onConflict: 'skip'`.

For a local rollback, stop the server and restore the pre-operation SQLite backup before reopening it; this discards any later local writes. **Do not run this SQLite script against remote D1 or reuse the previous metadata migration plan.** `scripts/site-d1.mjs` captures this migrator's allowlisted writes on a new copy of a fresh export, then applies them as one guarded D1 batch. Its `prepare <baseline.sqlite> <new-working.sqlite> <new-plan.json>` and `check|apply <plan.json> <binding-only-config.json>` commands target only the isolated beta database. Tests cover every application table, all 50 timestamps, staged prose, existing empty menus/settings, concurrent writes, late batch failure and retry after subsequent owner edits.

The December 8 rollout froze beta behind a binding-free 503 Worker (retaining only its session secret), verified that no schedules were configured, and saved a fresh SQL export and Time Travel bookmark. The 119-statement site patch changed the 50 native publication dates, initialized four localized menus and an empty footer widget area, and preserved the posts' other columns and revisions. All 80 application tables matched the reviewed SQLite rehearsal; only a newly created widget area's database-clock timestamp differed. Evidence and protected exports live in `.amp/in/orb-backup/beta-release-20261208/`. Restoring the export locally matched every table; remote Time Travel restoration remains untested.

For a failed rollout, keep beta frozen, inspect the `hugo_d1_site_runs` receipt to resolve an uncertain batch result, and retain an export of the failed state. Before reopening writes, restore that run's **fresh** Time Travel bookmark and redeploy its recorded prior Worker version together. The December 8 pre-rollout Worker was `efc4d27b-25eb-4354-aa2f-1dbb7540852e`; the released Worker is `d5f082d2-0509-49ed-a100-ea64c270c5da`. Once writes reopen, do not restore that old bookmark: it would discard later posts, likes and authentication state. Take a new backup and review a forward repair instead. Do not touch production or rerun the initial import.

## Deployed beta

The beta deployment contains all **50 imported published posts**, including the French translation, native body blocks with labelled compatibility fragments, native metadata and published revisions. Original Markdown and front matter remain in Git and the private migration backups. Repository drafts and local laboratory posts were not imported; posts authored directly in the CMS remain separate. `wrangler.beta.jsonc` identifies its isolated D1, R2, session KV and private renderer binding. Pocket ID signs into the existing administrator account; it cannot create accounts. Signed-out admin navigation redirects to EmDash's login page and protected APIs reject anonymous requests. Cloudflare Access no longer adds a second login requirement.

Public pages use the original blog title, header/menu classes, footer partial, theme CSS and fonts, without beta or EmDash branding. Homepage titles use the original post-card markup so title links and ordinary content links receive their distinct theme styles. The homepage uses the configured four-post page size (`?page=2` for older posts), renders authored descriptions through Hugo, and preserves the original calendar date. Automatic body-derived summaries are out of scope; native covers are deployed. About, Archive, Now, Friends and RSS resolve on beta. CMS access remains at `/_emdash/admin`; removing public CMS navigation does not change access controls or the no-index response header.

The private renderer Worker runs the pinned Hugo engine in a Cloudflare Container. Its R2 cache stores all rendered assets before committing the HTML cache entry, so published asset delivery does not depend on container lifetime. Image/template revisions use distinct container identities. The renderer has no public route, workers.dev endpoint or preview URL. There is no GitHub write credential or automatic publication back to the original site.

Deploy an intentional beta update from this directory, with an authenticated Wrangler session and Docker available:

```sh
# Only needed when changing renderer code, templates or its bundled inputs:
node scripts/prepare-renderer.mjs
./node_modules/.bin/wrangler deploy --config renderer/wrangler.jsonc
# Build and deploy the beta CMS/frontend, not the local-development config:
EMDASH_BETA=1 EMDASH_POCKET_ID=1 npm run build
./node_modules/.bin/wrangler deploy --config dist/server/wrangler.json
```

The initial remote import was verified column-for-column against the local import, including all 50 posts and published revisions. A remote D1 SQL export was restored into local SQLite, with identical post/revision rows and passing integrity/foreign-key checks. **This does not prove a remote Time Travel restore, and recurring independent backups are not configured.** Do not rerun the initial schema import over a populated beta database. A production migration needs a repeatable, reviewed import and backup/restore procedure.

After `npm test`, run `node scripts/compare-beta.mjs` from this directory to compare every deployed post against both independent repository Hugo output and live `hugo.md`. It writes `generated/beta-comparison.json`. The deployed comparison found **50/50 complete responses and repository-body matches**, **47/50 live text matches**, **31/50 live body DOM matches**, and **zero failed checked body images**. Two text differences are tweet display names from different public API snapshots; one is a missing table of contents. Full page layout still differs, including covers and tags. These counts are body checks, not a claim of full-site 1:1 parity.

Inspection of the other 16 body mismatches found class/style whitespace and minification, SVG path minification, HTTP-to-HTTPS link rewriting, transformed gist script types on the live site, and one relocated image URL. The strict comparison retains these differences rather than silently treating them as equivalent; matching text alone does not verify embed behavior or visual parity.

The live site's existing redirect rule sends requests whose User-Agent contains `curl` to `/about.json`. This is not a live-site outage. Comparison requests use `EmDashMigrationCheck/1.0`; do not modify production redirect rules for migration testing.

## Pocket ID sign-in — deployed

`EMDASH_POCKET_ID=1` opts into a native EmDash login provider for `https://auth.ii.md`. Beta version `c1090b0a-6fa8-458e-a9b5-7fa58bf38bff` enables it. The owner confirmed real sign-in before the Cloudflare Access gate was bypassed. The flag is not enabled by default, so subsequent builds must retain it. Pocket ID authenticates the owner and EmDash manages the session and permissions. No content migration or auth schema migration is required. Existing native login methods remain available; adding this provider does not create a passkey or enable self-signup.

Create a **confidential** OIDC client in Pocket ID with this exact callback, and restrict client access to the owner's group:

```text
https://beta.hugo.md/_emdash/api/auth/pocket-id/callback
```

Configure `POCKET_ID_CLIENT_ID`, the secret `POCKET_ID_CLIENT_SECRET`, and `POCKET_ID_OWNER_SUBJECT` (the owner's immutable Pocket ID user ID). Keep the secret out of Git and chat. The verified subject maps only to the existing enabled administrator identified by `PHOTO_STUDIO_OWNER_EMAIL`, currently `cloudflare@hu.md`; the Pocket ID email need not match. The provider cannot create accounts or change roles. Missing settings fail closed.

The authorization-code flow uses S256 PKCE, nonce, a browser-only Secure/HttpOnly cookie and an atomically consumed ten-minute database challenge. `oauth4webapi` validates issuer, audience, expiry and nonce; ID-token signatures are checked against the issuer's JWKS. Callback URLs come from the configured HTTPS site URL, never the incoming Host header. Login rotates the EmDash session; Pocket ID builds limit sessions to eight hours. Logout ends the EmDash session, not the Pocket ID SSO session. Disabling a user in EmDash blocks existing sessions; disabling them only in Pocket ID does not immediately revoke an already-issued EmDash session. No access/refresh tokens are retained.

Beta version `6a269769-1ff5-4c3f-a9d0-054f871269ce` deploys the native `POCKET_ID_LOGIN_LIMITER` binding with a threshold of ten login starts per IP per minute. Both Wrangler configs declare it. Cloudflare applies approximate limits separately per location; this is not a strict global quota. The handler uses Astro's adapter-provided client address and checks the limit before issuer discovery or challenge writes. Rejected starts return an uncached 429 with `Retry-After: 60`; a missing client address or unavailable limiter returns 503 rather than bypassing throttling. Callbacks remain protected by their single-use challenge and can finish after the start budget is exhausted. Callback cookie deletion includes `Secure`, as required for the `__Host-` prefix. Deploy the binding and handler together; no database migration is needed.

The deployed smoke check admitted eleven starts before returning 429, consistent with Cloudflare's approximate enforcement. A cancelled flow still consumed its challenge and emitted the secure cookie-deletion header while new starts were throttled; replay returned 401. Public homepage, photos and RSS returned 200, and the anonymous users API returned 401. All fourteen existing bindings, including both secrets, were retained, as was the daily backup schedule. The release did not repeat an authenticated owner login or change production.

Build subsequent releases with **both** `EMDASH_BETA=1 EMDASH_POCKET_ID=1`. The beta Access application `cf0bbf5d-f9c9-4f33-aa6c-15161e78bada` is retained for rollback. Its app-specific policy `5b1823f7-b68d-45cc-8445-f3b7b36d7776` now uses `decision: bypass`, `include: [{ everyone: {} }]`, empty `exclude`/`require`, precedence 1, and the name `EmDash handles authentication`. To roll back, first restore that policy to `decision: allow`, `include: [{ email: { email: "cloudflare@hu.md" } }]` and name `Beta owner only`, retaining the empty exclusions/requirements and precedence. Verify the gate before deploying Access-only version `d5f082d2-0509-49ed-a100-ea64c270c5da`. Do not restore D1 to roll back this login change.

The local tests use real signed OIDC tokens from a synthetic issuer, SQLite, and EmDash's production auth/logout middleware. They cover copied callbacks, state expiry/replay, concurrent callbacks, invalid signatures/claims, owner mapping, disabled accounts and session rotation. Beta has the client ID, pinned owner subject and encrypted client secret configured; the existing album secret is preserved. The owner confirmed real sign-in with Pocket ID. After bypassing Access, a fresh browser rendered the Pocket ID option, signed-out content and Photo Studio read/write requests returned 401, development bypass endpoints returned 403, an invalid Pocket ID callback returned 401, and login initiation redirected directly to `auth.ii.md` with S256 PKCE and a Secure/HttpOnly browser binding. A fresh owner login/logout after the gate change and wrong-account rejection against the real issuer have not been independently verified.

## Native Photo Studio

The native plugin at `/_emdash/admin/plugins/photo-studio/library` now provides the library, photostream, albums, archive and action queue. `/_emdash/admin/plugins/photo-studio/uploads` accepts multiple JPEG/PNG and MP4/MOV files, including drag/drop, three concurrent parts per file, bounded retries, Cancel and same-file resume. It uses the [coordinator](photo-studio-backend/coordinator/README.md) and real [Sharp/FFmpeg processor](photo-studio-backend/processor/README.md), **not the old Go backend**. Processed drafts include stripped derivatives and 4×3 BlurHashes; originals remain unchanged in private storage. R2 encryption at rest is not end-to-end encryption.

Metadata, camera fields, location, standalone publication and album memberships save privately. Albums support public, link and password access, covers, manual/capture-date ordering and photo-detail editing. Photostream order supports pointer/touch/keyboard dragging and date sorting. Publication preview separates public and protected changes. Publish/Republish, batched archive/restore and permanent deletion use durable receipts, frozen publication intent, checksum-verified copies and retryable cleanup. Archive/delete redact current and historical catalogs and update RSS without publishing other drafts. Restoring does not republish. Already-public media URLs/caches cannot be recalled by archiving.

Public JPEG delivery under `/photos/` and `/studio-photos/` uses the Workers Cache API and `public, max-age=31536000, immutable`, matching production. Photo IDs already identify immutable derivatives: publication verifies SHA-256 and rejects different bytes at an existing key. No new URL version or catalog rewrite is needed. The public catalog caches for 30 seconds with `must-revalidate`; its ETag hashes the final namespace-specific JSON. Image ETags come from R2. Both support conditional GET and HEAD. `X-Photo-Cache` reports gateway cache HIT/MISS, independently of Cloudflare's outer CDN status. Cache entries are local to each Cloudflare data center; cold requests still traverse the coordinator and R2. Catalog changes can take 30 seconds to appear; downloaded public images can remain cached for a year after deletion. Protected catalogs/media, sessions, HTML, likes, photo feeds, errors and MP4 range responses stay outside this cache. This does not promise immediate recall of formerly public media.

Beta frontend version `584217a3-860c-4dd6-b765-8759fac8fe8b` deployed this caching change on December 9. Code-only rollback target is `0325997c-8d3b-4f44-b398-8d5cf5726b61`; obtain approval before rollback. No coordinator, database, production or Go Studio changes were made. Bindings, secret names and the daily CMS backup schedule were retained. Three shared images remained byte-identical, and the public catalogs, photo RSS and likes matched their pre-deployment bodies. The real Workers-runtime regression covers cache hits, HEAD bodies, conditional requests, deletion retention, uncached misses and catalog changes after actual 30-second expiry. Live requests verified all three JPEG sizes under both namespaces and uncached anonymous protected routes.

The December 9 comparison used the same Chromium procedure before/after from the orb through SEA, three cold/repeat gallery pairs per site and profile, 2× resolution, and fresh browser sessions. At 390×844 with 150 ms latency and 200 KB/s download bandwidth, median repeat LCP fell from **4.260 s to 0.464 s**; production measured **0.212 s**. Browser-cold beta LCP stayed **4.460 s → 4.452 s**, versus production **4.564 s** afterward. At 1280×720 without throttling, repeat beta LCP fell **184 ms → 120 ms**, versus production **184 ms** afterward. These pages contain 32 beta versus 35 production photos, so they are page-level observations, not identical-library benchmarks. The same 307,026-byte Kyoto JPEG transferred **307,326 → 0 bytes** on repeat fetch, taking **65.8 → 7.6 ms**. Nine warm network image requests measured median beta TTFB **57.4 → 23.7 ms**, versus production **28.8 ms** afterward; gateway HIT headers confirmed edge caching. Remaining repeat-page delay includes fetching uncached gallery JavaScript and checking the catalog. No claim of faster first downloads or tested owner sessions is made.

The comparison harness and raw results are in this thread's `.amp/in/orb-backup/beta-performance/cache-check.mjs` and `cache-{before,after}.json`. Discarded setup runs used a nonexistent catalog path, a background tab that suppressed lazy loading/LCP, or the pre-deployment browser session that continued re-downloading fetch requests. Final results use the corrected identical procedure in foreground, fresh browsers. The blog RSS whole-body checksum changes with its per-request `lastBuildDate`; it is not a byte-identical control for this change. Source changes remain uncommitted/unpushed.

The beta plugin is live at `https://beta.hugo.md/_emdash/admin/plugins/photo-studio/library`. Its separate `owner-beta` library received the full revision-202 import: 83 items including two videos and 12 archived items, plus four protected albums. All 83 had BlurHashes; 39 missing hashes were generated from existing thumbnails. Original metadata, media bytes, IDs, order and album credentials were retained. Both `/photos/` and `/studio-photos/` now use beta storage; the import preserved the original 35-photo public selection, and subsequent Studio publications determine the current selection. The old Go Studio is intentionally stopped, while production photo viewing remains online and unchanged. The native editor uses a mobile full-screen metadata dialog and a numbered drag grid with pointer, long-press touch, keyboard and arrow controls; saves remain private until Publish.

`coordinator/wrangler.beta.jsonc` and `coordinator/wrangler.signer.beta.jsonc` deploy private service-bound Workers without public endpoints. The existing beta processor handles encoding. Originals/derivatives use `blog-emdash-beta-processor`; publication uses separate `blog-emdash-beta-photos-public` and `blog-emdash-beta-photos-protected` buckets. Only the signer holds bucket-scoped S3 credentials. Its CORS policy permits beta-origin GET/HEAD/PUT and exposes ETag; neither private storage nor credentials are bound to EmDash. EmDash holds a generated `ALBUM_SESSION_SECRET` for the separate gallery's secure album cookies. Preserve that secret on redeploy.

The initial deployed checks exercised real signed multipart uploads, processing, 4×3 BlurHashes, byte-verified private previews, private metadata/order saves, explicit publication, protected share-link login/media and revocation, using temporary copies of already-public repository photos. The real library import additionally compared all paginated metadata and media descriptors against its frozen source and verified every copied object's SHA-256. Pocket ID signs into the existing `cloudflare@hu.md` owner account; anonymous Photo Studio API access is rejected and dev-bypass endpoints cannot sign in. The owner confirmed sign-in before import; owner-session review of the imported library remains outstanding. The owner also confirmed native iA Writer works, without recording the device or exact scenarios. Mobile editing and pointer/touch/keyboard ordering were checked locally; that is not a real-device check.

In the full local stack, `/photos/` reads local publications through the same gallery and private-album gateway, including protected sessions, revocation and video ranges. A frozen legacy import and stopped-state rollback rehearsal are described in the [migration procedure](photo-studio-backend/coordinator/MIGRATION.md). This beta deployment is not a production cutover.

The development route explicitly configures its loopback media prefix for social previews and emulates TLS termination for the existing private gateway. Foreign origins remain foreign; production keeps its HTTPS requirements. Browser checks cover public image/video delivery, private link login with secure cookies, multi-file uploads, interrupted transfer recovery, and saved drag order. These local checks do not verify deployed TLS, Access, CORS or owner sessions.

Install the nested dependencies and start the complete stack instead of the ordinary dev command:

```sh
npm ci --prefix emdash-spike/photo-studio-backend/coordinator
npm ci --prefix emdash-spike/photo-studio-backend/processor
# Requires Node 22.15+, FFmpeg and FFprobe. Keep the existing Hugo renderer running.
npm run dev:photo-studio --prefix emdash-spike
```

In an orb, run that command through `amp orb service start` with port 4321. It starts Astro on loopback 4321, a private Miniflare coordinator/R2 listener on loopback 8899, an isolated signer with fake local-only credentials, and the Node processor. State persists under `emdash-spike/.wrangler/photo-studio`; restart after backend changes. **Never expose 8899 or deploy the local bridge.** Use only synthetic or already-public samples. The browser must run inside the orb: a portal cannot proxy signed loopback upload/preview URLs to your own browser. The ordinary dev command starts only an auxiliary coordinator, without its signer or processor.

Sign in through the existing local demo-admin shortcut, then select **Photo Studio** under Plugins. The development owner is `dev@emdash.local`, library `owner-local`, origin `http://localhost:4321`. This bypass is not deployable owner authentication. Beta builds omit seed content and photo fixtures, compile out the loopback bridge, and use the Access-protected owner configuration instead.

Control routes under `/_emdash/api/plugins/photo-studio/` require role 50 and the configured owner email, reject Authorization headers/PATs, require `X-EmDash-Request: 1`, and validate Origin when present. The library is server-selected. JSON requests/responses are bounded; credentials are never forwarded. Neither private buckets nor S3 credentials are bound to EmDash. Production-mode API tests exercise EmDash's installed Access middleware with synthetic signed JWTs; they do not prove live Access configuration or real owner login.

Reselecting the identical file after interruption/reload verifies SHA-256 and resumes the same request ID. This tab's session storage retains request metadata and acknowledged part ETags, never signed URLs. Cancel stops unaccepted transfers, not accepted processing; it retains the interrupted file's receipt. Closing the tab loses its receipt; forgetting a transfer does not cancel server work. Hashing buffers the file in browser memory; maximum-size video performance is not characterized. Limits are 30 MiB for images and 512 MiB for videos.

Previews authorize only committed JPEG/video derivatives, never originals or caller-selected keys. Read-only exact-object URLs expire within 60 seconds and return `private, no-store`; video range requests work. Expired previews require another owner-authorized request. These are short-lived bearer URLs: a copied URL works until expiry, and downloaded bytes cannot be revoked. Do not log capabilities or send them to analytics.

```sh
npm run check --prefix emdash-spike/photo-studio-backend/coordinator
npm test --prefix emdash-spike/photo-studio-backend/processor
npm test --prefix emdash-spike/photo-studio-backend/coordinator
npm run test:photo-studio --prefix emdash-spike
```

Beta uses separate private bindings, owner configuration, restricted storage credentials/CORS and processor wiring. No D1 migration is needed for Photo Studio: the coordinator owns its SQLite Durable Object tables.

## Deployed photostream

Beta Worker `08c81e42-3061-4065-934c-67555a000ca2` serves `https://beta.hugo.md/photos/` and `/studio-photos/` through the same native Studio delivery gateway. The approved December 8 frontend deployment removed the production `PUBLIC_PHOTOS` R2 binding. Both namespaces retain the original gallery template, CSS and JavaScript, deep links, social previews, feeds, likes and protected album delivery. Catalog failures remain visible without falling back to repository photographs.

The original public photo and likes handlers supply image-specific social previews, `/photos/<id>/` deep links, legacy `?photo=` redirects and `/photos/2022/new-york/`. Public likes use the isolated EmDash D1 database, not the production reactions database. The 15 existing counters were copied once without overwriting existing destination rows; later likes on the two sites are independent. The route switch did not copy, reset or reconcile counters. Before a production cutover, reconcile those counters deliberately rather than treating the initial copy as continuous synchronization.

Private album links stay on beta and use its existing album gateway and service-bound protected delivery. Existing `/studio-photos/` links and cookies continue to work; `/photos/` album sessions use their own cookie paths. The existing album session secret and Pocket ID secret were retained. Neither originals nor a direct protected bucket binding were added to EmDash.

The gateway rewrites only delivery URL fields for the requested namespace. Coordinator `MEDIA_URL`/`GALLERY_URL`, stored catalogs, private drafts, publication state and media bytes remain unchanged, so the route switch does not publish pending edits. Both `index.xml` and `media/index.xml` derive RSS from the published public catalog, preserving the existing omission of videos. The production RSS feed at `https://photos.hugo.md/index.xml` is unchanged.

Local workerd verification used a read-only copy of the 32-photo public beta catalog and its 96 JPEG derivatives. Browser checks exercised grid/viewer navigation, next/previous, direct links and narrow Chromium layout; synthetic unit fixtures covered protected sessions and video byte ranges without publishing private media.

Deployed checks verified all 32 deep links and thumbnails under each namespace, matching catalog metadata/order, both RSS paths, HEAD and slash/query redirects. A browser exercised grid/viewer/next/close and an existing `/studio-photos/` deep link. The Studio catalog and beta likes remained byte-identical to the pre-release baseline. Production gallery HTML matched apart from Cloudflare's per-response Rocket Loader nonce, and its RSS remained byte-identical. Production's manifest remains available with 35 photos; the pre-release probe used the wrong manifest URL, so it does not establish byte-for-byte catalog parity. Real owner and protected album sessions after this release remain unverified.

Only the beta frontend was deployed. The coordinator, imports, publications, production and stopped Go Studio were not changed. Rollback is the pre-switch frontend Worker version `0838c1ee-5aa1-4425-b89f-280545bf8c9f`; it restores beta's old production-backed `/photos/` behavior while leaving the native library available at `/studio-photos/`. No D1, Durable Object or R2 restore is needed for this code-only switch. Obtain separate approval before any rollback.

## Shortcode compatibility

The inventory covers 70 Markdown files: 59 public pages and 11 drafts (no shortcode uses in drafts). It also enumerates root and theme templates, including currently unused ones. `generated/shortcodes.json` records counts and public source paths; draft contents are never exported.

| Shortcode | Public invocations | Implementation |
| --- | ---: | --- |
| `100daystooffload` | 13 | Original root template, including page sequence |
| `note` | 1 | Original root template |
| `pleroma` | 1 | Original root template and public API payload |
| `sidenote` | 15 | Root template with multi-paragraph HTML repair |
| `statictweet` | 2 | Original root template and public syndication payload |
| `image` | 0 | Original theme template |
| `gallery` | 0 | Original theme template, image processing and browser scripts |
| `highlight` | 63 | Hugo's Chroma, all native options |
| `gist` | 12 | Hugo's original external script embed |
| `relref` | 1 | Hugo reference resolution using public page metadata |

Rendering uses the real Hugo engine, Goldmark, Chroma, render-image hook, configuration, templates and CSS rather than emulating their syntax in JavaScript. Hugo expands shortcodes inside fenced code too: use its `{{</* ... */>}}` / `{{%/* ... */%}}` escape syntax for literal examples. Unknown shortcodes fail visibly. Multi-paragraph sidenotes use paragraph spans rather than invalid nested `<p>` elements; that repair is made in the shared Hugo template/CSS as well as the spike.

The renderer gives each source/metadata/template revision an isolated render directory, supplies public page metadata for references, and copies only the selected public resource bundle. Asset URLs are proxied through a hash-scoped allowlist. Reference resolution does not import the referenced page into EmDash: the destination must also be migrated. Social payloads are cached locally; the Twitter adapter supplies the token now required by its syndication API before seeding Hugo's `getJSON` cache. Pleroma egress is restricted to the repository's `soykaf.org` host. Gists still depend on GitHub's script, just as in Hugo.

## Boundaries and migration gaps

- **Compatibility, not a complete migration.** Development imports ten allowlisted posts and two laboratories; beta has all 50 published posts with linked translations. Drafts are never seeded or published. Tags, covers and TOC use native metadata; alias/SEO cleanup is deployed to beta. Six editable Pages, feeds and local tag archives are deployed to beta. Public search remains unsupported. Shortcode HTML parity does not imply full-site migration parity.
- **Trusted-author content:** the repository's `unsafe: true` Goldmark behavior is preserved, including author HTML, scripts and iframes. This is not sanitized user-generated content. Only the owner or equivalently trusted authors should edit these blocks; CMS draft/preview HTML can execute author code. Inline sidenotes remain source-edited, not native inline rich text. The separate static quote block demonstrates field-based editing.
- **Cloudflare runtime:** local development uses a loopback Node renderer; beta uses the private `HUGO_RENDERER` service binding, Container and durable R2 render cache described above. All deployed posts and their checked body images have been fetched successfully. Cold-start latency, operating cost, sustained load and disaster recovery still need production readiness work.
- **Local gallery fixtures:** development still uses four explicitly selected repository photographs, resized and stripped of metadata with Sharp. Their IDs/dates are synthetic and labelled, with a fixture manifest and local D1 likes. The deployed photostream instead uses the current public catalog described above.
- **Production cutover remains separate.** The native Studio replaces the editing/publishing backend locally. The current deployed Go Studio still owns the real catalog and must remain its sole writer until an approved, backed-up cutover. Its public catalog powers the deployed EmDash photostream. Never connect private originals to EmDash's publicly served media bucket.
- **Capture durability:** native plugin storage reserves each submission before creating its draft. Identical retries return the original editor URL without overwriting CMS edits. Interrupted saves remain pending with 503 and require operator inspection; no legacy post fields are needed. Never delete pending reservations or retry them as changed text.
- **Capture lifecycle:** the iA Writer plugin runs the full native CMS creation pipeline with owner attribution, validation, save hooks and media-usage tracking. Keys grant only new private drafts, never edits or publication. It starts disabled and needs an exact HTTPS origin and existing owner account. Existing production bridge credentials do not transfer.
- **Security/deployment:** the default development config retains fake IDs and local-only bindings; `wrangler.beta.jsonc` is the explicitly separate remote target. EmDash dev bypass is an upstream dev-only feature. Beta CMS access is owner-only. The native iA Writer plugin is deployed and enabled for `https://beta.hugo.md` and the existing `cloudflare@hu.md` administrator. Remote HTTP checks verified private capture, metadata, retries, public draft exclusion and revocation; the owner confirmed the app works, with device-specific coverage unspecified. Full migration auditing, sustained anti-abuse testing and recurring backup/rollback remain production-readiness work.

Generated fixtures and local state are ignored by Git. `prepare:fixtures` regenerates assets without remote calls. Beta deployment authorization does not grant permission to replace the production site or migrate private photo data.
