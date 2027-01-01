import { describe, expect, it } from "vitest";

import { compactMeshGeometry } from "../../../packages/babylon-lite/src/mesh/compact-mesh-geometry";
import { getMeshGeometry } from "../../../packages/babylon-lite/src/mesh/get-mesh-geometry";
import type { Mesh } from "../../../packages/babylon-lite/src/mesh/mesh";

/** A triangle whose arrays are views of one unpacked file, as the glTF loader leaves them. */
function loadedMesh(): { mesh: Mesh; file: ArrayBuffer } {
    const file = new ArrayBuffer(4096);
    const positions = new Float32Array(file, 1024, 9);
    positions.set([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const normals = new Float32Array(file, 1100, 9);
    normals.set([0, 0, 1, 0, 0, 1, 0, 0, 1]);
    const uvs = new Float32Array(file, 1200, 6);
    uvs.set([0, 0, 1, 0, 0, 1]);
    const indices = new Uint32Array(file, 1300, 3);
    indices.set([0, 1, 2]);
    return { file, mesh: { _cpuPositions: positions, _cpuNormals: normals, _cpuUvs: uvs, _cpuUv2s: null, _cpuIndices: indices } as unknown as Mesh };
}

/** The arrays that only some meshes have. */
function addOptionalArrays(mesh: Mesh, file: ArrayBuffer): void {
    mesh._cpuUv2s = new Float32Array(file, 1400, 6).fill(0.25);
    mesh._cpuTangents = new Float32Array(file, 1500, 12).fill(0.5);
    mesh._cpuColors = new Float32Array(file, 1600, 12).fill(0.75);
    mesh._cpuGpuIndices = new Uint16Array(file, 1700, 3).fill(2);
}

describe("compactMeshGeometry", () => {
    it("lets go of the file's buffer and keeps the geometry", () => {
        const { mesh, file } = loadedMesh();
        const before = getMeshGeometry(mesh);

        compactMeshGeometry([mesh]);

        expect(getMeshGeometry(mesh)).toEqual(before);
        for (const view of [mesh._cpuPositions!, mesh._cpuNormals!, mesh._cpuUvs!, mesh._cpuIndices!]) {
            expect(view.buffer).not.toBe(file);
            expect(view.buffer.byteLength).toBe(view.byteLength);
        }
        expect(mesh._cpuUv2s).toBeNull();
        expect(mesh._cpuColors).toBeUndefined();
    });

    it("copies the optional arrays too", () => {
        const { mesh, file } = loadedMesh();
        addOptionalArrays(mesh, file);
        const arrays = (): (Float32Array | Uint16Array | Uint32Array)[] => [mesh._cpuUv2s!, mesh._cpuTangents!, mesh._cpuColors!, mesh._cpuGpuIndices!];
        const before = arrays();

        compactMeshGeometry([mesh]);

        expect(arrays()).toEqual(before);
        for (const view of arrays()) {
            expect(view.buffer.byteLength).toBe(view.byteLength);
        }
    });

    it("keeps meshes sharing what they shared", () => {
        const { mesh } = loadedMesh();
        const twin = { ...mesh } as Mesh;

        compactMeshGeometry([mesh, twin]);

        expect(twin._cpuPositions).toBe(mesh._cpuPositions);
        expect(twin._cpuIndices).toBe(mesh._cpuIndices);
    });

    it("leaves an array alone that fills its buffer", () => {
        const positions = new Float32Array(9);
        const mesh = { _cpuPositions: positions } as unknown as Mesh;

        compactMeshGeometry([mesh]);

        expect(mesh._cpuPositions).toBe(positions);
    });
});
