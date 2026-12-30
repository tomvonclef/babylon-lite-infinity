import { it, expect, vi } from "vitest";
import { createMockEngine, createFillDecoder } from "../../unit/mesh-lod/fixtures/gpu-mock.js";
import { buildMinimalContainer } from "../../unit/mesh-lod/fixtures/mlod-fixture.js";
import { tile, view } from "../../unit/block-streaming/fixture.js";
import { createBlockStream, confirmBlockFrame, updateBlockStream, disposeBlockStream } from "../../../../packages/babylon-lite/src/block-streaming/stream.js";
import { createSceneContext, registerScene, disposeScene } from "../../../../packages/babylon-lite/src/scene/scene-core.js";
import { whenSceneBuildsComplete } from "../../../../packages/babylon-lite/src/scene/scene-builds-complete.js";
import { waitForGpuResourceRetirements } from "../../../../packages/babylon-lite/src/engine/gpu-resource-retirement.js";
import { createPbrMaterial } from "../../../../packages/babylon-lite/src/material/pbr/pbr-material.js";
import {
    loadMeshLoD,
    createMeshLoDInstance,
    disposeMeshLoDAsset,
    addMeshLoDToScene,
    removeMeshLoDFromScene,
    type MeshLoDAsset,
    type MeshLoDInstance,
} from "../../../../packages/babylon-lite/src/mesh-lod/mesh-lod.js";
import { _setMeshLoDPageDecoder } from "../../../../packages/babylon-lite/src/mesh-lod/mesh-lod-page-decoder.js";

it("shares a single source across two registered scenes and retires it after the final removal", async () => {
    const { engine } = createMockEngine();
    Object.assign(engine, { engine, surfaces: [engine], _disposables: [] });
    _setMeshLoDPageDecoder(createFillDecoder().decoder);
    const scenes = [createSceneContext(engine, { defaultRenderTask: false }), createSceneContext(engine, { defaultRenderTask: false })];
    const material = createPbrMaterial(),
        x = 2 ** 33;
    const release = vi.fn(disposeMeshLoDAsset);
    let list = [tile("a", x, "shared"), tile("b", x, "shared")];
    let time = 0;
    const stream = createBlockStream<string, MeshLoDAsset, MeshLoDInstance[]>(engine, {
        budgetBytes: 32,
        maxPlacements: 2,
        maxSourcesLoading: 1,
        maxPlacementsLoading: 2,
        maxViews: 1,
        maxCandidates: 4,
        warmDistance: 0,
        retainDistance: 0,
        maxLeadDistance: 0,
        maxPredictions: 0,
        leadSeconds: 0,
        query: (_, emit) => list.forEach(emit),
        prepare: (_, signal) => loadMeshLoD(engine, buildMinimalContainer().bytes.slice().buffer as ArrayBuffer, { signal }),
        stage: async (_, asset) => {
            const bindings = scenes.map((scene) => {
                const instance = createMeshLoDInstance(asset, material, { visible: false });
                addMeshLoDToScene(scene, instance);
                return instance;
            });
            await Promise.all(scenes.map((scene) => whenSceneBuildsComplete(scene)));
            return bindings;
        },
        show: (instances) =>
            instances.forEach((i) => {
                i.visible = true;
            }),
        remove: (instances) => instances.forEach((i, k) => removeMeshLoDFromScene(scenes[k]!, i)),
        release,
    });
    const frame = () => {
        updateBlockStream(stream, [view(x)], { nowMs: (time += 16), intervalMs: 16, renderMs: 4 });
        confirmBlockFrame(stream);
    };
    try {
        for (const scene of scenes) {
            await registerScene(scene);
        }
        frame();
        await vi.waitFor(() => {
            frame();
            expect(stream.stats.resident).toBe(2);
        });
        for (const scene of scenes) {
            expect(scene._meshLoDRegistry!.batches[0]!.instances).toHaveLength(2);
        }
        list = list.slice(1);
        frame();
        expect(release).not.toHaveBeenCalled();
        list = [];
        frame();
        expect(release).toHaveBeenCalledTimes(1);
        for (const scene of scenes) {
            await whenSceneBuildsComplete(scene);
            expect(scene._meshLoDRegistry!.batches).toHaveLength(0);
        }
    } finally {
        await disposeBlockStream(stream);
        for (const scene of scenes) {
            disposeScene(scene);
        }
        await waitForGpuResourceRetirements(engine);
        _setMeshLoDPageDecoder(null);
    }
});
