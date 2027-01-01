import { _rightHanded } from "#coordinate-system";
import type { EngineContext } from "../../engine/engine.js";
import type { RenderTarget, RenderTargetSignature } from "../../engine/render-target.js";
import { targetSignatureKey } from "../../engine/render-target-signature.js";
import type { RenderTask } from "../../frame-graph/render-task.js";
import { _isRenderTask, _prepareScenePipelines } from "../../frame-graph/prepare-scene-pipelines.js";
import type { Renderable } from "../../render/renderable.js";
import type { Mesh } from "../../mesh/mesh.js";
import { applyMeshVertexBufferLayout } from "../../mesh/mesh-vertex-buffer-layout.js";
import type { SceneContext } from "../../scene/scene-core.js";
import { _installAsyncShaderPipelinePreparation } from "../../scene/scene-core.js";
import { retargetShaderPipelineCache } from "./shader-pipeline-cache.js";
import { _resolveShaderPipelineVariantKey, getOrCreateShaderPipeline, getOrCreateShaderPipelineBindings, type ShaderPipelineBindings } from "./shader-pipeline.js";
import type { ShaderMaterial } from "./shader-material.js";
import { _installAsyncShaderPipelineRegistrar, _resolveShaderMeshVertexLayout, type ShaderAsyncVertexLayout } from "./shader-renderable.js";
import { wgsl } from "../../shader/wgsl.js";

/** Logical vertex-input layout for a ShaderMaterial pipeline. */
export type ShaderMaterialPipelineLayout = "mesh" | "thin-instances" | "thin-instances-color";

interface PrepareRecipe {
    readonly material: ShaderMaterial;
    readonly layout: ShaderMaterialPipelineLayout;
    readonly vertexLayout?: ShaderAsyncVertexLayout;
}

let _recipesByEngine: WeakMap<EngineContext, WeakMap<object, PrepareRecipe>> | null = null;

/**
 * Opt in to preparing ShaderMaterial render pipelines during scene registration.
 * The default synchronous pipeline path remains installed and is used for signatures
 * or renderables introduced after registration.
 */
export function enableAsyncShaderPipelineCompilation(engine: EngineContext): void {
    if (_recipesByEngine?.has(engine)) {
        return;
    }
    if (!_recipesByEngine) {
        _recipesByEngine = new WeakMap();
        _installAsyncShaderPipelineRegistrar(_registerAsyncShaderPipelineRecipe);
        _installAsyncShaderPipelinePreparation(_prepareAsyncShaderPipelinesForScene);
    }
    const recipes = new WeakMap<object, PrepareRecipe>();
    _recipesByEngine.set(engine, recipes);
}

/** @internal Register a logical pipeline recipe from a ShaderMaterial renderable builder. */
export function _registerAsyncShaderPipelineRecipe(
    scene: SceneContext,
    material: ShaderMaterial,
    key: Renderable | object,
    layout: ShaderMaterialPipelineLayout = "mesh",
    vertexLayout?: ShaderAsyncVertexLayout
): void {
    _recipesByEngine?.get(scene.surface.engine)?.set(key, { material, layout, vertexLayout });
}

/** @internal Run the installed engine's automatic preparation for one scene. */
export function _prepareAsyncShaderPipelinesForScene(scene: SceneContext): Promise<void> {
    const recipes = _recipesByEngine?.get(scene.surface.engine);
    return recipes ? prepareScene(scene.surface.engine, scene, recipes) : Promise.resolve();
}

