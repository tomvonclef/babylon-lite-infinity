/** MeshLoD scene integration — registration, batching and retirement.
 *
 *  A scene groups instances by exact asset and material identity. Two blocks
 *  can share a batch, so removing a block only retires the batch when its
 *  last instance leaves. The application retains the shared asset.
 *
 *  Startup uses the deferred builder. A new pair in a running scene becomes
 *  drawable after asynchronous attachment. The PBR module owns the shaders,
 *  pipeline and bind groups. Assets and instances never reference a scene. */

import type { SceneContext } from "../scene/scene-core.js";
import type { EngineContext } from "../engine/engine.js";
import type { Renderable } from "../render/renderable.js";
import type { PbrMaterialProps } from "../material/pbr/pbr-material.js";
import type { Material } from "../material/material.js";
import { retireGpuResources, retireGpuResourcesNow } from "../engine/gpu-resource-retirement.js";
import { validateMeshLoDMaterial } from "../material/pbr/pbr-mesh-lod-material.js";
import type { MeshLoDAsset, MeshLoDInstance } from "./mesh-lod.js";
import type * as PbrMeshLoDModule from "../material/pbr/pbr-mesh-lod-renderable.js";
import { validateMeshLoDEngine } from "./mesh-lod-scene-selection.js";
import { createMeshLoDError } from "./mesh-lod-errors.js";

/** One scene-owned draw batch: all instances that share an exact asset and exact
 *  material object. Selection and expansion run per batch; the PBR module attaches
 *  a single indirect-draw `Renderable` (Task 4.4). */
export interface MeshLoDSceneBatch {
    readonly asset: MeshLoDAsset;
    readonly material: PbrMaterialProps;
    readonly instances: MeshLoDInstance[];
    /** Material-owned indirect renderable, attached by the PBR module at build time. */
    renderable?: Renderable;
    /** @internal Feature-owned per-batch GPU/CPU state, owned by the PBR module. */
    _packet?: unknown;
    /** Pending next-frame error, cancelled when this batch leaves. */
    raise?: () => void;
}

/** Scene-owned MeshLoD registry. Stored only on `SceneContext._meshLoDRegistry`;
 *  neither assets nor instances hold a back-reference to it. */
export interface MeshLoDSceneRegistry {
    /** Batches grouped by asset then by exact material object identity. */
    readonly byAsset: Map<MeshLoDAsset, Map<PbrMaterialProps, MeshLoDSceneBatch>>;
    /** Flat batch list in insertion order for deterministic iteration. */
    readonly batches: MeshLoDSceneBatch[];
    /** Whether a deferred build is already queued. */
    builderRegistered: boolean;
    /** Serializes material packet replacement without blocking unrelated scenes. */
    materialRebuild?: Promise<void>;
}

function getOrCreateRegistry(scene: SceneContext): MeshLoDSceneRegistry {
    let registry = scene._meshLoDRegistry;
    if (!registry) {
        registry = { byAsset: new Map(), batches: [], builderRegistered: false };
        scene._meshLoDRegistry = registry;
        scene._disposables.push(() => disposeMeshLoDBatchPackets(scene));
        const owned = registry;
        scene._materialRebuild = (matches) => {
            const build = (): Promise<void> => rebuildMeshLoDMaterials(scene, matches);
            const pending = owned.materialRebuild ? owned.materialRebuild.then(build, build) : build();
            owned.materialRebuild = pending;
            const clear = (): void => {
                if (owned.materialRebuild === pending) {
                    owned.materialRebuild = undefined;
                }
            };
            void pending.then(clear, clear);
            return pending;
        };
    }
    return registry;
}

function getOrCreateBatch(registry: MeshLoDSceneRegistry, asset: MeshLoDAsset, material: PbrMaterialProps): MeshLoDSceneBatch {
    let byMaterial = registry.byAsset.get(asset);
    if (!byMaterial) {
        byMaterial = new Map();
        registry.byAsset.set(asset, byMaterial);
    }
    let batch = byMaterial.get(material);
    if (!batch) {
        batch = { asset, material, instances: [] };
        byMaterial.set(material, batch);
        registry.batches.push(batch);
    }
    return batch;
}

