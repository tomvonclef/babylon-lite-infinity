# Welcome to Babylon-Lite-Infinity

[**Babylon-Lite-Infinity**](https://github.com/tomvonclef/babylon-lite-infinity) is a WebGPU-first fork of
[Babylon Lite](https://github.com/BabylonJS/Babylon-Lite). It explores how to move through a large world
such as Knox3D while keeping only the active blocks in memory.

The fork extends MeshLoD registration so an application can add new assets and materials to a running
scene. Each asset streams finer geometry within its own page budget. The application chooses blocks,
shares assets across them, and releases assets after their last use. Bounding memory across the entire
world remains an application responsibility.

Start with the [local build](01-getting-started.md#1-install) and the
[block streaming example](../../README.md#streaming-a-block). The engine comparisons below describe
upstream Babylon Lite. They do not measure this fork or its behavior during block streaming.

---

## TL;DR — Which engine should I use?

| If you want…                                                                                  | Choose           |
| --------------------------------------------------------------------------------------------- | ---------------- |
| The smallest possible bundle size, the highest performance, ship-only-what-you-use            | **Babylon Lite** |
| The broadest feature set, WebGL **and** WebGPU support, and rock-solid backward compatibility | **Babylon.js**   |
| To **learn 3D on the modern web** from a clean, classless API                                 | **Babylon Lite** |
| To ship a **production app today** that depends on the full Babylon feature set               | **Babylon.js**   |

Still unsure? Jump to the [decision tree](#choosing-your-engine) below.

---

## What is Babylon Lite?

Babylon Lite is a ground-up rethink of a 3D engine for the modern web. A few ideas define it:

- **WebGPU exclusive.** Zero WebGL fallback, no legacy wrappers, no abstraction layers for older APIs. Lite is built entirely around WebGPU paradigms — render pipelines, compute shaders, bind groups, and command buffers.
- **No classes — pure data + functions.** Cameras, lights, meshes, and materials are plain state objects. Behavior lives in standalone, tree-shakable functions like `getViewMatrix(camera)` and `addToScene(scene, entity)`. Nothing carries hidden references, which means trivial serialization, zero circular dependencies, and maximum dead-code elimination.
- **Obsessively tree-shakable.** Every optional feature is an isolated module, dynamically imported only when a scene actually uses it. **Unused features cost zero bytes.** A simple scene ships a handful of KB; a complex PBR + IBL scene only pays for what it touches.
- **Modern toolchain.** Built on Vite, with WGSL shader minification in production bundles and strict, modern TypeScript throughout.

### Visually compatible — pixel-perfect with Babylon.js

Babylon Lite targets the same visual output as Babylon.js. The parity harness compares a rendered
scene with a saved Babylon.js reference using the mean absolute difference (MAD) per color channel
on a 0–255 scale. Each scene has its own threshold.

---

## The numbers

Upstream Babylon Lite reported these comparisons across its parity suite of 100+ scenes.

| Metric                       | Babylon Lite vs Babylon.js                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------------------------ |
| **Bundle size** (gzipped JS) | **~19× smaller** on average (~30× smaller uncompressed); up to **50× smaller** on focused scenes |
| **Frame time** (RAF CPU)     | **~3–4× faster**                                                                                 |
| **Startup time**             | **~2.5× faster**                                                                                 |
| **Memory**                   | **~5× less**                                                                                     |
| **Visual output**            | Pixel-identical (median MAD 0.05)                                                                |

For the BoomBox PBR scene below, that's **34 KB vs 675 KB** gzipped (84.5 KB vs 2.8 MB raw) — the same image, a fraction of the download.

### Same scene, side by side

![Babylon Lite and Babylon.js rendering the identical BoomBox PBR scene side by side, annotated with bundle size and frame time](images/parity-side-by-side.png)

> _Left: Babylon Lite. Right: Babylon.js. Same model, same lights, same IBL — identical result, at a fraction of the size._

---

## The same scene in both engines

Moving a scene to Babylon Lite is meant to feel familiar. The API is different — there are no classes, and behavior lives in standalone functions rather than methods — but it is still similar in **shape and naming**, so the concepts carry over directly.

Here is the exact same BoomBox PBR scene shown above, in both engines.

### Babylon.js

```typescript
import { WebGPUEngine } from "@babylonjs/core/Engines/webgpuEngine";
import "@babylonjs/core/Helpers/sceneHelpers";
import { HemisphericLight } from "@babylonjs/core/Lights/hemisphericLight";
import { SceneLoader } from "@babylonjs/core/Loading/sceneLoader";
import { CubeTexture } from "@babylonjs/core/Materials/Textures/cubeTexture";
import { Vector3 } from "@babylonjs/core/Maths/math.vector";
import { Scene } from "@babylonjs/core/scene";
import "@babylonjs/loaders/glTF";

const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
const engine = new WebGPUEngine(canvas, { antialias: true, adaptToDeviceRatio: true });
await engine.initAsync();
const scene = new Scene(engine);

const light = new HemisphericLight("hemi", new Vector3(0, 1, 0), scene);
light.intensity = 1.0;

await SceneLoader.ImportMeshAsync("", "https://playground.babylonjs.com/scenes/", "BoomBox.glb", scene);
scene.environmentTexture = new CubeTexture("https://assets.babylonjs.com/core/environments/environmentSpecular.env", scene);
scene.createDefaultCamera(true, true, true);
scene.createDefaultEnvironment({ createSkybox: true, createGround: true, skyboxSize: 1000 });

engine.runRenderLoop(() => scene.render());
```

### Babylon Lite

```typescript
import {
    createEngine,
    createSceneContext,
    createDefaultCamera,
    createHemisphericLight,
    loadGltf,
    loadEnvironment,
    addToScene,
    attachControl,
    registerScene,
    startEngine,
} from "@babylonjs/lite";

const canvas = document.getElementById("renderCanvas") as HTMLCanvasElement;
const engine = await createEngine(canvas);
const scene = createSceneContext(engine);

addToScene(scene, createHemisphericLight([0, 1, 0], 1.0));
addToScene(scene, await loadGltf(engine, "https://playground.babylonjs.com/scenes/BoomBox.glb"));
await loadEnvironment(scene, "https://assets.babylonjs.com/core/environments/environmentSpecular.env", {
    groundTextureUrl: "https://assets.babylonjs.com/core/environments/backgroundGround.png",
    skyboxUrl: "https://assets.babylonjs.com/core/environments/backgroundSkybox.dds",
    skyboxSize: 1000,
});

const cam = createDefaultCamera(scene);
attachControl(cam, canvas, scene);

await registerScene(scene);
await startEngine(engine);
```

Notice the shape is the same: create an engine, build a scene, add a light, load a glTF, set up the environment and camera, then run. The difference is that Lite hands you **plain data plus tree-shakable functions** instead of classes and methods — which is exactly what lets the bundler strip everything you don't use.

> Want to run this without installing anything? Paste it into the **[Lite Playground](https://liteplayground.babylonjs.com)** and hit Run. See the **[Playground guide](04-playground.md)** for a tour.

> Ready to port a real scene? See the **[Porting Guide](03-porting-guide.md)** for a full side-by-side API map.

---

## Choosing your engine

Use this decision tree to find your starting point. There are no wrong answers — and because the APIs share the same shape, you can switch later knowing the pixels won't change.

```mermaid
flowchart TD
    A([Which engine is right for me?]) --> B{New to Babylon<br/>or 3D on the web?}
    B -- Yes --> LITE[Use Babylon Lite]
    B -- No --> C{Need to support<br/>WebGL / older browsers?}

    C -- No, WebGPU is fine --> D{Do you rely on a feature<br/>Lite doesn't have yet?}
    D -- Yes --> BJS[Use Babylon.js]

    C -- Yes --> BJS
    D -- No / not sure --> LITE

    classDef lite fill:#bf1313,stroke:#7a0c0c,color:#fff;
    classDef bjs fill:#2a2a2a,stroke:#000,color:#fff;
    class LITE lite;
    class BJS bjs;
```

### In plain language

**Reach for Babylon Lite when:**

- You're **just starting your Babylon journey** — Lite's clean, classless API is a great first step, and the concepts transfer directly to Babylon.js later.
- **Bundle size matters** — landing pages, embeds, ads, e-commerce, mobile web, or anywhere every kilobyte counts.
- **Performance matters** — you want the fastest frames, quickest startup, and lowest memory on WebGPU hardware.
- You're targeting **modern browsers only** and don't need a WebGL fallback.

**Reach for Babylon.js when:**

- You need to support **WebGL or older browsers** — Lite is WebGPU-only by design.
- You depend on a **feature Lite doesn't cover yet** — Babylon.js has the broadest, most mature feature set in the ecosystem.
- You're shipping a **production app today** and want a stable, battle-tested API surface.
- You want the **full toolbox**: the complete editor, Playground, Sandbox, and the entire extension ecosystem.

Babylon.js remains the right default for most projects today. Babylon Lite is the choice when you need the smallest bundle and the highest performance, with pixel-identical results.

---

## Good to know

A few honest notes so you can plan with confidence:

- **WebGPU only.** Lite runs anywhere WebGPU is available — Chrome and Edge 113+, and recent Firefox and Safari. There is no WebGL fallback, by design.
- **The API is young and may evolve.** Both upstream Lite and the fork are under active development.
- **Backward compatibility is not a first-class goal.** That is the deliberate trade that buys Lite its size and speed. Lite is intentionally narrower and more opinionated than Babylon.js.
- **One scene, one engine.** They are separate engines, so a given scene is built with one or the other. But because the APIs share the same shape — and assets like glTF, `.env`, and textures carry straight across — choosing the engine that fits a project is low-risk.

---

## Frequently asked questions

**Which browsers does it run on?**
Babylon Lite is WebGPU-only, so it runs anywhere WebGPU is available: Chrome and Edge 113+, and recent Firefox and Safari. There is no WebGL fallback by design.

**Which features does the fork focus on?**
Runtime block loading, shared MeshLoD assets and resource cleanup. The [Feature Comparison](02-feature-comparison.md) describes the broader Babylon Lite API.

**Can I mix Babylon.js and Babylon Lite in one project?**
A given scene is built with one engine or the other. Because the APIs are similar in shape, the concepts and assets (glTF, `.env`, textures) carry straight across when you choose which engine fits a project.

**Is it production-ready? Is the API stable?**
Babylon-Lite-Infinity is experimental. Pin the revision you test and validate your application's loading, unloading and memory use.

**Does pixel-perfect mean exactly identical?**
The parity tests allow small differences within each scene's MAD threshold.

---

## Next steps

- 🚀 **[Getting Started](01-getting-started.md)** — install Lite, learn the mental model, and render your first scene.
- 🛝 **[Lite Playground](04-playground.md)** — try Lite in your browser with zero setup: edit, run, and share snippets live.
- 🔁 **[Porting Guide](03-porting-guide.md)** — translate a Babylon.js scene to Babylon Lite, side by side.
- 📊 **[Feature Comparison](02-feature-comparison.md)** — the full Lite-vs-Babylon.js feature matrix, so you can see exactly what's covered, partial, or missing.
- 🧱 **[Architecture docs](architecture/00-overview.md)** — deep dives into the engine internals.
- 🧪 **[Headless (Null Engine)](05-headless-null-engine.md)** — run Lite without a GPU for server-side physics and deterministic simulation.
- 🔍 **[Inspector Lite](08-inspector.md)** — inspect scenes and debug your running Lite application.
- 🫱 **[Right-Handed Coordinate System](07-right-handed-system.md)** — compile Lite right-handed, like Babylon.js's `useRightHandedSystem`, at zero cost.
- 🌐 **[Babylon-Lite-Infinity](https://github.com/tomvonclef/babylon-lite-infinity)** — explore the fork and [review proposed changes](https://github.com/tomvonclef/babylon-lite-infinity/pulls).