function prepareScene(engine: EngineContext, scene: SceneContext, recipes: WeakMap<object, PrepareRecipe>): Promise<void> {
    return _prepareScenePipelines(engine, scene, "ShaderMaterial", (task, renderable, sceneOwned) => {
        const recipe = recipes.get(renderable) ?? (renderable.mesh && sceneOwned ? recipes.get(renderable.mesh) : undefined);
        if (!recipe) {
            return undefined;
        }
        const bindings = currentBindings(engine, recipe.material);
        const resolvedLayout = resolveLayout(recipe.material, bindings, recipe.layout, recipe.vertexLayout);
        return prepareShaderPipeline(
            engine,
            task._targetSignature,
            recipe.material,
            bindings,
            // Right-handed glTF geometry binds its own "|ccw" pipeline (`createShaderBinding`, shader-thin-instance.ts).
            _rightHanded &&
                ((renderable as Renderable & { _ccw?: 1 })._ccw || ((renderable.mesh as (Mesh & { _primitiveFeatures?: number }) | undefined)?._primitiveFeatures ?? 0) & (1 << 11))
                ? `${resolvedLayout.variantKey}|ccw`
                : resolvedLayout.variantKey,
            resolvedLayout.vertexBuffers,
            resolvedLayout.instanceAttrs
        );
    });
}

/** Prepare one ShaderMaterial pipeline for a known Lite target before its first draw.
 *  Supply `mesh` to prepare its packed vertex layout rather than the canonical layout. */
export async function prepareShaderMaterialPipeline(
    engine: EngineContext,
    material: ShaderMaterial,
    layout: ShaderMaterialPipelineLayout,
    target: RenderTarget | RenderTask,
    mesh?: Mesh
): Promise<void> {
    const signature = _isRenderTask(target) ? target._targetSignature : renderTargetSignature(target);
    const bindings = currentBindings(engine, material);
    const vertexLayout =
        _resolveShaderMeshVertexLayout(material, bindings, mesh) ??
        (mesh?._gpu._vbLayout ? { _vbs: applyMeshVertexBufferLayout(bindings.vertexBuffers, material.attributes, mesh._gpu._vbLayout), _key: mesh._gpu._vbKey ?? "" } : undefined);
    const resolvedLayout = resolveLayout(material, bindings, layout, vertexLayout);
    await prepareShaderPipeline(
        engine,
        signature,
        material,
        bindings,
        _rightHanded && ((mesh as (Mesh & { _primitiveFeatures?: number }) | undefined)?._primitiveFeatures ?? 0) & (1 << 11)
            ? `${resolvedLayout.variantKey}|ccw`
            : resolvedLayout.variantKey,
        resolvedLayout.vertexBuffers,
        resolvedLayout.instanceAttrs
    );
}

/** Prepare one ShaderMaterial pipeline for a RenderTask using the task's exact attachment signature. */
export function prepareShaderMaterialPipelineForTask(task: RenderTask, material: ShaderMaterial, layout: ShaderMaterialPipelineLayout, mesh?: Mesh): Promise<void> {
    return prepareShaderMaterialPipeline(task.engine, material, layout, task, mesh);
}

function currentBindings(engine: EngineContext, material: ShaderMaterial): ShaderPipelineBindings {
    retargetShaderPipelineCache(material, engine._device);
    return getOrCreateShaderPipelineBindings(engine, material);
}

