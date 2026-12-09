# iA Writer drafts

Native EmDash 1.7.0 plugin for creating private English `posts` drafts from iA Writer. It replaces the EmDash spike's development-only `/publishing/*` adapter without importing `publishing/handler.mjs`, using its database, or changing the existing production bridge.

## Enable after deployment

The Astro integration and native plugin descriptor are registered in `astro.config.mjs`. No additional service or database binding is needed.

The plugin starts disabled. In EmDash → Plugins → iA Writer → Settings, set the exact HTTPS origin (for example `https://beta.hugo.md`, without a trailing slash), an existing enabled administrator's email, and enable draft capture. No user account is created. Use Pocket ID for the browser login; do not give iA Writer a Pocket ID secret or an EmDash API token.

The development `/publishing/*` adapter and its `PUBLISHING` binding have been removed. The repository-root production publishing service and all existing databases remain untouched. Existing bridge credentials and receipt IDs are not migrated: reconnect iA Writer to the new identity.

## Connect iA Writer

Open EmDash → Plugins → iA Writer. In iA Writer → Settings → Publishing → Add Account → Micropub, use `https://beta.hugo.md/ia-writer/` as the website URL. Either paste a key created in EmDash or authorize through the browser. Choose **Markdown** in the account's publishing options, then use **New Draft**.

Manual keys are the simplest initial beta path. Browser approval allows only the fixed iA client `https://ia.net/writer` and callback `https://ia.net/writer/indieauth/redirect`. The current Pocket ID provider returns to the admin home after a fresh login; select iA Writer in the sidebar within five minutes to finish consent. Session regeneration retains the pending request. Already-signed-in owners go directly to consent. This plugin does not change the Pocket ID provider.

Each changed payload creates a new private draft. A byte-equivalent parsed payload, excluding the access token, reuses its original receipt and never rewrites later editor changes. JSON property order and form-versus-JSON changes can produce a different receipt. The returned Location opens the authenticated CMS editor, not a public post.

## Permission boundary

- App keys are random 256-bit values stored only as SHA-256 hashes, shown once, revocable and valid for 90 days. Every use checks that their owner is still the configured, enabled role-50 administrator. They grant no native EmDash API access.
- Captures always use `status: 'draft'`. Update, delete, source reads, publication, scheduling, uploads and HTML-mode payloads are rejected. A frontmatter `draft: false` cannot publish anything. Covers must be added in EmDash.
- Markdown and Hugo shortcodes remain source text in a `hugoMarkdown` block. The plugin accepts title, timezone-qualified past/current date, slug, description, tags, TOC and draft frontmatter. It adds missing tag terms without relabeling existing ones. Dates use native `publishedAt`; descriptions, TOC and tag order use typed post fields. Original date strings remain in private plugin receipts, never legacy post fields. New posts display dates in the CMS site timezone. The initial slug gains a receipt-hash suffix to avoid collisions; rename it in EmDash before publication if desired.
- The trusted native plugin calls the full `runtime.handleContentCreate`, including validation, save hooks, media usage tracking and explicit actor/author attribution. Its own native capabilities are broader than the app key; the HTTP protocol exposes no arbitrary runtime actions, collections or user IDs.
- Owner operations require a current EmDash browser session, the configured owner's ID/email/role, `X-EmDash-Request: 1` and the exact same-origin POST. Bearer credentials cannot approve connections or manage keys.
- One-use authorization requests last five minutes; one-use codes last 60 seconds. S256 is verified when supplied. A fixed-client legacy compatibility exception permits iA requests without PKCE; this is not a general-purpose IndieAuth provider. Cloudflare's trusted `CF-Connecting-IP` supplies admission limits (five requests per IP and 100 globally per five minutes). Do not expose an origin where callers can forge that header.

## Public routing

The companion Astro integration is required. EmDash 1.7's generic plugin HTTP middleware rejects the custom token prefix, and its raw-response transport disallows discovery HTML and strips Link headers. The integration mounts `/ia-writer/*` and dispatches directly to the installed plugin; the plugin owns storage, credential checks and captures. No second service, database binding or shared credential is needed.