/** @internal Cached PBR MeshLoD material module — dynamically imported on the first
 *  scene build so this scene module never statically references the PBR MeshLoD
 *  chunk (and non-MeshLoD scenes fetch none of it). Nullable lazy cache only. */
let _pbrMeshLoDModule: typeof PbrMeshLoDModule | null = null;

async function getPbrMeshLoDModule(): Promise<typeof PbrMeshLoDModule> {
    if (!_pbrMeshLoDModule) {
        _pbrMeshLoDModule = await import("../material/pbr/pbr-mesh-lod-renderable.js");
    }
    return _pbrMeshLoDModule;
}

function packetOf(batch: MeshLoDSceneBatch): { dispose: (fenced?: boolean) => void } | undefined {
    return batch._packet as { dispose: (fenced?: boolean) => void } | undefined;
}

interface StagedBatch {
    batch: MeshLoDSceneBatch;
    candidate: MeshLoDSceneBatch;
}

/** Build candidates without changing live markers across an await. The caller
 *  publishes only after verifying that the original batch still owns its slot. */
async function stageMeshLoDBatches(engine: EngineContext, scene: SceneContext, batches: MeshLoDSceneBatch[]): Promise<StagedBatch[]> {
    const pbr = await getPbrMeshLoDModule();
    if (scene._z) {
        throw createMeshLoDError("MLOD_DISPOSED", "scene was disposed during the MeshLoD build");
    }
    validateMeshLoDEngine(engine);
    for (const batch of batches) {
        if (batch.instances.length && batch.asset.state !== "failed" && !batch.asset._runtime.disposed) {
            validateMeshLoDMaterial(batch.material);
        }
    }
    const staged: StagedBatch[] = [];
    try {
        for (const batch of batches) {
            if (!batch.instances.length || batch.asset.state === "failed" || batch.asset._runtime.disposed) {
                continue;
            }
            const rebuild = async (): Promise<Renderable | null> => {
                const previous = packetOf(batch);
                batch._packet = undefined;
                batch.renderable = undefined;
                try {
                    if (!isLive(scene, batch)) {
                        return null;
                    }
                    const next = await pbr.buildMeshLoDBatchRenderable(engine, scene, batch);
                    if (!isLive(scene, batch)) {
                        packetOf(batch)?.dispose(true);
                        batch._packet = undefined;
                        return null;
                    }
                    batch.renderable = next ?? undefined;
                    if (next) {
                        next._rebuild = rebuild;
                    }
                    return next;
                } finally {
                    previous?.dispose();
                }
            };
            const candidate: MeshLoDSceneBatch = { ...batch, _packet: undefined, renderable: undefined };
            staged.push({ batch, candidate });
            const renderable = await pbr.buildMeshLoDBatchRenderable(engine, scene, candidate, batch);
            if (renderable) {
                renderable._rebuild = rebuild;
                candidate.renderable = renderable;
            }
        }
        if (scene._z) {
            throw createMeshLoDError("MLOD_DISPOSED", "scene was disposed during the MeshLoD build");
        }
    } catch (error) {
        for (const { candidate } of staged) {
            packetOf(candidate)?.dispose(true);
        }
        throw error;
    }
    return staged;
}

function isLive(scene: SceneContext, batch: MeshLoDSceneBatch): boolean {
    return !scene._z && batch.instances.length > 0 && !batch.asset._runtime.disposed && batch.asset.state !== "failed";
}

function publish(scene: SceneContext, { batch, candidate }: StagedBatch): boolean {
    if (!isLive(scene, batch) || !candidate.renderable || candidate.renderable._isCurrent?.() === false) {
        packetOf(candidate)?.dispose(true);
        candidate._packet = undefined;
        return false;
    }
    batch._packet = candidate._packet;
    batch.renderable = candidate.renderable;
    candidate._packet = undefined;
    return true;
}

