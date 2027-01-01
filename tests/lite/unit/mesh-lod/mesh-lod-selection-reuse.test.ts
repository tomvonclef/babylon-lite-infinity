import { describe, expect, it } from "vitest";
import type { Camera } from "../../../../packages/babylon-lite/src/camera/camera.js";
import type { MeshLoDAsset } from "../../../../packages/babylon-lite/src/mesh-lod/mesh-lod.js";
import type { MeshLoDGpuBatchState, MeshLoDGpuFrameParams, MeshLoDGpuInstanceInput } from "../../../../packages/babylon-lite/src/mesh-lod/mesh-lod-selection-gpu.js";
import { createMeshLoDGpuBatchState } from "../../../../packages/babylon-lite/src/mesh-lod/mesh-lod-selection-gpu.js";
import { enableMeshLoDSelectionReuse } from "../../../../packages/babylon-lite/src/mesh-lod/mesh-lod-selection-reuse.js";
import type { MeshLoDPageRuntime } from "../../../../packages/babylon-lite/src/mesh-lod/mesh-lod-runtime.js";

function makeAsset(pages: Partial<MeshLoDPageRuntime>[] = [{ id: 0, state: "gpu-resident", lastUsedFrame: 0 }]): MeshLoDAsset {
    return {
        metadata: {
            boundsMin: [-1, -1, -1],
            boundsMax: [1, 1, 1],
        },
        _runtime: {
            generation: 1,
            _selectionEpoch: 0,
            gpuSelection: { residencyEpoch: 1 },
            gpu: {
                pages: pages.map((page, id) => ({
                    id,
                    state: "gpu-resident",
                    arenaOffset: 0,
                    arenaBytes: 65536,
                    vertexByteOffset: 0,
                    indices: null,
                    lastUsedFrame: 0,
                    priority: 0,
                    frameRefCount: 0,
                    ...page,
                })),
            },
        },
    } as unknown as MeshLoDAsset;
}

function makeCamera(overrides: Partial<Camera> = {}): Camera {
    return {
        fov: Math.PI / 2,
        nearPlane: 0.1,
        farPlane: 1000,
        worldMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        _projCache: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        ...overrides,
    } as unknown as Camera;
}

function makeFrame(overrides: Partial<MeshLoDGpuFrameParams> = {}): MeshLoDGpuFrameParams {
    return {
        cameraPos: [0, 0, 0],
        verticalFov: Math.PI / 2,
        near: 0.1,
        targetWidth: 800,
        targetHeight: 800,
        viewProjection: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
        frustumCull: true,
        coneCull: true,
        screenSpaceError: 1,
        lodHysteresis: 0.1,
        levelCount: 2,
        ...overrides,
    };
}

function makeInstance(worldMatrix: number[], overrides: Partial<MeshLoDGpuInstanceInput> = {}): MeshLoDGpuInstanceInput {
    return {
        worldMatrix: new Float32Array(worldMatrix),
        worldMatrixVersion: 1,
        visible: true,
        _instanceId: 1,
        _selectionVersion: 0,
        ...overrides,
    };
}

function settle(asset: MeshLoDAsset, state: MeshLoDGpuBatchState, instances: readonly MeshLoDGpuInstanceInput[], frame: MeshLoDGpuFrameParams, camera: Camera, startFrame = 1) {
    const policy = asset._runtime._reuseSelection!;
    let current = policy(state, instances, frame, camera, startFrame);
    for (let i = 1; i < 6; i++) {
        current = policy(state, instances, frame, camera, startFrame + i);
    }
    expect(current.fresh).toBe(0);
    expect(current.keep).toBe(false);
    return current;
}

