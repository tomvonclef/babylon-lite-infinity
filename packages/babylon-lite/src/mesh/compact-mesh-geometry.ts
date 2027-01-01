import type { Mesh } from "./mesh.js";

/**
 * Free RAM that meshes hold without using it. Everything {@link getMeshGeometry} returns stays available.
 *
 * A loader's CPU arrays can be small views of one large buffer: the whole unpacked file, with its
 * quantized originals. Each view keeps all of it alive. This gives every retained array a buffer of its
 * own, and meshes that shared an array share the copy.
 *
 * Call it for static models, once their meshes are loaded and before cloning them, with all meshes of
 * the file at once. Anything that still views the old buffer keeps it alive, and then the copies only
 * add to it. Skeletons, animations and morph targets do that, so leave out models that have them. Leave
 * out interleaved glTF meshes too: this would unpack the arrays that they create on demand.
 */
export function compactMeshGeometry(meshes: Iterable<Mesh>): void {
    const copies = new Map<ArrayBufferView, ArrayBufferView>();
    const compact = <T extends Float32Array | Uint16Array | Uint32Array>(view: T): T => {
        if (view.byteLength === view.buffer.byteLength) {
            return view;
        }
        let copy = copies.get(view) as T | undefined;
        if (!copy) {
            copy = view.slice() as T;
            copies.set(view, copy);
        }
        return copy;
    };
    for (const mesh of meshes) {
        mesh._cpuPositions &&= compact(mesh._cpuPositions);
        mesh._cpuNormals &&= compact(mesh._cpuNormals);
        mesh._cpuUvs &&= compact(mesh._cpuUvs);
        mesh._cpuUv2s &&= compact(mesh._cpuUv2s);
        mesh._cpuTangents &&= compact(mesh._cpuTangents);
        mesh._cpuColors &&= compact(mesh._cpuColors);
        mesh._cpuIndices &&= compact(mesh._cpuIndices);
        mesh._cpuGpuIndices &&= compact(mesh._cpuGpuIndices);
    }
}