async function rebuildMeshLoDMaterials(scene: SceneContext, matches: (material: Material) => boolean): Promise<void> {
    if (scene._renderableAttach) {
        await scene._renderableAttach;
    }
    if (!scene._built || scene._z) {
        return;
    }
    const batches = scene._meshLoDRegistry!.batches.filter((batch) => batch.renderable && !batch.asset._runtime.disposed && matches(batch.material));
    if (!batches.length) {
        return;
    }
    const engine = scene.surface.engine;
    const staged = await stageMeshLoDBatches(engine, scene, batches);
    for (const entry of staged) {
        const { batch, candidate } = entry;
        const index = batch.renderable ? scene._renderables.indexOf(batch.renderable) : -1;
        if (index < 0) {
            packetOf(candidate)?.dispose(true);
            continue;
        }
        const old = packetOf(batch);
        if (publish(scene, entry)) {
            scene._renderables[index] = batch.renderable!;
            retireGpuResources(engine, () => old?.dispose(true));
        }
    }
    scene._renderableVersion++;
    scene._materialEpoch++;
}

/** Dispose every batch's material-owned GPU packet (scene teardown). Idempotent. */
function disposeMeshLoDBatchPackets(scene: SceneContext): void {
    scene._materialRebuild = undefined;
    const registry = scene._meshLoDRegistry;
    if (!registry) {
        return;
    }
    for (const batch of registry.batches) {
        packetOf(batch)?.dispose();
        batch._packet = undefined;
        batch.renderable = undefined;
    }
    registry.byAsset.clear();
    registry.batches.length = 0;
}

function registerDeferredBuilder(scene: SceneContext, registry: MeshLoDSceneRegistry): void {
    if (registry.builderRegistered) {
        return;
    }
    registry.builderRegistered = true;
    const queue = scene._deferredBuilders;
    let pending: Promise<void> | undefined;

    // A sibling builder can reject before staging finishes. Keep this builder
    // queued so a retry joins the same work, even if no new pairs arrived.
    const run = (): Promise<void> => {
        queue.push(run);
        return (pending ??= build());
    };
    async function build(): Promise<void> {
        try {
            for (;;) {
                const missing = registry.batches.filter((batch) => !batch.renderable && isLive(scene, batch));
                if (!missing.length) {
                    break;
                }
                const staged = await stageMeshLoDBatches(scene.surface.engine, scene, missing);
                for (const entry of staged) {
                    if (publish(scene, entry)) {
                        scene._renderables.push(entry.batch.renderable!);
                    }
                }
            }
        } finally {
            pending = undefined;
        }
        registry.builderRegistered = false;
        const index = queue.indexOf(run);
        if (index >= 0) {
            queue.splice(index, 1);
        }
    }
    queue.push(run);
}

/** Reuse the custom-renderable pre-bind, sort and version bump. Membership
 *  belongs to the MeshLoD registry so material rebuilds can replace its packet. */
function attachBatch(scene: SceneContext, batch: MeshLoDSceneBatch): void {
    const live = (): boolean => isLive(scene, batch);
    const attaching = import("../scene/scene-renderable-staging.js")
        .then(async (staging) => {
            const engine = scene.surface.engine;
            // A device swap before commit invalidates the packet. Retry while the pair is still wanted.
            while (live() && !batch.renderable) {
                const [entry] = await stageMeshLoDBatches(engine, scene, [batch]);
                const renderable = entry?.candidate.renderable;
                if (!entry || !renderable) {
                    return;
                }
                const release = (): void => packetOf(entry.candidate)?.dispose(true);
                const current = (): boolean => live() && renderable._isCurrent?.() !== false;
                if (!current()) {
                    release();
                    continue;
                }
                await staging.V(
                    scene,
                    current,
                    () => ({ _renderable: renderable, _detach: () => release }),
                    () => {
                        if (!publish(scene, entry)) {
                            return false;
                        }
                        scene._renderables.push(renderable);
                        return true;
                    }
                );
            }
        })
        .catch((error: unknown) => {
            if (!scene._z && batch.instances.length && !batch.asset._runtime.disposed) {
                batch.raise = () => {
                    clearBatchError(scene, batch);
                    throw error;
                };
                scene._beforeRender.push(batch.raise);
            }
        });
    scene._renderableAttach = Promise.all([scene._renderableAttach, attaching]).then(() => undefined);
}

