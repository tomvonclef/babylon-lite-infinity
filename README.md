# Babylon-Lite-Infinity

[Babylon-Lite-Infinity](https://github.com/tomvonclef/babylon-lite-infinity) is a fork of the WebGPU-only,
tree-shakable 3D engine
[Babylon Lite](https://github.com/BabylonJS/Babylon-Lite) for experimenting with large streamed worlds
such as Knox3D. The goal is to keep memory use bounded as the camera travels through a city.

As the camera moves, an application can add a block's MeshLoD instances to a running scene and remove
them when the block leaves the active area. Instances can share geometry across blocks. MeshLoD streams finer detail within each asset's
page budget. For travel across blocks, opt into the [block scheduler](docs/lite/architecture/block-streaming.md).
It selects nearby placements for one or more views, shares preparation across copies and releases
unused sources. The application supplies a spatial query, resource callbacks and byte estimates.
The budget covers those estimates. Actual GPU memory also includes driver and renderer allocations.

See [Streaming a block](#streaming-a-block) for the instance lifecycle and
[MeshLoD architecture](docs/lite/architecture/mesh-lod.md) for batching, page residency, and recovery.
The fork retains Babylon Lite's [Apache 2.0 license](LICENSE).

📖 **[Documentation](docs/lite/00-welcome.md)** — Start with Welcome, then [Getting Started](docs/lite/01-getting-started.md), the [Feature Comparison](docs/lite/02-feature-comparison.md), the [Porting Guide](docs/lite/03-porting-guide.md), [Headless (Null Engine)](docs/lite/05-headless-null-engine.md), and [Right-Handed Coordinate System](docs/lite/07-right-handed-system.md)

🤝 **[Contributing](CONTRIBUTING.md)** — How to add scenes, tests, and contribute code

## What changes from Babylon Lite?

This comparison uses **@babylonjs/lite 1.48.0**, the version installed by Knox3D. Both engines support WebGPU, shared MeshLoD instances and per-asset geometry streaming.

| During travel | Babylon Lite 1.48.0 | Babylon-Lite-Infinity |
| --- | --- | --- |
| Choose blocks for a moving camera | The application manages the window and budget. | `createBlockStream` ranks visible and predicted demand, reserves shared and per-copy bytes, and paces uploads across frames. |
| Enter a new block | After scene registration, an instance can join an existing live asset/material batch. | A new asset/material pair can also build and start drawing while the scene runs. |
| Leave a block | Removing an instance stops its draws. The empty batch stays in the scene. | The last removal retires the empty batch behind a GPU fence. The application can reuse or dispose of its asset. |
| Travel far from the origin | The engine supports a floating origin, but MeshLoD rejects it. | MeshLoD selection and drawing use camera-relative positions with high-precision matrices. Keep source vertices local to each block. |
| Load pinned geometry | Page decoding has no configurable time slice. | `loadMeshLoD` accepts `yieldAfterMs` to let the browser run between pages. A single page can exceed the interval. |
| Draw a settled view | Each visible GPU batch selects detail and draws indirectly each frame. | Opt in with `enableMeshLoDSelectionReuse(asset)` to keep a stable selection and draw its confirmed vertex count directly. |

Infinity also skips GPU selection for fully hidden batches, groups readbacks, reuses compatible render pipelines, reserves less memory for draws and verifies page checksums faster. Geometry still [decodes on the main thread](docs/lite/architecture/block-streaming.md#measured-alternatives). MeshLoD skips fine pages that cannot fit alongside pinned geometry. Lowering the budget cancels requests for those pages, including pending retries. Raising it lets visible pages load again.

For slow cameras in metre-scale worlds, call `enableMeshLoDSelectionReuse(asset)` after loading and before the first draw. The selector includes extra geometry around the view so that small movements can reuse it. This trades some extra triangles and a small delay in detail changes for fewer GPU dispatches. The default remains per-frame selection. See [selection reuse](docs/lite/architecture/mesh-lod.md#selection-reuse) for limits.

Large material shaders can stop the picture while the browser compiles them. Call `enableAsyncPbrPipelineCompilation(engine)` before adding PBR meshes, and `registerScene` waits for their pipelines without blocking the page. To show a scene sooner, register it with cheap materials, then bring in the detailed ones with `addPbrMeshToTaskWhenReady(task, mesh, { material })`. Both are opt-in. See [async pipeline compilation](docs/lite/architecture/53-async-shader-pipeline-compilation.md#pbr-materials) for limits.

Two opt-ins save RAM in worlds with many meshes. `compactMeshGeometry(getContainerMeshes(model))` frees the unpacked glTF file that a mesh's CPU arrays keep alive, and [keeps the geometry itself](docs/lite/architecture/48-mesh-geometry-access.md#freeing-what-surrounds-the-geometry). It is for static models: skinned, animated and morphed ones would use more. `loadMeshLoD(engine, source, { keepRecoveryBytes: false })` drops the encoded [pinned pages](docs/lite/architecture/mesh-lod.md#115-cpu-page-cache). Use it only if your application reloads after losing the GPU device, because that asset can't be recovered.

`.mlod` files can also leave out the zeros that pad each stored page to 64 KiB. See the [container contract](docs/lite/architecture/mesh-lod.md#6-container-contract).

The [MeshLoD workflow](.github/workflows/mesh-lod.yml) builds the public package and runs the standalone checks on pull requests and pushes to `master`. To run the same checks locally after installing dependencies, use the commands below. The tests use local assets and a mock GPU to verify streaming, selection, direct draws and resource lifetimes. No city download or application checkout is required.

```sh
pnpm build
pnpm test:unit tests/lite/unit/block-streaming tests/lite/unit/mesh-lod tests/lite/unit/handedness-guard.test.ts
pnpm test:integration tests/lite/integration/block-streaming tests/lite/integration/mesh-lod
pnpm test:build tests/lite/build/mesh-lod-tree-shaking.test.ts tests/lite/build/public-api-types.test.ts tests/lite/build/lazy-import-cycles.test.ts
```

## Stream a moving window

Import `createBlockStream`, `updateBlockStream`, `confirmBlockFrame`, `retryBlockLoads` and `disposeBlockStream` from the package root. Use one stream per engine and content revision. The [options and frame loop](docs/lite/architecture/block-streaming.md#2-public-contract) describe the adapter callbacks. The [two-scene example](tests/lite/integration/block-streaming/mesh-lod.test.ts) uses a shared MeshLoD source.

1. Query local bounds in absolute coordinates. Give each placement a unique key and each reusable asset a stable source ID.
2. Prepare each source once. Stage its placements hidden, then show them on the next update. The host calls `confirmBlockFrame` after submitting every required pass. MeshLoD refinement still needs a continuous render loop.
3. Route optional texture writes through the upload callback. When loading in parallel, pass a group signal and abort it on final failure so queued uploads can settle even when rendering pauses.
4. Await `disposeBlockStream` on shutdown. The adapter owns partial-load cleanup, network limits and deadlines, batch creation limits and GPU retirement.

For lower latency on jumps, adapters that can submit writes between frames can opt into `useSpareUploadBudget`. After a healthy frame is confirmed, visible sources can use the remaining texture allowance immediately. Prefetches can use spare bytes when all visible blocks are resident. The [pacing rules](docs/lite/architecture/block-streaming.md#7-frame-pacing) preserve the total byte cap and queued priority order.

For assets with known coarse data sizes, set `request.initialRangeBytes` on `loadMeshLoD` to reduce startup requests. The [range loader](docs/lite/architecture/mesh-lod.md#7-range-loading-and-coarse-bootstrap) defaults to 64 KiB. Overshooting the coarse data can cost extra bytes.

The [Knox3D preview](https://github.com/tomvonclef/knox3d/tree/main/experiments/block-streaming) provides city data, terrain fallback and measurements. The engine and its tests run independently of that application.

## Prerequisites

- **Node.js** 22.13+, 24.x, or 26+ (Vitest 5 no longer supports Node 20; CI runs Node 22)
- **pnpm** ≥ 9 (`corepack enable` to activate the version pinned in `package.json`)
- A browser with **WebGPU** support (Chrome 113+, Edge 113+, or recent Firefox and Safari)

## Getting Started

Use this checkout for the fork. Installing `@babylonjs/lite` from the npm registry gets upstream Babylon Lite.
The workspace uses `babylon-lite` for source imports. To use this revision in another app, run `pnpm build`
here, then install the local package from that app with
`npm install /path/to/babylon-lite-infinity/packages/babylon-lite/build`. The built package keeps the
`@babylonjs/lite` import name.

```bash
# 1. Install all workspace dependencies (links the babylon-lite package)
pnpm install

# 2. Install Playwright browsers (needed for parity & bundle-size tests)
pnpm exec playwright install

# 3. Start the dev server (launches Vite on port 5174, scenes served from source)
pnpm dev
```

Open **http://localhost:5174** to browse the scene gallery.

Scene and demo pages are served live from source, so this is the loop for engine work. The
**Bundle** tab additionally needs the production bundles — build them with `pnpm dev:lab`
(same server, preceded by a full bundle build) or with the tab's **Regenerate** button.

Lab startup and static builds restore scene 112's Flight Helmet KTX2 fixture
from a pinned BabylonJS/Assets revision, verifying each file before use.
`pnpm fetch:flight-helmet` runs this preparation separately. The downloaded
files live in the gitignored `lab/public/models/FlightHelmetKTX/` directory;
no model binaries are added to the Lite package.

## MeshLoD conversion

The native glTF/GLB-to-`.mlod` converter is maintained separately in
[MegameshCLI](https://github.com/CedricGuillemet/MegameshCLI). Download the
`mesh-lod-tool` executable for your platform from its
[releases](https://github.com/CedricGuillemet/MegameshCLI/releases), or build it
there with CMake.
Conversion does not require this repository or a Babylon Lite installation.

For the Harvard-Yenching Institute statue, run the CLI from a MegameshCLI
checkout after extracting/building the executable. Its `assets/` directory
includes the [source GLB](https://assets.babylonjs.com/meshes/harvard-yenching/harvard-yenching_institute_statue.glb):

```sh
mesh-lod-tool --input assets/harvard-yenching_institute_statue.glb \
  --output harvard-yenching_institute_statue.mlod \
  --stats-json statue-stats.json
```

The source has three mesh primitives, so this produces
`harvard-yenching_institute_statue.mesh000.prim000.mlod` through
`...mesh002.prim000.mlod`; a single selected primitive uses the exact output
path. On Windows use `mesh-lod-tool.exe` and join the command onto one line.
See the [CLI README](https://github.com/CedricGuillemet/MegameshCLI#readme)
for conversion options, supported inputs, installation, and validation.

## Streaming a block

Serve `.mlod` files with **HTTP byte ranges** and `Content-Encoding: identity`
(no compression that changes byte offsets). For each primitive, use its
corresponding source glTF material and placement. This example uses the local
build of the fork and runs after `await registerScene(scene)`. The block owns
one asset and places one instance at the origin with a supported opaque PBR material.

```ts
import { addMeshLoDToScene, createMeshLoDInstance, disposeMeshLoDAsset, loadMeshLoD, removeMeshLoDFromScene, whenSceneBuildsComplete } from "@babylonjs/lite";

const asset = await loadMeshLoD(engine, "/mesh-lod/harvard-yenching_institute_statue.mesh000.prim000.mlod", {
    yieldAfterMs: 4,
});
const instance = createMeshLoDInstance(asset, sourcePrimitive.material);
addMeshLoDToScene(scene, instance);
await whenSceneBuildsComplete(scene); // Before drawing an on-demand frame

function unloadBlock() {
    removeMeshLoDFromScene(scene, instance);
    disposeMeshLoDAsset(asset);
}
```

The optional `yieldAfterMs` lets the browser handle input and draw frames during a
large initial load. The example checks elapsed time before each pinned page and
yields after 4 ms. When a slice takes at least twice that long or the same load
yields again, Infinity prefers a fresh user-visible browser task so other work
can run between pages. Parsing the metadata and decoding one page can each take longer.
Omit the option to load without yielding. Both modes verify every pinned page's
CRC32C just before decoding it. The option leaves fine-page streaming and memory
limits unchanged.

For long trips, create the engine with both `useHighPrecisionMatrix: true` and
`useFloatingOrigin: true` before creating the camera and instances. Keep local
vertices close to the block's own origin and place the instance at its absolute
world position. CPU and GPU selection both use [eye-relative transforms](docs/lite/architecture/mesh-lod.md#floating-origin).
The application can keep the same world coordinates through camera moves.

The first instance of a new asset/material pair builds asynchronously.
Continuous rendering picks it up automatically. The wait above covers the
batch build while fine pages continue to stream. Build failures surface
on the next rendered frame.

Call `unloadBlock()` when the block leaves the active area. For a larger
block, remove each of its instances. If other blocks or scenes on the same
engine share an asset, move disposal out of the block's cleanup and call
`disposeMeshLoDAsset(asset)` only after the last user has finished.

After registration, texture/sampler replacements and structural material changes
such as `doubleSided` require `await rebuildMaterial(scene, material)`, imported
from the same root package. MeshLoD replaces matching batches transactionally
and retires their old GPU resources and texture references behind a queue fence.
UBO-only scalar/vector edits use `markMaterialUboDirty(material)` instead.

The CLI converts **geometry**, not materials or textures. The demo fetches the
original GLB from BabylonJS/Assets for those properties and uses the three
checked-in MLOD sidecars for streaming geometry; the source GLB is not kept in
this repository. See the [MeshLoD architecture](docs/lite/architecture/mesh-lod.md)
for the runtime design. The model is
[“Harvard-Yenching Institute statue” by Alexandre Tokovinine](https://sketchfab.com/3d-models/harvard-yenching-institute-statue-fc245710c4d64d0886a7f37dc522ff87),
licensed [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/); credit
the author and link the license when redistributing the source or converted
assets. Other models are not bundled with this demo.

### Test in Knox3D

Build this fork with `pnpm build:lib`. In the Knox3D streaming checkout, follow the
[preview setup](https://github.com/tomvonclef/knox3d/blob/main/docs/exporting.md#try-the-moving-block-window).
Rebuild the preview bundle with `npm run prepare:infinity -- ../babylon-lite-infinity`
after each library build, then run `npm run dev:stream` and select **Infinity · LoD**.

From a second terminal in Knox3D, use `npm run bench:stream -- --mode=city --trace`
to save a rolling Chromium trace. See the
[trace guide](https://github.com/tomvonclef/knox3d/blob/main/docs/exporting.md#trace-a-long-frame-in-chromium)
for stress tests, CPU slowdown and interpreting the frame and loading reports.

## Available Scripts

| Command                    | Description                                                         |
| -------------------------- | ------------------------------------------------------------------- |
| `pnpm dev`                 | Start the lab dev server on live source (http://localhost:5174)     |
| `pnpm dev:lab`             | Build bundle scenes + start the lab dev server                      |
| `pnpm dev:playground`      | Start the Lite Playground dev server (http://localhost:5175)        |
| `pnpm build:playground`    | Build the Lite Playground into `playground/dist`                    |
| `pnpm build`               | Build the `babylon-lite` library                                    |
| `pnpm build:bundle-scenes` | Generate production bundles + per-scene `manifest/` for the gallery |
| `pnpm test`                | Build bundle scenes, then run parity and bundle-size tests          |
| `pnpm test:parity`         | Run Playwright visual parity tests against golden references        |
| `pnpm test:perf`           | Run Playwright performance benchmarks                               |
| `pnpm test:bundle-size`    | Run bundle-size ceiling tests                                       |
| `pnpm lint`                | Run ESLint, then type-check with `tsc --noEmit`                     |

## Project Structure

```
packages/babylon-lite/   # The engine library
lab/         # Scene gallery & internal dev harness (Vite)
playground/  # Lite Playground — public editor/runner app (see playground/README.md)
tests/lite/unit/              # Vitest unit tests (pure Node.js, no GPU)
tests/lite/plumbing/          # Playwright GPU integration tests (dispose, material-swap)
tests/lite/parity/scenes/     # Playwright visual parity tests (pixel-diff)
tests/lite/perf/              # Playwright performance benchmarks
reference/lite/               # Golden reference screenshots (immutable)
scripts/                 # Build & bundling utilities
docs/lite/architecture/       # One-shot architecture docs
```

## Adding Tests

### Test Structure

```
tests/lite/
  unit/              # Vitest — pure Node.js shader/math tests (no GPU)
  plumbing/          # Playwright — dispose, material-swap (requires WebGPU)
  parity/
    scenes/          # Playwright — pixel-diff against golden references (requires WebGPU)
    compare-utils.ts # Shared image comparison helpers
  perf/              # Playwright — RAF performance benchmarks (requires WebGPU)
```

### Unit Tests (vitest)

For pure logic tests (shaders, math, composition) that don't need a browser or GPU:

1. Create `tests/lite/unit/my-feature.test.ts`
2. Use vitest APIs (`describe`, `it`, `expect`)
3. Run: `pnpm exec vitest run`

### Plumbing Tests (Playwright + WebGPU)

For GPU integration tests (dispose, material-swap, lifecycle):

1. Create a test page: `lab/lite/my-test.html` + `lab/lite/src/my-test.ts`
2. Add the HTML entry to `lab/vite.config.ts` (auto-detected if in root)
3. Create `tests/lite/plumbing/my-test.spec.ts`
4. Run: `pnpm exec playwright test tests/lite/plumbing/my-test.spec.ts`

> CI uses Chrome's SwiftShader Vulkan backend — WebGPU works without a real GPU.

### Scene Parity Tests (Playwright + WebGPU)

For pixel-diff visual regression tests against Babylon.js golden references:

1. Create the Lite scene: `lab/lite/sceneN.html` + `lab/lite/src/lite/sceneN.ts`
2. Create the BJS reference: `lab/lite/babylon-ref-sceneN.html` + `lab/lite/src/bjs/sceneN.ts`
3. Add entries to `lab/vite.config.ts` rollup inputs
4. Capture a golden reference and save to `reference/lite/sceneN-<slug>/babylon-ref-golden.png`
5. Save a downscaled JPG thumbnail (≤720p) of the golden to `lab/public/thumbnails/sceneN.jpg`
6. Add scene config to `scene-config.json` with `id`, `slug`, `name`, `maxMad`
7. Create `tests/lite/parity/scenes/sceneN-<slug>.spec.ts` using `compare-utils.ts` helpers
8. Add a bundle-size ceiling in `tests/lite/parity/bundle-size.spec.ts` (never raise without approval)
9. Run: `pnpm exec playwright test tests/lite/parity/scenes/sceneN-<slug>.spec.ts`

### Upstream Babylon Lite CI workflows

| Workflow        | Trigger     | What it runs                    |
| --------------- | ----------- | ------------------------------- |
| **Lint**        | PR → master | ESLint + `tsc --noEmit`         |
| **Unit**        | PR → master | Vitest + plumbing tests         |
| **Bundle Size** | PR → master | Runtime KB ceiling checks       |
| **Parity**      | manual      | Scene pixel-diff vs golden refs |
| **Perf**        | manual      | RAF performance benchmarks      |

## Troubleshooting

### Vite can't resolve `"babylon-lite"`

Run `pnpm install` — the workspace symlink is missing.

### Playwright "did not expect test() to be called here"

A rogue `node_modules/playwright/` directory (not managed by pnpm) conflicts with the pnpm-managed copy. Fix:

```bash
rm -rf node_modules/playwright
```

**Important:** always use `pnpm exec` for Playwright commands (not `npx` or `npm`), e.g. `pnpm exec playwright install`. Using `npx` can recreate the rogue directory.

### 404 for `/bundle/manifest.json`

The dev server synthesizes this from the per-scene files in `lab/public/bundle/manifest/`, which `pnpm build:bundle-scenes` generates. The whole `lab/public/bundle/` tree is gitignored build output, so a fresh clone has none of it until you build. If this 404s, or the **bundle** pages themselves are missing or stale, run `pnpm build:bundle-scenes` (or use `pnpm dev:lab`, which does this automatically), or hit **Regenerate** in the lab's Bundle tab.

### 404 for `test-actual.png` images

These are generated by parity tests. Run `pnpm test:parity` once to create them.

### 404 for `/perf-manifest.json`

Run `pnpm test:perf` to generate performance data for the dashboard.
