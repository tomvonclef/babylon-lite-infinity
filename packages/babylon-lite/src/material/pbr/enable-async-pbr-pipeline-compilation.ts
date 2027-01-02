import type { EngineContext } from "../../engine/engine.js";
import type { RenderTargetSignature } from "../../engine/render-target.js";
import { targetSignatureKey } from "../../engine/render-target-signature.js";
import { runGpuResourceCallbacks } from "../../engine/gpu-resource-retirement.js";
import { _prepareScenePipelines } from "../../frame-graph/prepare-scene-pipelines.js";
import { addMeshToTask, type RenderTask } from "../../frame-graph/render-task.js";
import type { Mesh } from "../../mesh/mesh.js";
import { _getAlphaToCoverageResolver } from "../../render/alpha-to-coverage-hook.js";
import type { MeshRebuildResources, Renderable } from "../../render/renderable.js";
import type { SceneContext } from "../../scene/scene-core.js";
import { _installAsyncShaderPipelinePreparation } from "../../scene/scene-core.js";
import { resolveMeshRebuild } from "../resolve-mesh-rebuild.js";
import type { PbrMaterialProps } from "./pbr-material.js";
import { getOrCreatePbrPipeline } from "./pbr-pipeline.js";
import { _installPbrPipelineRecipe, _withPbrPipelineCapture, type PbrPipelineBindings } from "./pbr-pipeline-hooks.js";

interface PbrPipelineRecipe {
    readonly bindings: PbrPipelineBindings;
    readonly material: PbrMaterialProps;
}

let _recipes: WeakMap<Renderable, PbrPipelineRecipe> | null = null;
let _pending: WeakMap<PbrPipelineBindings, Map<string, Promise<void>>> | null = null;
let _engines: WeakSet<EngineContext> | null = null;

/** Recipes hold what a renderable binds its pipelines from, for as long as the renderable lives. */
function installRecipes(): WeakMap<Renderable, PbrPipelineRecipe> {
    if (!_recipes) {
        const recipes = new WeakMap<Renderable, PbrPipelineRecipe>();
        _recipes = recipes;
        _installPbrPipelineRecipe((renderable, bindings, material) => recipes.set(renderable, { bindings, material }));
    }
    return _recipes;
}

/**
 * Opt in to compiling PBR render pipelines without blocking while a scene registers. `registerScene` then resolves once
 * they are ready. Call it before adding PBR meshes to a scene. Pipelines first needed after registration are still
 * compiled synchronously by the first bind, except through {@link addPbrMeshToTaskWhenReady}.
 */
export function enableAsyncPbrPipelineCompilation(engine: EngineContext): void {
    installRecipes();
    if (!_engines) {
        _engines = new WeakSet();
        _installAsyncShaderPipelinePreparation(_prepareAsyncPbrPipelinesForScene);
    }
    _engines.add(engine);
}

/** @internal Run the automatic preparation for one scene, if its engine opted in. */
export function _prepareAsyncPbrPipelinesForScene(scene: SceneContext): Promise<void> {
    const engine = scene.surface.engine;
    return _engines?.has(engine)
        ? _prepareScenePipelines(engine, scene, "PBR", (task, renderable) => {
              const recipe = _recipes!.get(renderable);
              return recipe && preparePipeline(engine, task._targetSignature, recipe);
          })
        : Promise.resolve();
}

/**
 * Add a mesh to a live task, like `addMeshToTask`, once the pipeline that its PBR material needs there is compiled.
 * Frames go on meanwhile without the mesh. Resolves when it has been added. The task must have recorded, and its scene
 * must be registered with PBR meshes in it, one of which has the optional features of this material, such as a normal
 * map: their shader code loads at registration, and the GPU rejects the mesh without it. Keep the material until
 * then. Disposing the mesh, the task or its scene meanwhile stops the mesh from being added, but removing it from the
 * task does not. If the compilation fails, that is reported and the mesh is added with the synchronous path.
 */
export async function addPbrMeshToTaskWhenReady(task: RenderTask, mesh: Mesh, opts?: { material?: PbrMaterialProps }): Promise<void> {
    const recipes = installRecipes();
    const material = opts?.material ?? (mesh.material as PbrMaterialProps);
    const rebuild = resolveMeshRebuild(task.scene, material._buildGroup);
    if (!rebuild) {
        throw new Error("Material group has not completed its initial build in this scene.");
    }
    if (!task._sceneBG) {
        throw new Error("addPbrMeshToTaskWhenReady needs a render task that has recorded. Use addMeshToTask before that.");
    }
    // This renderable only says which pipeline is needed. It goes once the mesh is in the task, because it may be all
    // that holds the material's textures until then.
    const resources: MeshRebuildResources = { _lifetimeDisposers: [] };
    try {
        const recipe = recipes.get(rebuild(task.scene, mesh, material, resources));
        if (!recipe) {
            throw new Error("addPbrMeshToTaskWhenReady needs a PBR material.");
        }
        await preparePipeline(task.engine, task._targetSignature, recipe).catch((error: unknown) => {
            console.error("Async PBR pipeline preparation failed; the synchronous first-bind fallback remains available.", error);
        });
        if (task._disposed || task.scene._z || mesh._disposed) {
            return;
        }
        addMeshToTask(task, mesh, opts); // without an override, the task may follow the mesh's own material
    } finally {
        runGpuResourceCallbacks(resources._lifetimeDisposers);
    }
}

/** Compile one variant for one target through the synchronous builder's own descriptor. Requests for the same pipeline share one compilation. */
function preparePipeline(engine: EngineContext, signature: RenderTargetSignature, { bindings, material }: PbrPipelineRecipe): Promise<void> {
    _pending ??= new WeakMap();
    let pending = _pending.get(bindings);
    if (!pending) {
        _pending.set(bindings, (pending = new Map()));
    }
    const request = `${targetSignatureKey(signature)}|${signature._sampleCount > 1 && !!_getAlphaToCoverageResolver()?.(material)}`;
    const running = pending.get(request);
    if (running) {
        return running;
    }

    const placeholder = {} as GPURenderPipeline;
    let descriptor: GPURenderPipelineDescriptor | undefined;
    _withPbrPipelineCapture(
        (captured) => {
            descriptor = captured;
            return placeholder;
        },
        () => getOrCreatePbrPipeline(engine, signature, bindings, material)
    );
    if (!descriptor) {
        return Promise.resolve(); // compiled before
    }
    // Taken out before control can yield, so a bind meanwhile compiles its own, which then stays.
    const pipelines = bindings._pipelines;
    const key = [...pipelines].find(([, pipeline]) => pipeline === placeholder)![0];
    pipelines.delete(key);
    const requests = pending;
    const compilation = engine._device
        .createRenderPipelineAsync(descriptor)
        .then((pipeline) => {
            if (!pipelines.has(key)) {
                pipelines.set(key, pipeline);
            }
        })
        .finally(() => requests.delete(request));
    requests.set(request, compilation);
    return compilation;
}
