import type { Renderable } from "../../render/renderable.js";
import type { PbrMaterialProps } from "./pbr-material.js";
import type { getOrCreatePbrPipeline } from "./pbr-pipeline.js";

/** @internal What every PBR renderable of one variant binds its pipelines from. */
export type PbrPipelineBindings = Parameters<typeof getOrCreatePbrPipeline>[2];

/** @internal Told what each new PBR renderable binds its pipelines from. Like `pbrBindingDecorator`, these live bindings sit
 *  outside the lazy builder's namespace, so they are constant null, and every use folds away, unless a feature installs them. */
export let pbrPipelineRecipe: ((renderable: Renderable, bindings: PbrPipelineBindings, material: PbrMaterialProps) => void) | null = null;

/** @internal Takes a pipeline's descriptor and cache key in place of the device, and returns what stands in for the pipeline. */
export let pbrPipelineCapture: ((descriptor: GPURenderPipelineDescriptor, key: string) => GPURenderPipeline) | null = null;

/** @internal */
export function _installPbrPipelineRecipe(tell: NonNullable<typeof pbrPipelineRecipe>): void {
    pbrPipelineRecipe = tell;
}

/** @internal Capture the PBR pipelines that `build` would create synchronously. */
export function _withPbrPipelineCapture(capture: NonNullable<typeof pbrPipelineCapture>, build: () => void): void {
    pbrPipelineCapture = capture;
    try {
        build();
    } finally {
        pbrPipelineCapture = null;
    }
}
