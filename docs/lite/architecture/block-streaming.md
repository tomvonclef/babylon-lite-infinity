# Streaming a large world in Babylon-Lite-Infinity

**Experimental API available from the package root**

A camera should be able to travel indefinitely through a bounded working set. Doubling
the length of a trip should not double the number of objects, requests, cache entries
or diagnostic records. The world may be procedural or finite. Content density, the
number of views and the chosen quality still determine whether a given view fits.

Today [MeshLoD](mesh-lod.md) can add and retire batches in a running scene, share
an asset's geometry pages and render relative to the eye. The [current example](../../../README.md#streaming-a-block)
loads one block. The scheduler handles decisions **between blocks** in
an optional Infinity module. It preserves the current API and per-asset page scheduler.

## 1. Boundaries

| Owner | Responsibility |
| --- | --- |
| Infinity block streaming | Keep a bounded set of placements, predict demand, reconcile candidates, share source loads, reserve bytes, pace optional uploads, cancel work and expose counters. |
| Infinity renderer, existing | Register instances, choose geometry detail, stream pages, bind materials, render and retire resources behind submission fences. |
| Content producer, for example Knox3D | Publish immutable content versions, bounds, stable source identifiers, cost inputs, geometry, textures and optional coarse coverage. No game loop. |
| Application, for example Sunsphere Explorer | Supply a bounded spatial query, cameras and quality policy. Load the chosen formats, place instances in the right scenes, update shadows, supply fallback coverage and manage gameplay. |

The engine has no imports from either application. A game can stream a dungeon or
a procedural landscape with the same scheduler. Neither a package installation nor
an engine test requires city data. Exporting a model never installs the scheduler.
A game may keep all of its current preload behavior and use MeshLoD alone.

```mermaid
flowchart LR
    V[Application views] --> W[Window and prediction]
    W --> Q[Local spatial query]
    Q --> P[Rank and reserve]
    P --> C[Source cache]
    C --> L[Application loader]
    L --> A[Staged placement]
    A --> S[Scene and MeshLoD]
    S --> F[Frame outcome]
    F --> W
    P --> R[Release placements]
    R --> C
    R --> S
    S --> G[GPU retirement]
```

A stream belongs to one engine lifetime, one content revision and one accounting
domain. A domain can cover the main view and its shadow passes. Use one stream for
a shared budget. Independent streams have independent budgets and caches. The
application partitions the device allowance between them. V1 has no process-wide
registry, persistent disk cache, page-format changes, new shaders or automatic
changes to resolution, geometry, error thresholds or collision data.

## 2. Public contract

Export named functions and types from the existing package root. Keep stream state
plain, with internal fields marked `@internal`. Operations live in functions. Adapter
callbacks are function arguments supplied via configuration, never methods on a
scene or resource. No public type exposes a GPU handle.

```ts
export type BlockPoint = readonly [number, number, number]
export interface BlockBounds {
    readonly min: BlockPoint
    readonly max: BlockPoint
}
export interface BlockView {
    readonly id: string
    readonly focus: BlockPoint
    readonly bounds: BlockBounds
    readonly jump?: boolean
}
export interface BlockQuery {
    readonly view: BlockView
    readonly search: BlockBounds
}
export interface BlockCandidate<T> {
    readonly key: string
    readonly source: string
    readonly bounds: BlockBounds
    readonly sourceBytes: number
    readonly placementBytes: number
    readonly data: T
}
export interface BlockOptions<T, S, P> {
    readonly budgetBytes: number
    readonly maxPlacements: number
    readonly maxCandidates: number
    readonly maxViews: number
    readonly warmDistance: number
    readonly retainDistance: number
    readonly leadSeconds: number
    readonly maxLeadDistance: number
    readonly maxPredictions: number
    readonly maxSourcesLoading: number
    readonly maxPlacementsLoading: number
    readonly useSpareUploadBudget?: boolean
    readonly prepare: (block: BlockCandidate<T>, signal: AbortSignal,
        upload: (bytes: number, submit: () => void, cancel?: AbortSignal) => Promise<void>) => Promise<S>
    readonly stage: (block: BlockCandidate<T>, source: S, signal: AbortSignal) => Promise<P>
    readonly show: (placement: P) => void
    readonly remove: (placement: P) => void
    readonly release: (source: S) => void
    readonly query: (query: BlockQuery, emit: (block: BlockCandidate<T>) => boolean) => void
    readonly onError?: (error: unknown, block: BlockCandidate<T>) => void
    readonly wake?: () => void
}
export interface BlockFrame {
    readonly nowMs: number
    readonly intervalMs: number | null
    readonly renderMs: number | null
}
export interface BlockStats {
    readonly resident: number
    readonly loading: number
    readonly sources: number
    readonly queuedUploads: number
    readonly missingVisible: number
    readonly deferredVisible: number
    readonly failed: number
    readonly truncated: boolean
    readonly reservedBytes: number
    readonly retainedCopyBytes: number
    readonly limited: boolean
}
export interface BlockStream<T, S, P> {
    readonly stats: BlockStats
    /** @internal */ readonly _options: BlockOptions<T, S, P>
    // Other internal fields are specified below.
}
export declare function createBlockStream<T, S, P>(
    engine: EngineContext, options: BlockOptions<T, S, P>
): BlockStream<T, S, P>
export declare function updateBlockStream<T, S, P>(
    stream: BlockStream<T, S, P>, views: readonly BlockView[], frame: BlockFrame
): void
export declare function confirmBlockFrame<T, S, P>(stream: BlockStream<T, S, P>): void
export declare function retryBlockLoads<T, S, P>(stream: BlockStream<T, S, P>): void
export declare function disposeBlockStream<T, S, P>(stream: BlockStream<T, S, P>): Promise<void>
```

