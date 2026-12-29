import { vi } from "vitest";
import { createBlockStream, updateBlockStream, confirmBlockFrame } from "../../../../packages/babylon-lite/src/block-streaming/stream.js";
import type { BlockCandidate, BlockOptions, BlockView } from "../../../../packages/babylon-lite/src/block-streaming/types.js";
import { createMockEngine } from "../mesh-lod/fixtures/gpu-mock.js";

export function tile(key: string, x = 0, source = key): BlockCandidate<string> {
    return { key, source, data: key, sourceBytes: 10, placementBytes: 3, bounds: { min: [x, 0, 0], max: [x + 1, 1, 1] } };
}
export function view(x = 0, z = 0, id = "main"): BlockView {
    return { id, focus: [x, 0, z], bounds: { min: [x, 0, z], max: [x, 1, z] } };
}

export function deferred<T>() {
    let resolve!: (t: T) => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<T>((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
}
export function fixture(overrides: Partial<BlockOptions<string, string, string>> = {}) {
    let tiles: BlockCandidate<string>[] = [];
    const calls: string[] = [];
    const o: BlockOptions<string, string, string> = {
        budgetBytes: 100,
        maxViews: 2,
        maxCandidates: 24,
        maxPlacements: 8,
        maxSourcesLoading: 4,
        maxPlacementsLoading: 4,
        warmDistance: 1,
        retainDistance: 3,
        maxPredictions: 2,
        leadSeconds: 1,
        maxLeadDistance: 40,
        query: (_, emit) => {
            for (const block of tiles) {
                if (!emit(block)) {
                    break;
                }
            }
        },
        prepare: vi.fn(async (b) => b.source),
        stage: vi.fn(async (b) => b.key),
        show: (p) => calls.push("show " + p),
        remove: (p) => calls.push("remove " + p),
        release: (a) => calls.push("release " + a),
        ...overrides,
    };
    const stream = createBlockStream(createMockEngine().engine, o);
    let time = 0;
    function tick(list: BlockCandidate<string>[], views = [view()], intervalMs = 16, renderMs: number | null = 4) {
        tiles = list;
        updateBlockStream(stream, views, { nowMs: (time += intervalMs), intervalMs, renderMs });
        confirmBlockFrame(stream);
    }
    async function load(list: BlockCandidate<string>[]) {
        for (let i = 0; i < 3; i++) {
            tick(list);
            await Promise.resolve();
        }
    }
    return { tick, load, calls, stream, o };
}