async function prepareShaderPipeline(
    engine: EngineContext,
    signature: RenderTargetSignature,
    material: ShaderMaterial,
    bindings: ShaderPipelineBindings,
    variantKey: string,
    vertexBuffers: readonly GPUVertexBufferLayout[],
    instanceAttrs: string
): Promise<void> {
    const simpleKey = `${targetSignatureKey(signature)}${_resolveShaderPipelineVariantKey(signature, material, variantKey)}`;
    if (bindings.pipelines.has(simpleKey)) {
        return;
    }
    const simplePending = bindings._P?.get(simpleKey);
    if (simplePending) {
        await simplePending;
        return;
    }

    const device = engine._device;
    const placeholder = {} as GPURenderPipeline;
    let descriptor: GPURenderPipelineDescriptor | undefined;
    const captureDevice = {
        createShaderModule(moduleDescriptor: GPUShaderModuleDescriptor): GPUShaderModule {
            return device.createShaderModule(moduleDescriptor);
        },
        createRenderPipeline(pipelineDescriptor: GPURenderPipelineDescriptor): GPURenderPipeline {
            descriptor = pipelineDescriptor;
            return placeholder;
        },
    } as GPUDevice;
    const captured = getOrCreateShaderPipeline({ _device: captureDevice } as EngineContext, signature, material, bindings, variantKey, vertexBuffers, instanceAttrs);
    if (captured !== placeholder) {
        return;
    }

    let key: string | undefined;
    for (const [candidate, pipeline] of bindings.pipelines) {
        if (pipeline === placeholder) {
            key = candidate;
            bindings.pipelines.delete(candidate);
            break;
        }
    }
    if (!key || !descriptor) {
        throw new Error("Async ShaderMaterial pipeline preparation could not capture the synchronous descriptor.");
    }

    const pending = bindings._P?.get(key);
    if (pending) {
        await pending;
        return;
    }
    const pendingPipelines = bindings._P ?? (bindings._P = new Map());
    const creation = device.createRenderPipelineAsync(descriptor).then((pipeline) => {
        const winner = bindings.pipelines.get(key);
        if (winner) {
            return winner;
        }
        bindings.pipelines.set(key, pipeline);
        return pipeline;
    });
    pendingPipelines.set(key, creation);
    try {
        await creation;
    } finally {
        if (pendingPipelines.get(key) === creation) {
            pendingPipelines.delete(key);
        }
    }
}

function resolveLayout(
    material: ShaderMaterial,
    bindings: ShaderPipelineBindings,
    layout: ShaderMaterialPipelineLayout,
    vertexLayout?: ShaderAsyncVertexLayout
): { readonly variantKey: string; readonly vertexBuffers: readonly GPUVertexBufferLayout[]; readonly instanceAttrs: string } {
    const baseVertexBuffers = vertexLayout?._vbs ?? bindings.vertexBuffers;
    const vertexKey = vertexLayout?._key ?? "";
    if (layout === "mesh") {
        return { variantKey: vertexKey, vertexBuffers: baseVertexBuffers, instanceAttrs: "" };
    }
    const hasColor = layout === "thin-instances-color";
    const baseLocation = material.attributes.length;
    const instanceLayouts: GPUVertexBufferLayout[] = [
        {
            arrayStride: 64,
            stepMode: "instance",
            attributes: [
                { shaderLocation: baseLocation, offset: 0, format: "float32x4" },
                { shaderLocation: baseLocation + 1, offset: 16, format: "float32x4" },
                { shaderLocation: baseLocation + 2, offset: 32, format: "float32x4" },
                { shaderLocation: baseLocation + 3, offset: 48, format: "float32x4" },
            ],
        },
    ];
    let instanceAttrs = wgsl`@location(${baseLocation}) world0: vec4<f32>,
@location(${baseLocation + 1}) world1: vec4<f32>,
@location(${baseLocation + 2}) world2: vec4<f32>,
@location(${baseLocation + 3}) world3: vec4<f32>,
`;
    if (hasColor) {
        instanceLayouts.push({
            arrayStride: 16,
            stepMode: "instance",
            attributes: [{ shaderLocation: baseLocation + 4, offset: 0, format: "float32x4" }],
        });
        instanceAttrs = wgsl`${instanceAttrs}@location(${baseLocation + 4}) instanceColor: vec4<f32>,
`;
    }
    return { variantKey: `${+hasColor}${vertexKey}`, vertexBuffers: [...baseVertexBuffers, ...instanceLayouts], instanceAttrs };
}

function renderTargetSignature(target: RenderTarget): RenderTargetSignature {
    const descriptor = target._descriptor;
    return {
        _colorFormat: descriptor.format,
        _depthStencilFormat: descriptor.dFormat,
        _depthCompare: descriptor.depthCompare,
        _sampleCount: descriptor.samples,
    };
}