| Route | Reachability |
| --- | --- |
| `/ia-writer/`, `/ia-writer/metadata` | Public discovery, including HEAD; no Cloudflare Access or Pocket ID redirect |
| `/ia-writer/auth` | Public protocol entry; browser consent still requires the owner session |
| `/ia-writer/connect` | Public browser handoff to EmDash login/consent |
| `/ia-writer/token` | Public transport; code exchange, inspection and revocation authenticate their own credentials |
| `/ia-writer/micropub` | Public transport; all configuration/capture calls require an app key |
| `/ia-writer/admin/*` | Reachable transport, but plugin-enforced owner session and CSRF checks |
| `/_emdash/admin/*` and Pocket ID start/callback routes | Browser-reachable for owner sign-in; native EmDash/Pocket ID authentication remains in force |

A gateway must not turn the protocol endpoints into HTML login pages. No permissive CORS policy is added: iA's native HTTP client does not need browser CORS. Public discovery responses contain no draft content. The plugin refuses mismatched origins and fails closed when disabled or unconfigured.

## Interrupted captures

An atomic plugin-storage receipt reserves each source before the CMS write. Confirmed retries return the original editor URL, even after a rename or editor change. EmDash 1.7's full creation pipeline does not accept a caller-supplied entry ID or atomically save a plugin receipt. If creation or receipt confirmation is interrupted, retries return 503 rather than risk a duplicate. A pending receipt can represent a saved draft or an unsaved request; it is never automatically cleared or matched by mutable slug.

For recovery, disable capture and wait for in-flight requests to finish. Inspect `_plugin_storage` (plugin `ia-writer`, collection `captures`) and CMS drafts, including trashed rows. Receipts retain the owner, original title, date, request hash and creation time. Establish the write outcome before associating a receipt with a verified immutable CMS entry ID. If the outcome cannot be established, leave it pending. There is no app-key endpoint that clears reservations. Do not delete pending receipts or resend changed content as a retry; database repair requires separate approval and a backup.

## Evidence and remaining checks

`node --test test/ia-writer.test.mjs` exercises the real EmDash runtime, SQLite migrations, plugin settings/storage and taxonomy/content writes against the cleaned schema. It supplies Astro's compile-time constants and replaces only the Astro singleton lookup. Coverage includes private Markdown/tag/date capture, attribution, restricted actions, owner/CSRF checks, revocation, expiry, disabled owners, PKCE, legacy approval, replay rejection and interrupted writes. `scripts/verify.mjs` covers the native HTTP flow, explicit CMS publication and shortcode rendering using disposable local fixtures.

The plugin is deployed and enabled on `https://beta.hugo.md` for the existing `cloudflare@hu.md` administrator. Remote HTTP checks exercised discovery, unauthorized rejection, native draft creation with owner attribution/date/description/TOC/shortcode preservation, public draft exclusion, repeat capture returning the same entry, rejected deletion and key revocation. The disposable draft was moved to trash and its temporary credential removed. These checks used a short-lived deployment-test credential; they do not establish that a real iA Writer device can complete browser consent or serialize a post correctly.

iA's official [Mac documentation](https://ia.net/writer/support/preview/blog) and [iPhone documentation](https://ia.net/writer/support/preview/blog/publish-to-blogging-platforms-iphone) explicitly permit entering a Micropub access token manually. Mac documentation also describes choosing Markdown instead of HTML. EmDash 1.7.0's installed `auth/scopes.ts`, `astro/middleware/auth.ts`, `plugins/http-route-dispatch.ts` and `emdash-runtime.ts` are the compatibility sources: native `content:write` includes edit/delete/publish and is not a create-only alternative.

The owner subsequently confirmed that the iA Writer plugin works as expected on beta. The device and exact scenarios were not recorded. Remaining acceptance should record the device and chosen connection method, and cover any untried logged-out browser/app handoff, Markdown/frontmatter serialization, retries and expired/revoked keys. Use disposable text and distinguish saving a private draft from explicitly publishing it in EmDash.