describe("MeshLoD GPU selection reuse policy", () => {
    it("reuses orthographic translations within the margin without widening projection, and refreshes on rotation", () => {
        const asset = makeAsset();
        enableMeshLoDSelectionReuse(asset);
        const state = createMeshLoDGpuBatchState();
        const camera = makeCamera({ ortho: { halfHeight: 10, top: null, bottom: null, left: null, right: null } });
        const frame = makeFrame({ orthographicHeight: 20 });
        const instances = [makeInstance([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 10, 1])];

        const settled = settle(asset, state, instances, frame, camera, 1);
        // Orthographic viewProjection must not be widened by 1.25.
        expect(settled.frame.viewProjection[0]).toBe(1);
        expect(settled.frame.viewProjection[5]).toBe(1);
        settled.drawn = { vertices: 3, pages: [0] };

        const policy = asset._runtime._reuseSelection!;
        const mat = camera.worldMatrix as unknown as Float32Array;
        // Translation within 4 m margin reuses on ortho.
        mat[12] = 3.5;
        expect(policy(state, instances, frame, camera, 7).keep).toBe(true);

        // Even tiny rotation above 1e-6 refreshes on ortho.
        const angle = 1e-4;
        mat[0] = Math.cos(angle);
        mat[2] = Math.sin(angle);
        mat[8] = -Math.sin(angle);
        mat[10] = Math.cos(angle);
        expect(policy(state, instances, frame, camera, 8).keep).toBe(false);
    });

    it("computes the 4% distance threshold accurately for scaled and reflected instances", () => {
        const asset = makeAsset();
        enableMeshLoDSelectionReuse(asset);
        const state = createMeshLoDGpuBatchState();
        const camera = makeCamera();
        const frame = makeFrame();
        // Reflected and non-uniformly scaled box centered at x = 100 with half-extent 10 along X -> nearest face at x = 90.
        const reflected = makeInstance([-10, 0, 0, 0, 0, 5, 0, 0, 0, 0, -2, 0, 100, 0, 0, 1]);
        // A hidden nearby instance must not tighten the distance threshold.
        const hiddenNear = makeInstance([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 1], { visible: false, _instanceId: 2 });
        const instances = [reflected, hiddenNear];

        const settled = settle(asset, state, instances, frame, camera, 1);
        settled.drawn = { vertices: 6, pages: [0] };

        const policy = asset._runtime._reuseSelection!;
        const mat = camera.worldMatrix as unknown as Float32Array;
        // At x = 3.4, distance to [90, 110] is 86.6 -> 0.04 * 86.6 = 3.464 >= 3.4 -> reuse.
        mat[12] = 3.4;
        expect(policy(state, instances, frame, camera, 7).keep).toBe(true);

        // At x = 3.6, distance to [90, 110] is 86.4 -> 0.04 * 86.4 = 3.456 < 3.6 -> refresh.
        mat[12] = 3.6;
        expect(policy(state, instances, frame, camera, 8).keep).toBe(false);
    });

    it("tightens the rotation allowance on narrow non-square viewports", () => {
        const runTurn = (targetWidth: number, targetHeight: number, angle: number): boolean => {
            const asset = makeAsset();
            enableMeshLoDSelectionReuse(asset);
            const state = createMeshLoDGpuBatchState();
            const camera = makeCamera({ fov: Math.PI / 2 });
            const frame = makeFrame({ targetWidth, targetHeight });
            const instances = [makeInstance([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 100, 1])];
            const settled = settle(asset, state, instances, frame, camera, 1);
            settled.drawn = { vertices: 3, pages: [0] };

            const mat = camera.worldMatrix as unknown as Float32Array;
            mat[0] = Math.cos(angle);
            mat[2] = Math.sin(angle);
            mat[8] = -Math.sin(angle);
            mat[10] = Math.cos(angle);
            return asset._runtime._reuseSelection!(state, instances, frame, camera, 7).keep;
        };

        // For fov = pi/2 (tan = 1): vertical spare = atan(1.25) - atan(1) ≈ 0.1107 (0.7x ≈ 0.0775).
        // For portrait (0.4): horizontal spare = atan(0.5) - atan(0.4) ≈ 0.0831 (0.7x ≈ 0.0582).
        // For wide (2.5): horizontal spare = atan(3.125) - atan(2.5) ≈ 0.0708 (0.7x ≈ 0.0496).
        // A 0.068 rad turn fits square (800x800) but exceeds both portrait (400x1000) and wide (1000x400).
        expect(runTurn(800, 800, 0.068)).toBe(true);
        expect(runTurn(400, 1000, 0.068)).toBe(false);
        expect(runTurn(1000, 400, 0.068)).toBe(false);
    });

    it("keeps page lastUsedFrame monotonic across multiple bindings and ignores non-resident pages", () => {
        const asset = makeAsset([
            { id: 0, state: "gpu-resident", lastUsedFrame: 8 },
            { id: 1, state: "gpu-resident", lastUsedFrame: 20 },
            { id: 2, state: "evicting", lastUsedFrame: 5 },
        ]);
        enableMeshLoDSelectionReuse(asset);
        const stateA = createMeshLoDGpuBatchState();
        const stateB = createMeshLoDGpuBatchState();
        const camera = makeCamera();
        const frame = makeFrame();
        const instances = [makeInstance([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 50, 1])];

        // Binding A settles at frames 1..6 and binding B settles at frames 5..10.
        const settledA = settle(asset, stateA, instances, frame, camera, 1);
        settledA.drawn = { vertices: 3, pages: [0, 1, 2] };
        const settledB = settle(asset, stateB, instances, frame, camera, 5);
        settledB.drawn = { vertices: 3, pages: [0, 1, 2] };

        const policy = asset._runtime._reuseSelection!;
        // Binding B reuses on frame 11 (previous.lastFrame = 10):
        // - page 0 advances from 8 to 10
        // - page 1 stays at 20 (never regresses to 10)
        // - page 2 is "evicting" so stays at 5
        expect(policy(stateB, instances, frame, camera, 11).keep).toBe(true);
        expect(asset._runtime.gpu.pages[0]!.lastUsedFrame).toBe(10);
        expect(asset._runtime.gpu.pages[1]!.lastUsedFrame).toBe(20);
        expect(asset._runtime.gpu.pages[2]!.lastUsedFrame).toBe(5);

        // Binding A reuses on frame 7 (previous.lastFrame = 6): must not regress page 0 from 10 back to 6.
        expect(policy(stateA, instances, frame, camera, 7).keep).toBe(true);
        expect(asset._runtime.gpu.pages[0]!.lastUsedFrame).toBe(10);
        expect(asset._runtime.gpu.pages[1]!.lastUsedFrame).toBe(20);
    });
});