`T` is an immutable placement descriptor, `S` a prepared source, and `P` one
placement, possibly spanning several scenes. Store options privately on the stream.
Use readonly views of the counters. A caller saving history copies scalar values.
Only the factory takes payloads. The public handle needs no payload operations
once the declaration build strips internal fields.

- Use absolute world units and milliseconds on one monotonic clock. Lead time
  is in seconds. The application chooses units consistently for position, distances
  and speed. Validate finite ordered bounds, finite coordinates, nonempty keys,
  unique view IDs, nonnegative distances and `retainDistance >= warmDistance`.
  Distance is measured from the view box. A null timing sample means unavailable.
- Require nonnegative safe integers for `sourceBytes` and `placementBytes`
  independently, even if their sum fits. Validate each during the existing
  candidate pass. Upload byte counts must also be nonnegative safe integers.
  Counts and byte limits are positive safe integers except that `maxPredictions`
  may be zero. Require `maxCandidates >= maxPlacements`
  and each loading limit between 1 and `maxPlacements` inclusive.
  Reject invalid options before creating resources and invalid input before
  mutating the current plan. Check arithmetic before multiplication or addition.
- `key` identifies one immutable world placement, including its transform. `source`
  identifies shareable content, including revision, geometry, material variant,
  texture format and quality. Equal source IDs require identical preparation inputs
  and both costs. Different transforms get distinct keys. If variants have different
  placement costs, split their source IDs or reserve a common upper bound.
  A duplicate key must describe the same placement across all views. A conflict
  is an adapter error. Never key a shared source only by an unversioned URL.
- `query` runs synchronously over local metadata. Emit candidates intersecting
  `search`, in visible-first order, and stop when `emit` returns false. No asynchronous
  calls to `emit`. The adapter retains its own immutable payloads for the lifetime of
  outstanding work. It must not mutate reused bounds or arrays after emission.
  An index backed by remote data pages its own metadata separately, caps that cache,
  and requests another update when coverage changes. Unknown coverage needs an
  application fallback. It cannot be inferred from an empty result.

## 3. One update and one submission

Call after initial scene registration. In this custom loop the host supplies
the options, views and render helper. The outer loop stops and disposes the
stream on exceptions.

```ts
const stream = createBlockStream(engine, options)

let pending = false

function tick(frame: BlockFrame) {
    if (!pending) {
        updateBlockStream(stream, collectViews(), frame)
        pending = true
    }
    if (renderAllRequiredPasses()) {
        confirmBlockFrame(stream)
        pending = false
    }
}
```

1. Validate the view set, consume the previous frame's timing and compute demand.
   Reconcile that demand with live work **before** publishing staged results or
   draining queued uploads. Drop stale results first. One update per logical
   frame, regardless of the number of views or passes.
2. Release unwanted placements, reserve work that fits, start admitted loads,
   process queued uploads within the frame allowance and call `show` for current
   staged placements. Never await a network request, a build, or a GPU fence in
   the render loop. Async completions queue results and request an update.
3. Render every pass needed for the newly shown placements. Call
   `confirmBlockFrame` once after successful submission. Until then, a newly shown
   placement is provisional and counts as missing. A skipped, paused or failed
   render cannot confirm it. If submission is skipped, keep the frame open.
   Resume by rendering that pending frame and confirming it before another update,
   or dispose the stream. Reject a second update while a frame is open. Confirmation
   means the application submitted the required passes successfully. It makes
   no assertion about pixels, fine-page completion or GPU execution time.
4. A renderer exception stops that stream. Keep fallback coverage and dispose it
   before recovery. [Scene build completion](../../../packages/babylon-lite/src/scene/scene-builds-complete.ts)
   drains builds, including unrelated work, and can resolve before an error is
   thrown on the next render. Never treat that promise as a per-block success
   signal. A future per-batch completion API would be a separate change.

The host helper returns true only for a known submission of all required passes.
Keep registered contexts, selected surfaces and view inputs stable for the frame.
[`renderFrame`](../../../packages/babylon-lite/src/engine/engine.ts) returns void
even if no contexts are active. Its return alone cannot establish submission.
Confirm synchronously in the same tick as that submission. If the pending view
is no longer valid, close the stream instead of confirming a different view.

Pause updates when the host cannot submit frames. Continuing to load and evict
while hidden could accumulate retired arenas waiting for a submission. Work
already running may settle. The scheduler starts no new preparation or staging
and submits no queued upload until a tick. An in-flight `loadMeshLoD` can still
decode and upload pinned pages. Active I/O can time out during a pause.

