import { afterEach, describe, expect, it, vi } from "vitest";

import type { EngineContext } from "../../../packages/babylon-lite/src/engine/engine.js";
import { disposeGpuResourceRetirements } from "../../../packages/babylon-lite/src/engine/gpu-resource-retirement.js";
import { createRenderTarget } from "../../../packages/babylon-lite/src/engine/render-target.js";
import { addTask } from "../../../packages/babylon-lite/src/frame-graph/frame-graph-actions.js";
import { addMeshToTask, createRenderTask, type RenderTask } from "../../../packages/babylon-lite/src/frame-graph/render-task.js";
import { enableRenderTaskMeshRefresh } from "../../../packages/babylon-lite/src/frame-graph/render-task-mesh-refresh.js";
import { createHemisphericLight } from "../../../packages/babylon-lite/src/light/hemispheric.js";
import { addPbrMeshToTaskWhenReady, enableAsyncPbrPipelineCompilation } from "../../../packages/babylon-lite/src/material/pbr/enable-async-pbr-pipeline-compilation.js";
import { createPbrMaterial, type PbrMaterialProps } from "../../../packages/babylon-lite/src/material/pbr/pbr-material.js";
import { clearPbrPipelineCache } from "../../../packages/babylon-lite/src/material/pbr/pbr-pipeline.js";
import { enableAsyncShaderPipelineCompilation } from "../../../packages/babylon-lite/src/material/shader/enable-async-shader-pipeline-compilation.js";
import { createShaderMaterial } from "../../../packages/babylon-lite/src/material/shader/shader-material.js";
import type { Mesh } from "../../../packages/babylon-lite/src/mesh/mesh.js";
import { setAlphaToCoverage } from "../../../packages/babylon-lite/src/render/alpha-to-coverage.js";
import { clearSceneBGLCache } from "../../../packages/babylon-lite/src/render/scene-helpers.js";
import { disposeScene, registerScene } from "../../../packages/babylon-lite/src/scene/scene-core.js";
import { addToScene, createSceneContext, type SceneContext } from "../../../packages/babylon-lite/src/scene/scene.js";
import { wgsl } from "../../../packages/babylon-lite/src/shader/wgsl.js";
import type { Texture2D } from "../../../packages/babylon-lite/src/texture/texture-2d.js";

type Compile = (descriptor: GPURenderPipelineDescriptor) => Promise<GPURenderPipeline>;

function makeTexture(): Texture2D & { texture: { destroy: ReturnType<typeof vi.fn> } } {
    return { texture: { destroy: vi.fn(), createView: () => ({}) }, view: {}, sampler: {}, width: 1, height: 1 } as never;
}

function makeEngine(compile: Compile = async (descriptor) => ({ ...descriptor }) as unknown as GPURenderPipeline) {
    const same = <T>(descriptor: T): T => descriptor;
    const createRenderPipeline = vi.fn((descriptor: GPURenderPipelineDescriptor) => ({ ...descriptor }) as unknown as GPURenderPipeline);
    const createRenderPipelineAsync = vi.fn(compile);
    const device = {
        limits: {},
        features: new Set(),
        createBindGroupLayout: vi.fn(same),
        createPipelineLayout: vi.fn(same),
        createShaderModule: vi.fn(same),
        createRenderPipeline,
        createRenderPipelineAsync,
        createBindGroup: vi.fn(same),
        createSampler: vi.fn(same),
        createTexture: vi.fn(() => makeTexture().texture),
        createBuffer: vi.fn((descriptor: GPUBufferDescriptor) => {
            const storage = new ArrayBuffer(Number(descriptor.size));
            return { size: descriptor.size, destroy: vi.fn(), getMappedRange: () => storage, unmap: vi.fn() };
        }),
        queue: { writeBuffer: vi.fn(), writeTexture: vi.fn(), onSubmittedWorkDone: async () => undefined },
    } as unknown as GPUDevice;
    const engine = { _device: device, _disposables: [], _renderingContexts: [], canvas: { width: 64, height: 64 } } as unknown as EngineContext;
    Object.assign(engine, { engine });
    return { engine, createRenderPipeline, createRenderPipelineAsync };
}

