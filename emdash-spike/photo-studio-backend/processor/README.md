# Private photo processor proof

A standalone Node/Sharp/FFmpeg processor for the proposed native EmDash Photo Studio. This is **only the processing component**, not the EmDash plugin, durable Cloudflare coordinator, R2 uploader or publisher. It never calls the old Go service or reads existing photo storage.

## Run the local proof

From the repository root, with Node 22.15+ and FFmpeg/FFprobe installed:

```sh
npm ci --prefix emdash-spike/photo-studio-backend/processor
npm test --prefix emdash-spike/photo-studio-backend/processor
```

The test generates synthetic images and videos, runs the actual processor as a child process, and transfers bytes over a loopback HTTP capability store. FFmpeg must include libx264, libx265 and AAC; generating the rotated test fixture also requires `-display_rotation` (FFmpeg 6+). No browser, credentials, Cloudflare account or EmDash dependencies are required.

The store substitutes random, method/object/expiry-scoped bearer URLs for R2 presigned URLs. It verifies the outputs against the completion manifest and rejects duplicate writes. This tests the processor's HTTP contract, **not** S3 signing or real R2 semantics. A small local SQLite ledger represents the caller's accepted job during a processor crash; no Durable Object implementation is implied.

Every run uses an isolated directory under the repository's `.amp/in/orb-backup/photo-processor-proof/`. Successful runs write a JSON summary there. To export the resulting oriented image, video, poster and summary to a review directory:

```sh
PROOF_OUTPUT_DIR="$PWD/.amp/in/artifacts/photo-processor-proof" \
  npm test --prefix emdash-spike/photo-studio-backend/processor
```

The fixtures contain conspicuously synthetic camera/owner/GPS fields specifically to check removal. They are not private user files. The output video is a moving test pattern with a 440 Hz tone.

## Test the Docker package

On a Linux host with a working Docker daemon:

```sh
docker build --network=host -t photo-studio-processor-proof emdash-spike/photo-studio-backend/processor
PROCESSOR_DOCKER_IMAGE=photo-studio-processor-proof \
  npm test --prefix emdash-spike/photo-studio-backend/processor
```

The same proof runs against the image, including killing the actual container and starting a fresh one with no persistent disk. It uses a non-root user, read-only root, dropped capabilities, no-new-privileges, a 1 GiB memory limit, two CPUs and 768 MiB temporary work disk. Host networking is for the loopback-only fixture server; it is not a proposed production network configuration. This test invocation requires Linux host-network support.

The base Node image and npm dependencies are pinned. FFmpeg comes from Debian's security-updated repository and its exact version is recorded in each completion manifest. This is not yet a reproducible codec-image release policy: production must pin/test the resulting image digest and retain encoder versions needed by unresolved jobs.

## Processor API

Start with `STORAGE_ORIGIN` set to the one allowed storage origin and optionally `PROCESSOR_WORK`, `PROCESSOR_HOST` and `PORT`. The default listener is loopback. The Docker image listens on its container interface; do not publish that port publicly. There is deliberately no public-facing authentication layer in this proof. Production must reach it only through the private container binding, with outbound storage access constrained appropriately.

- `GET /health`: readiness/version.
- `POST /jobs`: bounded JSON descriptor; returns `202` immediately. `attemptId` is an opaque attempt identity; `kind` is `image` or `video`; `sourceUrl` is a read capability; `sourceSha256` is the expected original checksum; `outputs` maps `640.jpg`, `1280.jpg`, `2560.jpg`, optional `video.mp4`, and `complete.json` to distinct write capabilities.
- `GET /jobs/<attemptId>`: current ephemeral status/phase. It contains no signed URLs or source metadata.

Duplicate submissions of the current attempt return its state without restarting work; changed descriptors return `409`. An additional attempt while busy returns `503`. Only the current attempt is remembered: the **caller** must persist job identities and deduplicate across completed jobs and restarts. A processor `202` means started in memory, not durable acceptance. The future coordinator must persist acceptance before it calls the processor.

For an image the processor validates JPEG/PNG, bytes/dimensions, applies EXIF orientation, flattens transparency onto white, and creates stripped JPEGs with maximum long edges 640/1280/2560 without upscaling. It emits allowlisted camera metadata/capture date and a 4×3 BlurHash derived from the small oriented JPEG. It does not rewrite the original.