/** @internal Register an instance into its scene-owned batch. Idempotent for the
 *  same scene/instance; validates the guaranteed opaque PBR subset immediately and
 *  writes no scene reference into the instance. */
export function addMeshLoDInstanceToScene(scene: SceneContext, instance: MeshLoDInstance): void {
    if (scene._z || instance._asset._runtime.disposed) {
        throw createMeshLoDError("MLOD_DISPOSED", "Cannot register MeshLoD with a disposed scene or asset");
    }
    if (instance._asset.state === "failed") {
        throw instance._asset.error;
    }
    if (instance._asset._runtime.engine !== scene.surface.engine) {
        throw createMeshLoDError("MLOD_INVALID_OPTION", "MeshLoD instances must be registered with the asset's loading engine");
    }
    validateMeshLoDEngine(scene.surface.engine);
    validateMeshLoDMaterial(instance._material);
    const registry = getOrCreateRegistry(scene);
    const batch = getOrCreateBatch(registry, instance._asset, instance._material);
    if (batch.instances.includes(instance)) {
        return;
    }
    batch.instances.push(instance);
    if (batch.instances.length === 1 && !batch.renderable) {
        if (scene._built) {
            attachBatch(scene, batch);
        } else {
            registerDeferredBuilder(scene, registry);
        }
    }
}

function clearBatchError(scene: SceneContext, batch: MeshLoDSceneBatch): void {
    if (batch.raise) {
        const index = scene._beforeRender.indexOf(batch.raise);
        if (index >= 0) {
            scene._beforeRender.splice(index, 1);
        }
        batch.raise = undefined;
    }
}

function dropEmptyBatch(scene: SceneContext, registry: MeshLoDSceneRegistry, batch: MeshLoDSceneBatch): void {
    if (scene._z || batch.instances.length) {
        return;
    }
    const materials = registry.byAsset.get(batch.asset);
    if (materials?.get(batch.material) !== batch) {
        return;
    }
    clearBatchError(scene, batch);
    materials.delete(batch.material);
    if (!materials.size) {
        registry.byAsset.delete(batch.asset);
    }
    registry.batches.splice(registry.batches.indexOf(batch), 1);
    const index = batch.renderable ? scene._renderables.indexOf(batch.renderable) : -1;
    if (index >= 0) {
        scene._renderables.splice(index, 1);
        scene._renderableVersion++;
    }
    const packet = packetOf(batch);
    batch.renderable = batch._packet = undefined;
    if (packet) {
        retireGpuResourcesNow(scene.surface.engine, () => packet.dispose(true));
    }
}

/** @internal Remove an instance from its scene-owned batch. Idempotent; the
 *  instance stops being selected and submitted immediately. */
export function removeMeshLoDInstanceFromScene(scene: SceneContext, instance: MeshLoDInstance): void {
    const registry = scene._meshLoDRegistry;
    const batch = registry?.byAsset.get(instance._asset)?.get(instance._material);
    if (!registry || !batch) {
        return;
    }
    const index = batch.instances.indexOf(instance);
    if (index !== -1) {
        batch.instances.splice(index, 1);
        instance._selectionVersion = (instance._selectionVersion ?? 0) + 1;
        if (!batch.instances.length) {
            // Preserve same-turn removal/reinsertion of a built instance. An
            // uncommitted build loses ownership immediately, even on re-add.
            if (batch.renderable) {
                queueMicrotask(() => dropEmptyBatch(scene, registry, batch));
            } else {
                dropEmptyBatch(scene, registry, batch);
            }
        }
    }
}