function makeMesh(material: Mesh["material"]): Mesh {
    const worldMatrix = new Float32Array(16);
    worldMatrix[0] = worldMatrix[5] = worldMatrix[10] = worldMatrix[15] = 1;
    const buffer = () => ({ destroy: vi.fn() });
    return {
        material,
        children: [],
        receiveShadows: false,
        morphTargets: null,
        worldMatrix,
        worldMatrixVersion: 1,
        _gpu: { indexCount: 3, positionBuffer: buffer(), normalBuffer: buffer(), uvBuffer: buffer(), indexBuffer: buffer() },
    } as unknown as Mesh;
}

function makeScene(engine: EngineContext): { scene: SceneContext; task: (name: string, autoMirror?: boolean) => RenderTask } {
    const scene = createSceneContext(engine, { defaultRenderTask: false });
    addToScene(scene, createHemisphericLight([0, 1, 0]));
    const task = (name: string, autoMirror = true): RenderTask => {
        const rt = createRenderTarget({ format: "rgba8unorm", dFormat: "depth32float", samples: 1, size: { width: 64, height: 64 } });
        const made = createRenderTask({ name, rt, autoMirror }, engine, scene);
        addTask(scene, made);
        return made;
    };
    return { scene, task };
}

const textured = (texture = makeTexture()): PbrMaterialProps => createPbrMaterial({ baseColorTexture: texture, emissiveTexture: makeTexture() });
const drawn = (task: RenderTask): unknown[] => [...task._opaqueBindings, ...task._directBindings, ...task._transparentBindings].map((binding) => binding.renderable.mesh);

afterEach(() => {
    clearPbrPipelineCache();
    clearSceneBGLCache();
    vi.restoreAllMocks();
});