For MP4/MOV video it probes container, duration, dimensions, aspect ratio and rotation; converts to square-pixel H.264/AAC faststart MP4 at at most 30 fps and 1920×1080 (or portrait equivalent); and generates the same JPEG poster sizes/BlurHash. Audio is optional. FFmpeg reads local files only, not embedded remote URLs. Input bytes, probe diagnostics, request bodies, tool duration and concurrency are bounded.

All outputs are staged under caller-chosen **attempt-specific** keys. The processor writes `complete.json` only after successful output PUTs; it contains dimensions, safe metadata, codec versions and each file's name/size/SHA-256, not storage URLs. It has no catalog/publication capability. The caller must validate the manifest and fence stale attempts before promoting anything.

## What the proof checks

- Oriented, asymmetric JPEG dimensions and color placement; GPS/owner stripping; preserved camera/capture metadata; valid BlurHash; original checksum unchanged.
- Transparent 83×47 PNG flattens white and stays 83×47 at every output size.
- Two-second 960×540 video with audio converts from 48 to 30 fps, has H.264/AAC tracks, strips source tags, places `moov` before `mdat`, and produces correctly sized posters.
- Rotated HEVC MOV without audio becomes upright portrait H.264, without a leftover rotation matrix.
- Immediate asynchronous acknowledgement, same-attempt deduplication, conflict/busy responses, process death during the second output upload, fresh-process retry from the original, and no completion marker for the interrupted attempt.
- A successful completion PUT with a dropped response remains discoverable even though the processor reports failure. The harness verifies the marker; the future coordinator must reconcile it before retrying.
- Corrupt input, wrong media type, checksum mismatch, expired capabilities, forbidden origins, oversized descriptors and staging failures do not create a successful completion marker. Normal success/failure removes temporary files. Hard crashes discard temporary disk when the process/container is replaced.

## Beta-only private deployment

`wrangler.beta.jsonc` deploys **only** `blog-emdash-beta-photo-processor`. It does not deploy or bind the EmDash app or Hugo renderer. There is no public route, workers.dev endpoint or preview URL. The separate beta coordinator calls it through a private service binding and owns durable job acceptance; the native EmDash plugin provides the UI. See the [beta integration](../../README.md#native-photo-studio).

The private Worker admits only originals under `blog-emdash-beta-processor/originals/` and writes under `blog-emdash-beta-processor/attempts/<attemptId>/<expected filename>`, using the configured account's R2 S3 endpoint. The caller supplies presigned capabilities; neither Worker nor container has an R2 bucket binding, broad storage credentials, catalog access or publication permissions. Do not pass production capabilities. Provision the new private beta bucket before submitting jobs; existing photo buckets are not reused.

From this directory, with the pinned dependencies, Docker/Buildx and an authenticated Wrangler account:

```sh
npm ci
npm test
npm run check:beta
npm run deploy:beta
```

The build context includes only the Dockerfile, runtime source and npm manifests (see `.dockerignore`). Wrangler builds and pins the container image digest. One serial `basic` container serves the beta lane, with a 16-minute idle timeout so a disconnected caller cannot prematurely stop the processor's 15-minute bounded task. This may bill for up to 16 idle minutes after the last call. The wrapper monitors startup and restores the timeout after DO eviction. Stop submissions and drain jobs before a redeploy: changing the image discards the old process. This wrapper is **not** the planned durable coordinator; no retry or publication happens automatically.

Deployment success is not evidence of real R2 processing: that also needs scoped presigning, a private caller, and an image/video smoke test against the deployed service. The native test checks beta URL admission but does not simulate Cloudflare's Container lifecycle.

The repository's `develop` branch automatically deploys the production Pages site. For a processor-only beta release, prefix its commit message with `[CF-Pages-Skip]` to suppress that Pages deployment; the separate processor CI workflow still runs. Never use a broad EmDash/app deploy command for this release.

## Not proven or implemented

Real R2 presigning/CORS/conditional writes, durable acceptance/reconciliation in a DO, catalog promotion, EmDash admin integration and public/private publication are covered separately by the coordinator suites and isolated beta checks. They remain outside this processor-only proof. Maximum-size/ten-minute media performance is uncharacterized. Native-process execution is not evidence of container isolation; the Docker mode exercises packaging and its declared resource limits but is not a security audit. Do not enable production originals or publish this unauthenticated processor to the Internet.
