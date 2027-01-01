/** Optional GPU selection reuse for slow cameras in metre-scale scenes.
 *  Adapted from Sunsphere Explorer's Babylon Lite 1.48.0 patch. */
import type { Camera } from "../camera/camera.js";
import type { MeshLoDAsset } from "./mesh-lod.js";
import type { MeshLoDGpuBatchState, MeshLoDGpuDraw, MeshLoDGpuFrameParams, MeshLoDGpuInstanceInput } from "./mesh-lod-selection-gpu.js";

interface Selection {
    readonly frame: MeshLoDGpuFrameParams;
    readonly key: number[];
    readonly eye: Float64Array;
    readonly fresh: number;
    lastFrame: number;
    waited: number;
    drawn?: MeshLoDGpuDraw;
    keep: boolean;
}

/** @internal One record per binding, including shadow passes. */
export type MeshLoDReuse = (
    state: MeshLoDGpuBatchState,
    instances: readonly MeshLoDGpuInstanceInput[],
    frame: MeshLoDGpuFrameParams,
    camera: Camera,
    sourceFrame: number
) => Selection;

const margin = 4;
const wider = 1.25;

// Distance to the transformed box, including reflected and non-uniformly scaled blocks.
function distance(asset: MeshLoDAsset, instance: MeshLoDGpuInstanceInput, eye: ArrayLike<number>): number {
    const { boundsMin, boundsMax } = asset.metadata;
    const m = instance.worldMatrix;
    let squared = 0;
    for (let i = 0; i < 3; i++) {
        let low = m[12 + i]! - eye[12 + i]!,
            high = low;
        for (let j = 0; j < 3; j++) {
            const scale = m[4 * j + i]!,
                a = boundsMin[j]! * scale,
                b = boundsMax[j]! * scale;
            low += Math.min(a, b);
            high += Math.max(a, b);
        }
        squared += Math.max(0, low, -high) ** 2;
    }
    return Math.sqrt(squared);
}

function withinView(asset: MeshLoDAsset, instances: readonly MeshLoDGpuInstanceInput[], camera: Camera, was: Float64Array, frame: MeshLoDGpuFrameParams): boolean {
    const now = camera.worldMatrix;
    const moved = Math.hypot(now[12]! - was[12]!, now[13]! - was[13]!, now[14]! - was[14]!);
    if (moved > margin) {
        return false;
    }
    let turned = 0;
    for (let i = 0; i < 12; i += 4) {
        turned = Math.max(turned, Math.hypot(now[i]! - was[i]!, now[i + 1]! - was[i + 1]!, now[i + 2]! - was[i + 2]!));
    }
    if (camera.ortho) {
        return turned <= 1e-6;
    }
    const up = Math.tan(camera.fov / 2);
    const spare = (t: number) => Math.atan(t * wider) - Math.atan(t);
    if (turned > 0.7 * Math.min(spare(up), spare((up * frame.targetWidth) / frame.targetHeight))) {
        return false;
    }
    return moved <= 0.2 || instances.every((instance) => !instance.visible || moved <= 0.04 * distance(asset, instance, now));
}

/** Reuse stable GPU selections and draw confirmed vertex counts directly. Call after
 *  loading a metre-scale asset. Trades extra geometry near the edges of the view
 *  and slightly delayed detail changes for less compute. CPU selection is unchanged. */
export function enableMeshLoDSelectionReuse(asset: MeshLoDAsset): void {
    const runtime = asset._runtime;
    const records = new WeakMap<MeshLoDGpuBatchState, Selection>();
    runtime._reuseSelection = (state, instances, frame, camera, sourceFrame) => {
        const previous = records.get(state);
        const key = [
            runtime.gpuSelection!.residencyEpoch,
            runtime.generation,
            runtime._selectionEpoch,
            frame.debugMode ?? 0,
            frame.screenSpaceError,
            frame.lodHysteresis,
            frame.targetWidth,
            frame.targetHeight,
            +!!frame.coneCull,
            +!!frame.worldOrigin,
            ...camera._projCache,
        ];
        for (const instance of instances) {
            key.push(instance._instanceId, instance._selectionVersion ?? 0, instance.worldMatrixVersion, +instance.visible, instance.screenSpaceError ?? 0);
        }
        const stable = previous && previous.lastFrame + 1 === sourceFrame && previous.key.length === key.length && key.every((value, i) => value === previous.key[i]);
        if (stable && previous.fresh === 0 && withinView(asset, instances, camera, previous.eye, frame) && (previous.drawn || ++previous.waited <= 12)) {
            // No readback will report these pages again. Renew them to the last submitted
            // frame, which drew this selection, so an abort has nothing to undo.
            for (const id of previous.drawn?.pages ?? []) {
                const page = runtime.gpu.pages[id];
                if (page?.state === "gpu-resident") {
                    page.lastUsedFrame = Math.max(page.lastUsedFrame, previous.lastFrame);
                }
            }
            previous.lastFrame = sourceFrame;
            previous.keep = true;
            return previous;
        }
        // Never modify the camera's cached view-projection or the actual drawing frustum.
        const wide = Float64Array.from(frame.viewProjection);
        if (!camera.ortho) {
            for (let i = 0; i < 16; i += 4) {
                wide[i] = wide[i]! / wider;
                wide[i + 1] = wide[i + 1]! / wider;
            }
        }
        const next: Selection = {
            key,
            eye: Float64Array.from(camera.worldMatrix),
            lastFrame: sourceFrame,
            fresh: stable ? Math.max(0, previous.fresh - 1) : 5,
            waited: 0,
            keep: false,
            frame: { ...frame, viewProjection: wide, frustumMargin: margin, coneCull: false },
        };
        records.set(state, next);
        return next;
    };
}
