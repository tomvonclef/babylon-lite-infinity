import type { SceneContext } from "./scene-core.js";
import { _reportRuntimeBuildError, processMaterialSwaps } from "./scene-material-swap.js";

/**
 * Wait for runtime builds after `registerScene()`. This includes new meshes,
 * material assignments, MeshLoD batches, billboards, depth-hosted sprite
 * layers, text and particle systems.
 *
 * An on-demand renderer can await this before drawing a newly added block.
 * MeshLoD builds a new asset/material pair asynchronously. Adding another
 * instance to a live batch reuses it. Fine geometry pages can keep streaming
 * after the batch is ready.
 *
 * Meshes still queued for the next frame are handed to the build here, so no frame has to be
 * rendered first. Builds started while waiting are waited for too.
 *
 * Errors do not reject: as with continuous rendering, they are thrown from the next rendered frame.
 * That covers failed builds, a failed load of the runtime build code, and a rebuild that throws
 * while the queue is drained (the mesh then stays queued, and the next frame retries it after
 * throwing that error).
 *
 * Explicit rebuild APIs such as `rebuildMaterial()` return their own promise; await it separately.
 * Before the scene is registered this resolves immediately; await `registerScene()` for the initial
 * build.
 */
export async function whenSceneBuildsComplete(scene: SceneContext): Promise<void> {
    let drain: Promise<void> | undefined;
    let attached: Promise<unknown> | undefined;
    let drainQueue = true;
    for (;;) {
        if (scene._z) {
            return;
        }
        if (drainQueue && scene._built && scene._materialSwapQueue.length) {
            // Returns early (leaving the queue) while an exclusive build is running; the next pass retries.
            try {
                void processMaterialSwaps(scene);
            } catch (error) {
                // A rebuild threw synchronously. Deliver this error from the next frame: its retry (the queue still
                // holds the meshes) may succeed, e.g. after an `onBeforeRender` callback fixed the cause, and would
                // then never surface it. Draining again here would only repeat it.
                _reportRuntimeBuildError(scene, error);
                drainQueue = false;
            }
        }
        const next = scene._swapDrain;
        const attach = scene._renderableAttach;
        const inFlight = scene._runtimeBuilds?.inFlight() ?? [];
        if (next === drain && attach === attached && !inFlight.length) {
            return;
        }
        drain = next;
        attached = attach;
        await Promise.allSettled([next, attach, ...inFlight]);
    }
}
