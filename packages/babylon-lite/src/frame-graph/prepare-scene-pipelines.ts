import type { EngineContext } from "../engine/engine.js";
import { retireGpuResources } from "../engine/gpu-resource-retirement.js";
import type { Renderable } from "../render/renderable.js";
import type { SceneContext } from "../scene/scene-core.js";
import type { RenderTask } from "./render-task.js";
import type { RenderTaskBase } from "./render-task-base.js";
import { prepareTaskRenderables } from "./render-task-transaction.js";
import { _getShadowTaskCasterMeshes } from "./shadow-inputs.js";

/** @internal Tell a render task from a render target or another kind of task. */
export function _isRenderTask(value: unknown): value is RenderTaskBase {
    if (!value || typeof value !== "object") {
        return false;
    }
    return "_renderables" in value && "_targetSignature" in value;
}

function isExplicitTask(task: RenderTaskBase): task is RenderTask {
    return "_pendingMeshes" in task;
}

function nestedTasks(value: unknown): readonly unknown[] {
    if (!value || typeof value !== "object") {
        return [];
    }
    const state = value as { _task?: unknown; _tasks?: readonly unknown[]; _staticTasks?: readonly unknown[] };
    return [state._task, ...(state._tasks ?? []), ...(state._staticTasks ?? [])];
}

/** @internal Call `prepare` for every renderable that each render task of a registering scene will draw, shadow tasks
 *  included, and wait for all of it. `sceneOwned` tells a scene renderable from one built for a task alone. Failures are
 *  reported as `family`'s and swallowed: the first bind still compiles synchronously. */
export async function _prepareScenePipelines(
    engine: EngineContext,
    scene: SceneContext,
    family: string,
    prepare: (task: RenderTaskBase, renderable: Renderable, sceneOwned: boolean) => Promise<void> | undefined
): Promise<void> {
    const tasks: unknown[] = [...scene._frameGraph._tasks];
    if (scene._frameGraph._tasks.some((task) => task.name === "shadow")) {
        for (const light of scene.lights) {
            const generator = light.shadowGenerator;
            const casterMeshes = generator ? _getShadowTaskCasterMeshes(generator) : undefined;
            if (generator?._ensureShadowTaskState && casterMeshes && !generator._preloadPending) {
                tasks.push(generator._ensureShadowTaskState(engine, scene, casterMeshes));
            }
        }
    }

    const seen = new Set<unknown>();
    const preparations: Promise<void>[] = [];
    const preparationsToDispose: (() => void)[] = [];
    try {
        while (tasks.length) {
            const candidate = tasks.pop();
            if (!candidate || seen.has(candidate)) {
                continue;
            }
            seen.add(candidate);
            tasks.push(...nestedTasks(candidate));
            if (!_isRenderTask(candidate)) {
                continue;
            }
            const prepared = isExplicitTask(candidate) ? prepareTaskRenderables(candidate) : undefined;
            if (prepared) {
                preparationsToDispose.push(prepared.dispose);
            }
            const selected = prepared?.renderables ?? candidate._renderables;
            const renderables = selected.length || candidate._config.autoMirror === false ? selected : candidate.scene._renderables;
            const sceneRenderables = renderables === candidate.scene._renderables ? null : new Set(candidate.scene._renderables);
            for (const renderable of renderables) {
                const preparation = prepare(candidate, renderable, !sceneRenderables || sceneRenderables.has(renderable));
                if (preparation) {
                    preparations.push(preparation);
                }
            }
        }
    } finally {
        const failures = new Set<unknown>();
        for (const result of await Promise.allSettled(preparations)) {
            if (result.status === "rejected") {
                failures.add(result.reason);
            }
        }
        for (const failure of failures) {
            console.error(`Async ${family} pipeline preparation failed; the synchronous first-bind fallback remains available.`, failure);
        }
        // Behind the first frame, not now: until the tasks have recorded, these renderables may be all that holds a
        // material's textures, and the last release destroys a texture.
        for (const dispose of preparationsToDispose) {
            retireGpuResources(engine, dispose);
        }
    }
}
