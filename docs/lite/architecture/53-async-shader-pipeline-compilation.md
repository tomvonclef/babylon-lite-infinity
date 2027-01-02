# Module: Async Pipeline Compilation

> Package paths: `packages/babylon-lite/src/material/shader/` and `packages/babylon-lite/src/material/pbr/`

## Purpose

Two opt-ins prepare the render pipelines of ShaderMaterial and of PBR materials before `FrameGraph.build()` or before a caller-defined readiness boundary. They move WebGPU pipeline compilation off the first synchronous `Renderable.bind()` without changing pixels, pipeline keys, descriptors, or the synchronous fallback. Standard, NodeMaterial, geometry-material, MeshLoD, post-process, and effect pipelines are outside this module.

A browser compiles a pipeline from `createRenderPipeline` before it does anything else for the page. With large material plugins that can stop the picture for seconds. `createRenderPipelineAsync` compiles beside the frames. The browser still parses the shader text in line, which takes far less time.

The sections up to Test Specification describe the ShaderMaterial half. [PBR materials](#pbr-materials) describes the other, which shares the scene walk.

## Public API Surface

```ts
type ShaderMaterialPipelineLayout = "mesh" | "thin-instances" | "thin-instances-color";

function enableAsyncShaderPipelineCompilation(engine: EngineContext): void;

function prepareShaderMaterialPipeline(
    engine: EngineContext,
    material: ShaderMaterial,
    layout: ShaderMaterialPipelineLayout,
    target: RenderTarget | RenderTask,
    mesh?: Mesh
): Promise<void>;

function prepareShaderMaterialPipelineForTask(task: RenderTask, material: ShaderMaterial, layout: ShaderMaterialPipelineLayout, mesh?: Mesh): Promise<void>;
```

`enableAsyncShaderPipelineCompilation` is idempotent. It must be called before ShaderMaterial renderables are built when automatic scene-registration preparation is desired. `prepareShaderMaterialPipeline` and `prepareShaderMaterialPipelineForTask` are explicit preparation queries and do not require a renderable or a prior `addMeshToTask`.
Pass `mesh` when preparing storage-backed or other noncanonical packing. Its validated stride,
offsets, missing-stream defaults, and pipeline-key suffix are prepared exactly as at binding.
Omitting `mesh` preserves canonical-layout preparation.

The layout values mean:

- `mesh`: the vertex buffers declared by `ShaderMaterial.attributes`.
- `thin-instances`: those mesh buffers plus four instance-rate `float32x4` matrix rows at consecutive shader locations.
- `thin-instances-color`: the thin-instance matrix layout plus one instance-rate `float32x4` color.

No public API accepts a `GPUDevice`, `GPURenderPipelineDescriptor`, shader module, pipeline layout, or vertex-buffer descriptor.

## Internal Architecture

`shader-pipeline.ts` remains the single owner of ShaderMaterial pipeline identity and construction. Async preparation invokes the unchanged synchronous builder against a transient capture device that delegates shader-module creation to the real device and intercepts only `createRenderPipeline(descriptor)`. The placeholder pipeline is removed from the completed cache synchronously, before control can yield, and the captured descriptor is submitted to the real device through `createRenderPipelineAsync`.

This guarantees that both paths derive the same variant key, shader modules, final cache key, and complete `GPURenderPipelineDescriptor` without adding a branch or descriptor abstraction to the ordinary first-bind path. Both publish the result into the same `ShaderPipelineBindings.pipelines` map.

Automatic thin-instance registration records the mesh and its resolved vertex layout through
the callback supplied by the parent ShaderMaterial builder. The lazy thin-instance builder
resolves it once and shares it with registration and binding. Preparation appends the logical
matrix-only or matrix-and-color layout inside the opt-in module. Explicit preparation uses
the same mesh resolver. Scenes that do not import the enabler retain none of the registrar
branch, explicit resolver, or descriptor-capture code.

Each bindings object may lazily own an internal pending-pipeline map. It is allocated only when async preparation is used. One promise is retained per final pipeline key. Concurrent requests for the same key await that promise. The entry is removed on fulfillment or rejection. A synchronous bind remains available throughout; if it wins a race, its pipeline remains authoritative in the shared completed cache.

Automatic scene-registration preparation is best-effort. Rejections are reported through `console.error` and do not abort frame-graph construction or scene registration; the first bind then uses the unchanged synchronous path. Explicit preparation APIs reject so callers that define their own readiness boundary can handle the failure directly.

The ShaderMaterial renderable module exposes an install-only registrar setter. The enabler installs one callback globally and owns a `WeakMap` per enabled engine. Ordinary renderables are keyed by renderable identity; thin-instance recipes are keyed by mesh identity so the lazy thin module needs no feature hook. Rollup removes the registrar and all calls when the enabler is absent.

Recipes retain only `ShaderMaterial` plus the already-computed logical pipeline additions. Preparation always resolves current-device bindings at execution time. It therefore cannot reuse a bind-group layout, pipeline layout, module, or pipeline map from a lost device.

Before preparation, the opt-in module retargets an installed cross-material cache to the current GPU device. It then resolves bindings and modules normally. The ordinary synchronous path remains byte-equivalent for scenes that do not import the feature.

## Pipeline Configuration

The prepared descriptor is exactly the descriptor used by synchronous ShaderMaterial rendering:

- vertex entry point: `mainVertex`;
- optional fragment entry point: `mainFragment`;
- group 0: scene bind-group layout;
- group 1: ShaderMaterial bind-group layout;
- topology and culling: material values;
- color format and blend: target and material values;
- depth/stencil format, comparison, writes, bias, and stencil: target and material values;
- sample count and alpha-to-coverage: target signature plus the installed material resolver.

Depth-only targets omit the fragment stage unless `depthOnlyFragment` is set. A `RenderTask` supplies its retained `_targetSignature`, including a separate depth target's format and comparison. A `RenderTarget` signature is derived from its descriptor's color format, depth format, depth comparison, and sample count. Callers using a task with a separate depth attachment must pass the `RenderTask`, not only its color target.

## Shader Logic

No fragment or vertex math changes. For thin instances, the owner appends these inputs after the material's declared attributes:

```wgsl
world0: vec4<f32>
world1: vec4<f32>
world2: vec4<f32>
world3: vec4<f32>
instanceColor: vec4<f32> // only for thin-instances-color
```

Their shader locations begin at `material.attributes.length`. Matrix data uses one instance-rate buffer with stride 64 and offsets 0, 16, 32, and 48. Color uses a second instance-rate buffer with stride 16 and offset 0.

## State Machine / Lifecycle

1. The caller optionally enables automatic preparation on the engine.
2. Opaque, transparent, and thin ShaderMaterial renderable creation registers logical recipes through the installed module-local callback.
3. Scene registration builds deferred scene content and awaits every top-level task `_preload`.
4. The preparation hook materializes pending RenderTask meshes and shadow task states, then traverses top-level tasks plus internal `_task`, `_tasks`, and `_staticTasks` owners.
5. Each ShaderMaterial recipe is prepared for each RenderTask signature. Duplicate final keys share one pending promise.
6. Scene registration awaits all preparation, then calls `FrameGraph.build()`; normal binding finds completed pipelines.
7. Runtime-only renderables or signatures not prepared beforehand use the unchanged synchronous fallback.

PCF and ESM expose one internal RenderTask through their shadow state. CSM exposes a composite `_task` and its cascade `_tasks`; the opt-in CSM static cache additionally exposes `_staticTasks`. Shadow states are materialized only when the scene owns the top-level `shadow` task.

After device loss, recipes remain logical. Current-device bindings and the current-device cross-material cache are resolved only when preparation runs. No old-device binding is authoritative.

The walk itself, `_prepareScenePipelines` in `frame-graph/prepare-scene-pipelines.ts`, belongs to neither family. Each enabler installs its own preparation with `_installAsyncShaderPipelinePreparation`, and registration awaits all of them. The renderables that the walk builds for pending task meshes are retired behind the next frame instead of disposed at once. They may be all that holds a material's textures until the tasks record, and the last release destroys a texture.

## PBR materials

```ts
function enableAsyncPbrPipelineCompilation(engine: EngineContext): void;

function addPbrMeshToTaskWhenReady(task: RenderTask, mesh: Mesh, opts?: { material?: PbrMaterialProps }): Promise<void>;
```

`enableAsyncPbrPipelineCompilation` is idempotent. Call it before adding PBR meshes to a scene. `registerScene` then also awaits every PBR pipeline that its render tasks will bind. Failures are reported and leave the synchronous path, as for ShaderMaterial. Meshes that join a registered scene later still bind synchronously, so they only avoid a compilation if a mesh of their variant was there at registration.

`addPbrMeshToTaskWhenReady` is `addMeshToTask` for a live task whose pipeline may not exist yet. It compiles the pipeline while frames go on without the mesh, then adds the mesh and resolves. It works without the enabler. The task must have recorded, and its scene must already have built its PBR group, or it rejects. A failed compilation is reported, and the mesh is added with the synchronous path. The caller keeps the material alive until the promise settles. If the mesh, the task or its scene is disposed before that, the promise resolves and the mesh is not added. Removing the mesh from the task before that is not noticed, and it is added anyway. Without `opts.material` the mesh is added without an override, so `enableRenderTaskMeshRefresh` follows it as usual. It is one call, not a preparation and a later add, because a renderable owns a reference to each of its textures. Preparing with a temporary renderable and disposing of it before the add would destroy textures that nothing else holds.

Device recovery does not know about the textures held during the wait. If it replaces one in place before the promise settles, the release that follows counts against the new texture and may destroy it. After a recovery, add such meshes again with fresh textures.

The PBR group loads the shader code for optional features, such as normal maps, only if a mesh in the scene uses them when the group is built. So register the scene with at least one mesh that has the features of the detailed material. With an override that brings the scene's first normal map, for example, the bind group does not match its layout, and the GPU rejects it. `addMeshToTask` has the same limit.

A typical use shows a large surface with a cheap material first:

```ts
mesh.material = cheap;
addToScene(scene, mesh);
await registerScene(scene);
await addPbrMeshToTaskWhenReady(closeUpTask, mesh, { material: detailed });
mesh.material = copyOfCloseUp;
```

`pbr-pipeline.ts` remains the single owner of PBR pipeline identity and construction. `pbr-pipeline-hooks.ts` holds two live bindings that are null unless this module installs them, so Rollup removes both from other bundles:

- `pbrPipelineRecipe` tells the module which shader bindings and material each new PBR renderable binds its pipelines from. They are kept in a `WeakMap` keyed by renderable.
- `pbrPipelineCapture` is set only inside one synchronous call of `getOrCreatePbrPipeline`. It takes the finished descriptor in place of `device.createRenderPipeline` and returns a placeholder. The placeholder leaves the pipeline cache before control can yield, and the descriptor goes to `createRenderPipelineAsync`.

One promise is kept per shader bindings, target signature and alpha-to-coverage state while a compilation runs, so meshes of one variant share it. A synchronous bind meanwhile compiles its own pipeline, which then stays in the cache.

## Babylon.js Equivalence Map

Babylon.js may compile render pipelines asynchronously before first use. Lite exposes the same scheduling capability for ShaderMaterial and PBR materials and retains Lite's existing material-owned descriptor, cache, and synchronous bind behavior. This module changes when compilation occurs, not the pipeline state or shader result.

## Dependencies

- `scene/scene-core.ts`: awaited preparation boundary after task preloads and before frame-graph build.
- `frame-graph/render-task.ts`: exact task signature and pending-mesh resolution.
- `frame-graph/shadow-inputs.ts`: registered shadow caster sets.
- `material/shader/shader-pipeline.ts`: synchronous descriptor/key construction and completed/pending caches.
- `material/shader/shader-pipeline-cache.ts`: device-relative cross-material caches.
- `material/shader/shader-renderable.ts`: opaque and transparent recipe feeds.
- `material/shader/shader-thin-instance.ts`: thin layout selection and recipe feed.

## Test Specification

Focused tests must prove:

1. the feature is inert until enabled;
2. opaque, transparent, thin matrix-only, and thin color recipes prepare the same key and descriptor consumed by synchronous bind;
3. duplicate recipes and duplicate tasks call `createRenderPipelineAsync` once per final key;
4. rejection removes the pending entry and a later synchronous bind still creates its pipeline;
5. registration awaits preparation after task preloads and before `FrameGraph.build()`;
6. explicit preparation works before any renderable or `addMeshToTask` call exists;
7. RenderTarget and RenderTask target signatures select the intended color, depth, comparison, and sample state;
8. PCF, ESM, default CSM, and cached CSM internal tasks are traversed, including `_tasks` and `_staticTasks`;
9. plain registration does not materialize unused shadow states;
10. after switching to a second GPUDevice, both plain and cross-material-cache paths allocate new bindings/modules/pipelines and never read the first device's GPU objects;
11. enabling it for ShaderMaterial leaves Standard, PBR, NodeMaterial, geometry, post-process, and effect pipeline creation counts unchanged.

For PBR materials, `async-pbr-pipeline-compilation.test.ts` must prove:

1. an engine that did not opt in keeps the synchronous path;
2. registration compiles each variant once, from the descriptor that the synchronous path submits, and no bind compiles again;
3. both families can be enabled for one scene;
4. textures survive whose only owner is a mesh that waits in a task, through registration and through `addPbrMeshToTaskWhenReady`;
5. a mesh joins a live task only when its pipeline is ready, meshes of one variant share the compilation, and a task that has not recorded is refused;
6. a synchronous bind during a compilation keeps its pipeline;
7. a failed compilation is reported and falls back to the synchronous path.

`render-opt-in-treeshake.test.ts` must prove that a bundle without these functions installs neither hook, so that a minifier folds their uses away.

## File Manifest

- `packages/babylon-lite/src/frame-graph/prepare-scene-pipelines.ts`
- `packages/babylon-lite/src/material/pbr/enable-async-pbr-pipeline-compilation.ts`
- `packages/babylon-lite/src/material/pbr/pbr-pipeline-hooks.ts`
- `packages/babylon-lite/src/material/pbr/pbr-pipeline.ts`
- `packages/babylon-lite/src/material/pbr/pbr-renderable.ts`
- `packages/babylon-lite/src/material/shader/enable-async-shader-pipeline-compilation.ts`
- `packages/babylon-lite/src/material/shader/shader-pipeline.ts`
- `packages/babylon-lite/src/material/shader/shader-pipeline-cache.ts`
- `packages/babylon-lite/src/material/shader/shader-renderable.ts`
- `packages/babylon-lite/src/material/shader/shader-thin-instance.ts`
- `packages/babylon-lite/src/scene/scene-core.ts`
- `packages/babylon-lite/src/index.ts`