describe("async PBR pipeline compilation", () => {
    it("leaves an engine that did not opt in on the synchronous path", async () => {
        enableAsyncPbrPipelineCompilation(makeEngine().engine);
        const { engine, createRenderPipeline, createRenderPipelineAsync } = makeEngine();
        const { scene, task } = makeScene(engine);
        task("city");
        addToScene(scene, makeMesh(createPbrMaterial()));

        await registerScene(scene);

        expect(createRenderPipeline).toHaveBeenCalledOnce();
        expect(createRenderPipelineAsync).not.toHaveBeenCalled();
    });

    it("has every variant ready at registration, compiled once from the synchronous descriptor", async () => {
        const register = async (enabled: boolean) => {
            clearPbrPipelineCache();
            clearSceneBGLCache();
            const made = makeEngine();
            if (enabled) {
                enableAsyncPbrPipelineCompilation(made.engine);
            }
            const { scene, task } = makeScene(made.engine);
            const city = task("city");
            task("mirror");
            addToScene(scene, makeMesh(createPbrMaterial()));
            addToScene(scene, makeMesh(createPbrMaterial()));
            addToScene(scene, makeMesh(textured()));
            await registerScene(scene);
            expect(drawn(city)).toHaveLength(3);
            return made;
        };

        const blocking = await register(false);
        const ready = await register(true);

        expect(ready.createRenderPipeline).not.toHaveBeenCalled();
        expect(ready.createRenderPipelineAsync).toHaveBeenCalledTimes(2);
        expect(ready.createRenderPipelineAsync.mock.calls).toEqual(blocking.createRenderPipeline.mock.calls);
    });

    it("prepares both material families of one scene", async () => {
        const { engine, createRenderPipeline, createRenderPipelineAsync } = makeEngine();
        enableAsyncShaderPipelineCompilation(engine);
        enableAsyncPbrPipelineCompilation(engine);
        const { scene, task } = makeScene(engine);
        task("city");
        addToScene(scene, makeMesh(createPbrMaterial()));
        addToScene(
            scene,
            makeMesh(
                createShaderMaterial({
                    vertexSource: wgsl`@vertex fn mainVertex(input: VertexInput) -> @builtin(position) vec4f { return vec4f(input.position, 1); }`,
                    fragmentSource: wgsl`@fragment fn mainFragment() -> @location(0) vec4f { return vec4f(1); }`,
                    attributes: ["position"],
                })
            )
        );

        await registerScene(scene);

        expect(createRenderPipeline).not.toHaveBeenCalled();
        expect(createRenderPipelineAsync).toHaveBeenCalledTimes(2);
    });

    it("keeps the textures of a mesh that waits for registration in a task of its own", async () => {
        const { engine } = makeEngine();
        enableAsyncPbrPipelineCompilation(engine);
        const { scene, task } = makeScene(engine);
        task("city");
        addToScene(scene, makeMesh(createPbrMaterial()));
        const paint = task("paint", false);
        const texture = makeTexture();
        const mesh = makeMesh(createPbrMaterial());
        addMeshToTask(paint, mesh, { material: textured(texture) });

        await registerScene(scene);
        disposeGpuResourceRetirements(engine);

        expect(drawn(paint)).toEqual([mesh]);
        expect(texture.texture.destroy).not.toHaveBeenCalled();
    });

    it("adds a mesh to a live task once its pipeline is ready, and meshes of one variant share it", async () => {
        let finish = (): void => undefined;
        const gate = new Promise<void>((resolve) => (finish = resolve));
        const { engine, createRenderPipeline, createRenderPipelineAsync } = makeEngine(async (descriptor) => {
            await gate;
            return { ...descriptor } as unknown as GPURenderPipeline;
        });
        const { scene, task } = makeScene(engine);
        task("city");
        const paint = task("paint", false);
        addToScene(scene, makeMesh(createPbrMaterial()));
        await registerScene(scene);
        createRenderPipeline.mockClear();

        const texture = makeTexture();
        const [first, second] = [makeMesh(createPbrMaterial()), makeMesh(createPbrMaterial())];
        const added = [addPbrMeshToTaskWhenReady(paint, first, { material: textured(texture) }), addPbrMeshToTaskWhenReady(paint, second, { material: textured() })];
        await Promise.resolve();
        expect(drawn(paint)).toEqual([]);
        finish();
        await Promise.all(added);
        disposeGpuResourceRetirements(engine);

        expect(drawn(paint)).toEqual([first, second]);
        expect(createRenderPipeline).not.toHaveBeenCalled();
        expect(createRenderPipelineAsync).toHaveBeenCalledOnce();
        expect(texture.texture.destroy).not.toHaveBeenCalled();
    });

    it("keeps the pipeline of a bind that could not wait", async () => {
        let finish = (): void => undefined;
        const gate = new Promise<void>((resolve) => (finish = resolve));
        const { engine, createRenderPipeline } = makeEngine(async (descriptor) => {
            await gate;
            return { ...descriptor } as unknown as GPURenderPipeline;
        });
        const { scene, task } = makeScene(engine);
        task("city");
        const paint = task("paint", false);
        addToScene(scene, makeMesh(createPbrMaterial()));
        await registerScene(scene);
        createRenderPipeline.mockClear();

        const added = addPbrMeshToTaskWhenReady(paint, makeMesh(createPbrMaterial()), { material: textured() });
        addMeshToTask(paint, makeMesh(createPbrMaterial()), { material: textured() });
        const early = paint._opaqueBindings[0]!.pipeline;
        finish();
        await added;

        expect(createRenderPipeline).toHaveBeenCalledOnce();
        expect(paint._opaqueBindings).toHaveLength(2);
        expect(paint._opaqueBindings[1]!.pipeline).toBe(early);
    });

    it("reports a failed compilation and adds the mesh with the synchronous path", async () => {
        const reported = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const { engine, createRenderPipeline } = makeEngine(async () => {
            throw new Error("no memory");
        });
        const { scene, task } = makeScene(engine);
        task("city");
        const paint = task("paint", false);
        addToScene(scene, makeMesh(createPbrMaterial()));
        await registerScene(scene);
        createRenderPipeline.mockClear();

        const mesh = makeMesh(textured());
        await addPbrMeshToTaskWhenReady(paint, mesh);

        expect(reported).toHaveBeenCalledOnce();
        expect(drawn(paint)).toEqual([mesh]);
        expect(createRenderPipeline).toHaveBeenCalledOnce();
    });

    it("compiles one pipeline for materials that differ only in coverage on a single-sample target", async () => {
        const { engine, createRenderPipelineAsync } = makeEngine();
        const { scene, task } = makeScene(engine);
        task("city");
        const paint = task("paint", false);
        addToScene(scene, makeMesh(createPbrMaterial()));
        await registerScene(scene);

        const covered = textured();
        setAlphaToCoverage(covered, true);
        await Promise.all([covered, textured()].map((material) => addPbrMeshToTaskWhenReady(paint, makeMesh(createPbrMaterial()), { material })));

        expect(createRenderPipelineAsync).toHaveBeenCalledOnce();
    });

    it("lets a refreshing task follow a mesh that came without an override", async () => {
        const { engine } = makeEngine();
        const { scene, task } = makeScene(engine);
        task("city");
        const paint = task("paint", false);
        enableRenderTaskMeshRefresh(paint);
        addToScene(scene, makeMesh(createPbrMaterial()));
        await registerScene(scene);

        const mesh = makeMesh(createPbrMaterial());
        await addPbrMeshToTaskWhenReady(paint, mesh);
        const before = paint._renderables[0];
        mesh.material = textured();
        paint.record();

        expect(drawn(paint)).toEqual([mesh]);
        expect(paint._renderables[0]).not.toBe(before);
    });

    it("refuses a task that has not recorded, without touching the textures", async () => {
        const { engine } = makeEngine();
        const { scene, task } = makeScene(engine);
        task("city");
        addToScene(scene, makeMesh(createPbrMaterial()));
        await registerScene(scene);

        const texture = makeTexture();
        await expect(addPbrMeshToTaskWhenReady(task("paint", false), makeMesh(createPbrMaterial()), { material: textured(texture) })).rejects.toThrow("has recorded");
        expect(texture.texture.destroy).not.toHaveBeenCalled();
    });

    it("refuses a scene that has built no PBR mesh yet", async () => {
        const { engine } = makeEngine();
        const { task } = makeScene(engine);
        await expect(addPbrMeshToTaskWhenReady(task("paint", false), makeMesh(createPbrMaterial()))).rejects.toThrow("has not completed its initial build");
    });

    it("prepares depth-only shadow targets without a fragment stage", async () => {
        const { engine, createRenderPipeline, createRenderPipelineAsync } = makeEngine();
        enableAsyncPbrPipelineCompilation(engine);
        const { scene } = makeScene(engine);
        const shadowRt = createRenderTarget({ dFormat: "depth32float", samples: 1, size: { width: 64, height: 64 } });
        const shadowTask = createRenderTask({ name: "shadow", rt: shadowRt, autoMirror: true }, engine, scene);
        addTask(scene, shadowTask);
        addToScene(scene, makeMesh(createPbrMaterial()));

        await registerScene(scene);

        expect(createRenderPipeline).not.toHaveBeenCalled();
        expect(createRenderPipelineAsync).toHaveBeenCalledOnce();
        expect(createRenderPipelineAsync.mock.calls[0]![0].fragment).toBeUndefined();
        expect(createRenderPipelineAsync.mock.calls[0]![0].depthStencil?.format).toBe("depth32float");
    });

    it("compiles distinct pipelines for alpha-to-coverage materials on an MSAA target", async () => {
        const { engine, createRenderPipeline, createRenderPipelineAsync } = makeEngine();
        const { scene, task } = makeScene(engine);
        task("city");
        const msaaRt = createRenderTarget({ format: "rgba8unorm", dFormat: "depth32float", samples: 4, size: { width: 64, height: 64 } });
        const msaaTask = createRenderTask({ name: "msaa", rt: msaaRt, autoMirror: false }, engine, scene);
        addTask(scene, msaaTask);
        addToScene(scene, makeMesh(createPbrMaterial()));
        await registerScene(scene);
        createRenderPipeline.mockClear();

        const covered = textured();
        setAlphaToCoverage(covered, true);
        const plain = textured();
        await Promise.all([
            addPbrMeshToTaskWhenReady(msaaTask, makeMesh(createPbrMaterial()), { material: covered }),
            addPbrMeshToTaskWhenReady(msaaTask, makeMesh(createPbrMaterial()), { material: plain }),
        ]);

        expect(createRenderPipeline).not.toHaveBeenCalled();
        expect(createRenderPipelineAsync).toHaveBeenCalledTimes(2);
        const a2cFlags = createRenderPipelineAsync.mock.calls.map(([desc]) => Boolean(desc.multisample?.alphaToCoverageEnabled));
        expect(a2cFlags).toEqual([true, false]);
    });

    it("falls back cleanly when createRenderPipelineAsync rejects during registration and allows later retry", async () => {
        const reported = vi.spyOn(console, "error").mockImplementation(() => undefined);
        let shouldFail = true;
        const { engine, createRenderPipeline, createRenderPipelineAsync } = makeEngine(async (descriptor) => {
            if (shouldFail) {
                throw new Error("async compile rejected");
            }
            return { ...descriptor } as unknown as GPURenderPipeline;
        });
        enableAsyncPbrPipelineCompilation(engine);
        const { scene, task } = makeScene(engine);
        const city = task("city");
        const paint = task("paint", false);
        addToScene(scene, makeMesh(createPbrMaterial()));

        await registerScene(scene);

        expect(reported).toHaveBeenCalledOnce();
        expect(createRenderPipeline).toHaveBeenCalledOnce();
        expect(drawn(city)).toHaveLength(1);

        // A subsequent async prep for another target/variant succeeds cleanly after rejection.
        shouldFail = false;
        createRenderPipeline.mockClear();
        const mesh = makeMesh(textured());
        await addPbrMeshToTaskWhenReady(paint, mesh);
        expect(createRenderPipeline).not.toHaveBeenCalled();
        expect(createRenderPipelineAsync).toHaveBeenCalledTimes(2);
        expect(drawn(paint)).toEqual([mesh]);
    });

    it("skips adding a mesh if the scene or mesh is disposed while awaiting compilation", async () => {
        let finishScene = (): void => undefined;
        const sceneGate = new Promise<void>((resolve) => (finishScene = resolve));
        const { engine } = makeEngine(async (descriptor) => {
            await sceneGate;
            return { ...descriptor } as unknown as GPURenderPipeline;
        });
        const { scene, task } = makeScene(engine);
        task("city");
        const paint = task("paint", false);
        addToScene(scene, makeMesh(createPbrMaterial()));
        await registerScene(scene);

        const texture = makeTexture();
        const mesh = makeMesh(createPbrMaterial());
        const pending = addPbrMeshToTaskWhenReady(paint, mesh, { material: textured(texture) });
        await Promise.resolve();
        disposeScene(scene);
        finishScene();
        await pending;
        disposeGpuResourceRetirements(engine);

        expect(drawn(paint)).toEqual([]);

        // Also test mesh disposal while awaiting compilation on a live scene.
        let finishMesh = (): void => undefined;
        const meshGate = new Promise<void>((resolve) => (finishMesh = resolve));
        const second = makeEngine(async (descriptor) => {
            await meshGate;
            return { ...descriptor } as unknown as GPURenderPipeline;
        });
        const secondScene = makeScene(second.engine);
        secondScene.task("city");
        const secondPaint = secondScene.task("paint", false);
        addToScene(secondScene.scene, makeMesh(createPbrMaterial()));
        await registerScene(secondScene.scene);

        const disposedMesh = makeMesh(createPbrMaterial());
        const pendingMesh = addPbrMeshToTaskWhenReady(secondPaint, disposedMesh, { material: textured() });
        await Promise.resolve();
        disposedMesh._disposed = true;
        finishMesh();
        await pendingMesh;
        disposeGpuResourceRetirements(second.engine);

        expect(drawn(secondPaint)).toEqual([]);
    });
});