For adapters supporting on-demand rendering, `wake` schedules a future tick for
**block work only**. It receives no MeshLoD page or GPU readback events.
See [MeshLoD frame scheduling](#meshlod-frame-scheduling) for the V1 restriction.
Coalesce notifications for queued work, completions, aborts, retry and timeout.
Keep ticking while uploads, staged results or runnable work need a frame.
Never wake just to sample timing.
A host must never block its first tick waiting for a promise that requires a tick. Keep the current camera as input
when only the queue changes. Ignore duplicate confirmations. Never re-enter an
update through application callbacks.

## 4. Window, prediction and limits

Use a spatial index supplied by the application. The scheduler works on boxes,
independent of handedness and of any tile hierarchy. Give it a conservative
absolute box covering visible content, including tall roofs and overhangs.
An oblique camera can overestimate visibility. A false positive costs work,
while a false negative can leave a hole. An optional future refinement can use
a tighter volume without changing the ownership protocol.

For each view ID, remember only the preceding focus, timestamp and lead. Derive velocity
from the last two valid samples. On first sight, explicit jump, nonpositive time
delta, a gap over 200 ms or a movement longer than the configured maximum lead,
use zero lead. A removed ID loses its history. Input can arrive less often than
frames, for example at 60 Hz on a 120 Hz display. If the focus has not moved, keep the
last lead and its timestamp, so that the next velocity covers the whole interval. Stop
extrapolating 200 ms after the last movement.
Compute the lead vector as velocity times `leadSeconds`, clamped by vector length.
Zero `maxPredictions`, horizon or maximum distance disables the sweep, including
expansion of the query. Warm and retention bands remain active.

Query the union's bounding box of the current view enlarged by `retainDistance`
and its translated end view. For each candidate use inclusive box contact.
Take the best priority across all views and deduplicate by placement key.

| Priority | Admission rule | Order within a priority |
| --- | --- | --- |
| 0 | Intersects the current view | Minimum squared distance from focus to candidate box |
| 1 | Box gap from the view is at most `warmDistance` | Minimum squared box gap |
| 2 | Moving view intersects it during this sweep | Earliest entry in seconds |
| 3 | Staging, staged or resident and within `retainDistance` | Minimum squared box gap |

Box gap is Euclidean distance using the nonnegative separation on each axis.
To compute entry time, start with `[0,1]`. On each axis intersect this interval with
the times when the translated view overlaps the candidate. For nonzero displacement
`d`, sort `(candidate.min - view.max) / d` and `(candidate.max - view.min) / d`.
For zero displacement require overlap already. An empty intersection rejects diagonal
corner false positives. Multiply the lower endpoint by the actual horizon in
seconds (`length(clampedLead) / speed` for nonzero speed). For example, at 80 m/s
with one second of lead capped at 40 m, entry halfway along the sweep is 250 ms
away. Break ties by already resident, already pending, then key in
code-unit order. Keep visible demand ahead of every speculation. A jump invalidates
only that view's history. Recompute the union before cancelling a shared placement.

Cap each view's emissions at `maxCandidates`, including duplicates. A further
attempt sets `truncated` and returns false. At most `maxViews * maxCandidates`
records enter the union. Report truncation as incomplete coverage even when all
known blocks are resident. After ranking, keep at most `maxPlacements` admitted
records, of which at most `maxPredictions` can be priority 2. Placements already
eligible for priority 3 do not count toward that limit, so turning back toward them
does not unload them to meet it. Never start a new
request just to fill the retention band. Release waiting placements there so they cannot hold a reservation indefinitely. Empty views release everything.

For C emitted candidates, V views and A live or draining placements, the target is
O(C log C + A + V) work, O(C + A + V) scheduler memory and a bounded upload queue.
No iteration over the world, global cache scan, per-frame promise per resident
or allocation proportional to distance traveled. Reuse the ranking scratch space.
Any metadata index must also satisfy a bounded query cost independently.

## 5. Admission and asset sharing

Keep two maps per stream. The placement map uses `key` and holds the descriptor,
priority, generation ticket, state, source reference, abort controller
and optional result. The source map uses `source` and holds a distinct ticket,
controller, state, users, cost pair, capacity watermark, one optional upload
and the prepared value. Store the engine identity, previous view samples, frame
number, pacing state, counters, scratch arrays and failure keys on the same stream.
Each async operation captures its exact record. Comparing a string key alone would
let a late completion overwrite a newer visit.

### Estimate before starting work

For one source let S be `sourceBytes`, B be `placementBytes`, n be the number of
reserved placements and p the peak concurrent count that entered staging during
this source lifetime. Count staging, staged, provisional, resident and draining
stages until removal. A user still waiting for preparation contributes to n only.
Keep the final cancelled user's reservation until any abandoned preparation settles.

```text
source charge = n == 0 ? 0 : S + max(n, p) * B
retained copy bytes = n == 0 ? 0 : max(0, p - n) * B
reservedBytes = sum of source charges <= budgetBytes
```

A source can contain multiple primitives, materials and their textures. Share the
entire prepared value. V1 does no texture interning across different source IDs.
Include allocated geometry arena capacities, metadata, pinned CPU copies, bounded
fine-page caches, material and texture allocations including mip chains, and a
bound for preparation scratch in S. A server can answer a range request with
HTTP 200 even on a fine-page read. Budget for retained whole files and concurrent
response bodies, or use a bounded `request.fetch` that rejects whole-file
responses and enforces byte limits before handing data to the loader. Include
per-copy transforms, selection, draw and staging storage across all scene
bindings in B. Use conservative bounds for rounded buffer growth and the worst
supported batch size. Reject incompatible descriptors before loading. The
adapter must refuse a variant that would exceed its declared allocation
before making that allocation.

For S = 10 MiB and B = 3 MiB, four staged copies cost 22 MiB. Returning to one
still costs 22 MiB, of which 9 MiB is retained capacity. A second copy then fits
for zero additional bytes. If three copies instead cancel **before** any of them
enter staging, one remaining copy costs 13 MiB. Releasing the final owner clears
the charge. Re-entry starts at 13 MiB. This conservative model covers batches
whose buffers grow and stay large after an instance leaves.

This is a cap on **logical reservations**. Resources pending a GPU fence, browser
caches, driver storage, renderer transients and application fallback assets can
outlive or exceed these estimates. Set aside headroom outside the stream. A lower
MeshLoD page budget alone cannot shrink an allocated arena. Retiring GPU resources
continues to use the existing renderer path. Budget separately for
[transfers still draining after eviction](#range-requests-across-evictions).

### Reconcile in two passes

1. Build a target from scratch in priority order. Skip suppressed failures.
   Simulate one more user per candidate against per-source target counts and
   the existing watermark if retaining that source. Charge the first target user
   for the full retained capacity. Skip a candidate that would exceed either
   limit and continue scanning. This allows a smaller block to use the remainder.
   If even the first user cannot fit a retained peak but can fit from cold,
   plan that source at its cold cost and mark the old allocation for full
   retirement. Never hand a ticket across that boundary. A draining stage
   keeps the real charge until it settles. Do not start new background
   work while visible admission is blocked by that cleanup.
2. Identify shared sources with both departing and incoming users before
   removing anyone. If the last user can be removed synchronously, transfer its
   reservation to the highest-ranked eligible replacement of the same source
   in one operation. Invalidate the old placement ticket, remove its bindings,
   then install a new ticket without ever abandoning the source. This also works
   when exchanging users on a pending preparation with `maxPlacements = 1`.
   For a draining stage, attach the replacement first only if it fits alongside
   the old reservation. Otherwise let cleanup finish and replan from cold.
   Cancel remaining non-target records. Walk the target in order and reserve
   new placements against **actual** charges, including draining records.
   Recheck caps synchronously before launching work. Wait for an aborted source
   or a draining record with the same placement key to clear. Do not fill
   temporary gaps with work outside the target.

Replan even at a stationary camera after a release, failure or change in demand.
When all remaining users of a large batch are wanted, prefer keeping visible
coverage to tearing down and rebuilding the batch for a smaller watermark. Count
the resulting deferrals. The host can change quality by starting a new stream.
Always provide coarse coverage for missing or rejected demand. A stream cannot
guarantee the full view fits a given budget.

## 6. Lifecycle, cancellation and errors

| Placement state | Transition |
| --- | --- |
| Reserved | Join an existing source or reserve space for one preparation. Hold the charge before invoking any loading callback. |
| Waiting | Wait for a source slot or for the shared result. Enter the staging queue by current priority when ready. |
| Staging | Claim a stage slot and update p. Create hidden bindings. Retain the source through settlement. |
| Staged | Store the result until an update verifies membership and the ticket. |
| Provisional | Call `show` once. Await confirmation with fallback available. |
| Resident | Count as submitted after confirmation. A retained offscreen placement can remain registered. |
| Draining | Invalidate the ticket, abort outstanding work and remove any completed placement exactly once. Drop its source reference after cleanup. |

A source starts reserved. Dropping an unused reservation costs no callback.
Start preparation only when a source slot is available. Attach **one** pair of
settlement handlers per preparation. Dispatch to the current user set on success
or failure. Never attach a promise continuation per waiting placement. One slow
download with a permanent user and thousands of short visits must retain only
current users. A source goes from preparing to ready to released, or from
preparing to draining to released. Never attach to an aborted source. Cancelling
one user of a shared load leaves other users untouched. When the last interested user leaves, abort the
preparation and reject its queued upload. A late successful preparation with no
users calls `release` once. A late stage result calls `remove` once before dropping
its reference. Release a ready source once after the final removal. No idle cache
survives that event. The retention distance handles short reversals.

- Keep adapter callbacks non-reentrant while reconciling records. Use `onError(error, block)` to report a failed preparation or stage. Normalize synchronous
  throws from preparation, staging and upload into failures. The adapter unwinds
  any partial resources before rejecting. A resolved result transfers cleanup to
  the scheduler, even on abort. `show`, `remove`, `release` and `wake` must be
  synchronous, nonthrowing and non-reentrant. A contract violation stops admission,
  attempts remaining cleanups and reports the first error to the host.
- The adapter owns timeouts because it knows when work actually starts. Set
  a deadline per active operation, such as a range read from dispatch through
  body completion. Clear its timer on settlement. Do not time the entire
  `prepare` or `stage` callback. Time spent waiting for a transport slot, an
  upload allowance or the next batch build slot never consumes a deadline.
  A sibling already doing I/O keeps its own deadline during that wait.
- Give each read attempt a separate deadline. If it expires before headers or
  while reading the body, report a `TimeoutError` and leave the caller's signal
  intact so the loader can retry. Reserve `AbortError` for caller cancellation.
  A retryable attempt must leave sibling work intact.
- If `prepare` overlaps reads and uploads, give that invocation its own
  `AbortController`. Forward source cancellation to the group and pass
  `group.signal` to sibling reads and `upload(bytes, submit, group.signal)`.
  On final failure, call `group.abort(error)` **before** awaiting siblings.
  Drain them, unwind partial resources and reject with the original error.
  Wake the host on settlement. Only a final failure suppresses the source or
  placement. Remove any forwarding listener when preparation settles. A
  departing placement cannot abort the group while other users remain.
- Every wait must respond to abort without another tick, including on disposal.
  Hold slots and reservations until settlement. An adapter that ignores abort
  can stall shutdown.
- Suppress a failed source for its current demand and a failed stage for its key.
  Remove failure markers when demand ends, or clear them on `retryBlockLoads`
  and request a tick. Keep only markers for current candidates. A late failure
  from a cancelled ticket cannot suppress a new visit. No automatic retry loop.
- On disposal, close admission immediately, invalidate every
  ticket and reject **every** queued upload promise before clearing the queue.
  Signal abort and run cleanup even without another frame. Return the
  same completion promise on repeated disposal. It settles after all scheduler
  operations and cleanups, independently of adapter transport and GPU fences.
  Reject updates after close and ignore late confirmations and retries.
  On device loss the host closes the stream and creates a fresh one after
  recovery. Never reuse a previous device's source or placement.
  For normal shutdown stop producers, close the adapter's
  request queue to new work, await stream disposal and drain outstanding
  transport operations. Dispose the scene and task consumers, then await
  [`waitForGpuResourceRetirements(engine)`](../../../packages/babylon-lite/src/engine/gpu-resource-retirement.ts)
  before destroying the healthy engine. Propagate fence failures. This teardown
  also flushes releases when no subsequent frame will submit.

## 7. Frame pacing

Start with a 60 Hz reference profile. Treat these constants as hypotheses for
measurement before selecting defaults. Bound preparation and staging independently.
For example, with eight placements, four sources can prepare while just one
placement stages at a time. These limits count callbacks. One placement can
still start many batch builds across multiple scenes. A typical starting
point is two preparations and three stages.
Reserve the last slot of each pool for visible demand. A shared source
inherits its most urgent user's priority. Abort stale speculative work on a turn.
When a visible request is waiting, stop launching lower priorities in that pool.

- First discard a pause interval above 200 ms and reset prediction. For the
  remaining samples an interval above 22 ms or CPU render duration above 12 ms
  enters limited mode and resets the recovery count. Eight consecutive measured
  frames within thresholds restore normal mode. Evaluate only available fields.
  With neither field available, use normal mode and clear the count.
- Treat nonvisible starts as background work. In each pool, allow one background
  start per update in normal mode. Permit a second for priority 2 within 250 ms
  if the pool has room after the visible reserve. In limited mode pause new
  priority-2 starts. Continue existing preparations and uploads, and allow one
  warm start per pool. Retention alone never triggers a new preparation. With
  a single slot, allow background work when no visible work waits. The next
  visible request may have to wait for settlement.
- `prepare` must await each upload. Reject invalid byte counts, a second pending
  upload or an already aborted `cancel` signal immediately. Reject closed,
  aborted, settled or obsolete source tickets even if decoding finishes after
  disposal. Serial loaders can omit `cancel`. Source cancellation still applies.
- When `cancel` is supplied, attach one abort listener to the pending upload.
  On abort, if the source still holds that exact item, clear its slot and reject
  the promise with `cancel.reason` immediately, even while rendering is paused.
  Use the same cleanup on disposal and source cancellation. Remove the listener
  on every exit. Before calling `submit`, recheck ownership and the source ticket,
  then detach the item and listener. A later abort cannot undo a submission or
  affect a replacement. No polling or extra frame is needed.
- Drain in current priority order on update. A preparation that queues its
  first write synchronously reserves its place ahead of lower priority
  uploads. Submit it on the following update so cancellation can intervene. Start with 8 MiB per update in
  normal mode and 2 MiB in limited mode. Allow one oversized first item for
  progress, then stop. Otherwise stop before the first item that would exceed
  the remaining allowance. Leave it queued and request another frame. Split
  large uploads at natural boundaries such as mip levels where possible.
  Reject stale items without calling `submit`. Resolve after synchronous submission.
  Waiting for GPU completion inside this callback would block the next frame.
  This gate only paces work explicitly routed through it. MeshLoD's own page
  uploads, stage builds and driver work remain separate.
- Hosts that allow texture writes outside the update callback can opt into
  `useSpareUploadBudget`. After confirmation on a healthy frame, a visible
  source may submit synchronously when its upload becomes ready. When
  all visible placements are resident, prefetches may also use the spare
  capacity. Use only the
  bytes left by the ordered drain, with at most eight additional submissions
  shared across sources. Never grant a second oversized item. The first
  upload that needs to queue closes this allowance until the next confirmed
  frame. A pending frame, a slow frame or a queued item keeps the gate closed.
  Check source ownership and cancellation before taking bytes. A failed
  submission consumes its allowance. The default remains update-only.
- Keep the current pinned-page decoding option (`yieldAfterMs: 4` in the preview
  profile) and integrity checks. Metadata parsing or a single page can exceed the
  slice. Defer new GPU instrumentation until traces attribute repeatable long
  frames to that work.
- Decode on the main thread. See [the measurements](#measured-alternatives) before
  adding a worker, staging outside an update or packing GPU metadata early.

### Measured alternatives

These were prototyped against the Knox3D preview on an Apple M3 in Chromium 153 and
left out. Repeat the measurement before reconsidering one.

| Alternative | Result | Why it was left out |
| --- | --- | --- |
| Decode pages in a worker | About 0.35 ms of main-thread time per page instead of 0.76 ms. The stress route decodes about 45 pages per second, so this frees roughly 2% of the main thread. | No single page causes a missed frame. A worker adds a second codec instance, a script to host, content security rules and asynchronous cancellation. Device recovery still needs the synchronous decoder. |
| Start staging when a source becomes ready, without waiting for the next update | Mean recovery over five jumps fell from 225 to 215 ms at normal speed and did not change at 6× CPU slowdown. | It breaks the rule that a paused host starts no staging. |
| Pack selection metadata while a batch is hidden | No fewer long tasks and no faster jumps. | Device recovery would fail on limits that it currently reports at the next draw. |
| Always yield with `scheduler.postTask` instead of adapting | The same recovery and stalls in three paired runs at 6× slowdown, with more frames in limited mode. | It gained nothing. |

Chromium's CPU slowdown applies only to the page's main thread. It overstates the
benefit of a worker, which a slow device would also slow down.

## 8. MeshLoD integration and rendering

The application adapter owns the scene references. One repeated plaza at two
coordinates might have keys `plaza/18/-4` and `plaza/19/-4`, both requesting
`plaza@7/opaque/BC1`. One preparation serves both. Changing to an ASTC texture
set or changing material behavior requires a new source identity. These are
cache key examples. Check device support and [material restrictions](mesh-lod.md#2-supported-materials)
before loading. MeshLoD rejects per-texture transforms including material-side
V-flips. Bake the correct orientation at export and use a compatible upload path.
A standard KTX2 texture requiring `invertY` cannot be used directly.

1. In `prepare`, load the source's primitives with `loadMeshLoD`, forwarding the
   group signal for parallel loads or the source signal for serial loads, plus
   explicit capacities. Match each primitive to its supported
   material. Reuse the material object for equivalent bindings. Keep texture
   ownership with the source. Limit parallel requests **inside** the adapter too.
   If one primitive fails, cancel and drain its siblings before rejecting.
2. In `stage`, call `createMeshLoDInstance(asset, material, { visible: false })`
   per binding, set the absolute transform and call `addMeshLoDToScene`. Record
   each successful addition for rollback. Share one allowance across all staging
   callbacks and scenes per update. Start with two new asset/material batches
   in normal mode or one in limited mode. Count a pair separately in each scene.
   Reusing a known live batch consumes no new build slot. Count unknown pairs
   as new. When out of slots, resume in priority order at the next host update,
   rechecking cancellation before adding anything. Abort must also unblock a
   suspended stage without a tick. Keep partial placements hidden. After the
   last addition, await `whenSceneBuildsComplete` for every affected registered
   scene. Recheck the signal across awaits.
3. In `show`, set `visible = true` even for prefetched instances and rely on
   renderer culling. A host using tighter visibility must refresh it on every
   change, since `show` runs only once. Invalidate affected cached shadow passes.
   In `remove`, detach every binding with
   `removeMeshLoDFromScene` and invalidate shadows again. In `release`, call
   `disposeMeshLoDAsset` per owned asset and free owned texture references.
   Never dispose an asset still used outside the stream. Supply an application
   reference count if non-streamed objects also need that asset.
4. Keep a coarse surface beneath streamed content. Apply the same coordinates,
   edge elevations and reflection rules to both representations. Avoid coincident
   surfaces. Keep collision data independently authoritative while render content
   changes. Never cut a hole in the fallback using confirmation alone. Check
   worst-case per-batch copy counts against device limits before admitting a
   variant. [GPU selection overflow](mesh-lod.md#122-per-binding-resources)
   can suppress a draw and report `MLOD_DEVICE_LIMIT` on a later update. Treat
   this as a render failure even after confirmation.

### Range requests across evictions

A MeshLoD adapter using HTTP shares one bounded transport across active and
retiring sources in the accounting domain. [Asset disposal](../../../packages/babylon-lite/src/mesh-lod/mesh-lod.ts)
signals abort synchronously. A [range read](../../../packages/babylon-lite/src/mesh-lod/mesh-lod-range-source.ts)
can still be waiting for its response body. Repeatedly evicting the only
placement can otherwise leave one unfinished read per visit.

- Cap simultaneous transfers and bytes in flight, including fine pages. Reserve
  capacity for bootstrap reads so background refinement cannot occupy every
  slot or exhaust the byte allowance. Check that the largest supported read
  can fit its class. Size the wait queue for the maximum admitted assets times
  their per-asset request limit, plus concurrent bootstrap reads. Use the maximum
  number of primitives per source when converting placements to asset counts.
  Bound any increases to request limits by the same calculation. Unlink cancelled
  waiters immediately. Active transfers keep their own slots while draining.
- A full transport delays reads within their reserved slots. Resume them on
  settlement without polling. Never represent local congestion as a failed
  fetch. Exhausting the network retry count would mark a valid fine page
  terminally failed. Real network and data errors keep their usual behavior.
- Take a slot and a conservative byte allowance before starting I/O. Hold both
  until the body finishes or cancellation actually settles, including on bad
  headers, early rejection and late completion. Release exactly once. Resolving
  `fetch` at headers or signalling abort is too early. Use a transport that
  observes body completion without copying a second buffer. Bound retained
  request state as well as payloads when setting aside memory outside the stream.
- Reuse the same limits across revisits and device recovery until old requests
  drain. A stuck read holds its slot. Never create a fresh pool to bypass it.
  Advance waiters on settlement. Do no transport scans or waits in the frame
  loop. Only shutdown waits for all outstanding bodies to settle.

### MeshLoD frame scheduling

V1 supports streaming refinement in hosts already rendering continuously while
active. Use their existing frame loop. A [GPU readback](../../../packages/babylon-lite/src/mesh-lod/mesh-lod-runtime.ts)
can request fine pages after the last block confirmation. A later frame picks
up resident pages or reports delayed selection errors even at a stationary
camera. Reuse the host's existing shadow invalidation when caster detail changes.
If a host caches shadows and cannot detect those changes, keep those casters on
its previous loading path. Avoid rebuilding all shadow maps every frame.

Leave on-demand MeshLoD hosts on their existing path until the renderer can
notify them of page residency changes, pending selection work and delayed
errors. Coalesce those events into one pending redraw per host. Do not wake on
unchanged readbacks, poll idle assets, force continuous rendering or add another
animation loop. A host with no streaming enabled pays for none of this work.

**Pipeline and shader behavior.** No new shader, vertex format, bind group,
depth state, pass or selection algorithm. The [MeshLoD pipeline](mesh-lod.md)
still selects a valid cut per instance. For large coordinates set
`useHighPrecisionMatrix` and `useFloatingOrigin` at engine creation. Keep
vertices local, subtract the eye before reducing precision in the existing
renderer and keep the scheduler's world coordinates in double precision.
Both handedness builds use identical interval math. Finite coordinate precision
still limits the usable range.

**Babylon.js mapping.** The host supplies the equivalent of deciding when to
load, instantiate and remove scene content. This scheduler has no required
Babylon.js counterpart. The observable reference is the same set of assets,
transforms, materials and camera submitted directly to Infinity after settling.
No new compatibility surface or alternate renderer is required.

## 9. Diagnostics

Expose current counts on `stats`. Refresh after each update and confirmation.
`resident` counts confirmed placements. `loading` counts every other reserved
placement, including draining records. `sources` includes abandoned preparations
until settlement. `queuedUploads` counts pending submissions. `missingVisible`
counts distinct known priority-0 keys without a confirmed placement.
`deferredVisible` is the subset without active progress toward coverage.
`failed` counts suppressed placement keys, including all users of a failed
source in the current window. A truncated query makes coverage counts lower
bounds. Report `limited` independently of whether byte reservations fit.

Keep detailed traces outside the scheduler. A host can retain the last 120 slow
frames above 33 ms and count intervals above 50 ms, recording timings, camera,
queue depths, bytes and missing demand. Compare allocation estimates with actual
buffer sizes and texture format, dimensions and mip counts where observable.
Report unknown formats as unknown. A pending retirement count does not measure
pending bytes. Any future engine allocation observer must be separately opt-in,
use scalar hooks at allocation and retirement, and avoid wrapping device methods
or retaining resources in a global registry.

## 10. Implementation sequence and dependencies

The engine implements steps 1–3 under `packages/babylon-lite/src/block-streaming/`.
The [unit tests](../../../tests/lite/unit/block-streaming/) exercise the scheduler with controlled loaders.
The [integration test](../../../tests/lite/integration/block-streaming/mesh-lod.test.ts) exercises a shared source in two registered scenes.
Steps 4–5 and transport and batch limits in §8 are application integration work.
The exit conditions and §11 describe the full validation plan, including checks still pending.

| Step | Files and responsibility | Exit condition |
| --- | --- | --- |
| 1 | `packages/babylon-lite/src/block-streaming/window.ts` and `budget.ts` implement pure ranking and reservation math. | Compare with exhaustive small-world oracles. Verify all memory and count limits. |
| 2 | `block-streaming/stream.ts` in the same directory owns records, ticks, cancellation, retries and disposal. Use `pacing.ts` for the upload queue and timing policy. | Deterministic fake loaders pass all lifecycle tests, including shutdown without a next frame. |
| 3 | Export by name in `packages/babylon-lite/src/index.ts`. Document a small synthetic adapter and build the package. | A downstream project can use the public declarations. Consumers omitting streaming pay no runtime cost. |
| 4 | Switch the experimental city preview to a thin adapter. Compare the old and new schedulers in separate sessions with identical settings. | Comparable coverage, image quality, frame times and memory. Remove duplicated scheduling only after the comparison. |
| 5 | Pilot in Sunsphere Explorer behind a session flag. Keep its current preload path available during validation. | Confirm main and shadow views, gameplay and startup. Pin the validated Infinity revision. |

The optional module imports engine **types** only. No dependency on MeshLoD,
codecs, the DOM, a server, or a particular content format. No import-time
allocations, registration or scene hooks. Instantiate maps at creation. The
adapter imports only the renderer and loaders it uses. Keep the package's single
root export and existing package names. No engine component retains a scene.

Explorer can first keep its large landmarks resident and stream small objects,
using its current nearby loading distance as a starting point. Preserve the
existing fallback, player movement, collision and shadow behavior. Compare against
preloading large objects and eventually loading all small objects. Roll back by
starting a fresh session on the previous path. Never run both loaders against
the same scene. Knox3D keeps its source detail, exporter and spatial metadata.
No change to the master model, deployed games or public file formats is required.

## 11. Test specification

Run the engine suite entirely from this repository with generated fixtures,
a manual clock, controllable promises and the mock GPU. Add these paths to the
focused checks in [the fork workflow](../../../.github/workflows/mesh-lod.yml)
when implementing the corresponding module.

| Suite | Required cases and assertions |
| --- | --- |
| `tests/lite/unit/block-streaming/window.test.ts` | Compare ranked keys to brute force at negative coordinates, exact edges, diagonal misses, stationary views, input slower than the frame rate, reversals into the retention band, jumps and gaps. Permute view order, share keys, remove a view, overflow the candidate cap and reject inconsistent descriptors before mutation. |
| `tests/lite/unit/block-streaming/budget.test.ts` | Replay the 22 MiB example and account for HTTP 200 on a late range request. Cancel before and after staging. Test zero costs, oversized first item, safe integer overflow and release of the last copy. Assert the charge equation and all caps after every transition over a long synthetic trip. |
| `tests/lite/unit/block-streaming/stream.test.ts` | Transfer the only reservation, churn 10,000 users on a stalled preparation, resolve two stages out of order, cancel one then both, re-enter during drain, return late success, reject after abort, time out and explicitly retry. Check one preparation per generation, no stale publication, exact cleanup order and zero references after repeated disposal. |
| `tests/lite/unit/block-streaming/pacing.test.ts` | Exercise threshold boundaries, clamped horizons, partial timing samples, pause and recovery, active I/O timeout and disposal with pending uploads and no next tick, post-disposal upload rejection, oversized progress, a visible request behind speculative work and an on-demand host with no camera motion. |
| `tests/lite/integration/block-streaming/` | Stage multiple bindings in two registered scenes. Fail the second binding, fail a deferred build at render, skip submission and attempt a second update, drain after the final submission, lose the device and unload during a build. Simulate selection overflow after confirmation and move a warm instance into view. Verify fallback, scene membership, final retirement and no premature asset disposal. Repeat at ±2³³ world units. |
| `tests/lite/build/block-streaming-tree-shaking.test.ts` | Bundle no streaming, scheduler alone and an adapter. Verify absent scheduler bytes when unused, no implicit MeshLoD or codec imports and root-only declarations. Include public API, lazy import cycle and handedness guards. |

Add focused regression cases before enabling the adapter.

- Reject negative, fractional and unsafe costs in either field before changing
  reservations. Accept zero. Verify that removing a user never raises the charge.
- With eight placements, test four preparations and one stage, then one
  preparation and four stages. Assert each independent peak and visible
  progress when the other pool is busy.
- Stage eight new pairs across two scenes alongside four ready 8 MiB uploads.
  Verify both per-update limits, reuse of existing batches, continued drawing
  of fallback coverage and complete rollback on cancellation between updates.
  At 30 Hz with one new batch per update, eight builds span at least 233 ms.
  A 200 ms operation timeout must allow this. Also wait over 200 ms for a
  transport slot and an upload allowance. Verify that a stalled active read
  still times out while a sibling waits, and disposal leaves no live timers.
- Queue an upload and stall a sibling read in the same preparation. Pause
  updates without disposing the stream. Test timeouts before headers and during
  the body. A retry keeps the upload pending. Final failure must reject it and
  finish cleanup without a tick. Assert zero submissions, listeners and retained
  reservations after settlement. Also test pre-abort, disposal racing abort,
  and a late abort after submission with a replacement already queued.
- With one placement, stall fine-page bodies after headers across repeated
  evictions. Assert fixed transfer, byte and waiter bounds, available bootstrap
  capacity, no double release on late settlement and complete shutdown drainage.
  Hold the queue full beyond both retry delays. Once space returns, visible
  pages must refine without a retry or reload.
- Hold the camera still after confirmation. Deliver a late page, then a delayed
  overflow in a separate run. Verify refinement and error handling on the existing
  loop without extra submissions. Before supporting on-demand MeshLoD, verify
  one redraw for a burst of changes and zero redraws for unchanged results.

### Frame time acceptance

For user or CI performance validation, replay the same 1280 × 720 camera route
with the same content, device, quality and cache conditions. Repeat a 20-second
lap, a cold start, fast travel at 288 m/s with two jump reversals, CPU throttling
at 6× and a six-minute continuous trip. Record p50/p95/p99 frame intervals,
frames above 33 and 50 ms, visible misses and their duration, loads per source,
peak reservations, queued uploads and memory after settling. Pair long frames
with Chromium traces and system pressure before assigning a cause. Compare early
and late laps for retained growth. Require zero unexplained missing coverage,
no growth with distance after warmup and no repeatable regression beyond the
baseline run-to-run spread. Alternate baseline and candidate runs at least
three times each. Compare p95 and p99, missed refresh intervals and long-frame
counts separately, even if average FPS is unchanged. Include an idle camera
and a rapid eviction run. Track time to first usable geometry and to settled
detail so throttling cannot conceal slower loading. Block rollout on a repeatable
regression and isolate the responsible change before tuning concurrency.
Compare settled images, silhouettes, terrain seams and shadows from identical
cameras. Verify collisions independently. A faster run that loses detail or
skips work fails the comparison.
