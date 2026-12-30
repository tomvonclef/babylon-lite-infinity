import { it, expect, vi } from "vitest";
import { fixture, tile, view } from "./fixture.js";
import type { BlockView } from "../../../../packages/babylon-lite/src/block-streaming/types.js";

it("ranks clamped sweeps in seconds and resets on teleports, pauses and jumps", () => {
    const { tick, stream } = fixture({ warmDistance: 0 });
    const list = [tile("soon", 28), tile("late", 43), tile("beyond", 49)];
    tick(list, [view(0)]);
    tick(list, [view(8)], 100);
    expect(stream._ranked.map((r) => [r.block.key, r.score])).toEqual([
        ["soon", 0.25],
        ["late", 0.4375],
    ]);
    tick(list, [view(9)], 201);
    expect(stream._ranked).toHaveLength(0);
    tick(list, [{ ...view(10), jump: true }]);
    expect(stream._ranked).toHaveLength(0);
    tick([tile("teleport", 130)], [view(120)]);
    expect(stream._ranked).toHaveLength(0);
});
it("excludes diagonal misses and accepts negative boundary contact across views", () => {
    const { tick, stream } = fixture({ warmDistance: 0 });
    const list = [tile("edge", -1), tile("off", 10), { ...tile("hit"), bounds: { min: [8, 0, 8], max: [9, 1, 9] } as const }];
    tick(list, [view(-1, -1)]);
    tick(list, [view(), view(-1, 0, "second")], 50);
    expect(stream._ranked.map((r) => r.block.key)).toEqual(["edge", "hit"]);
    expect(stream.stats.loading).toBe(2);
});
it("rejects conflicting views, costs and keys before changing reservations", () => {
    const { tick, stream } = fixture();
    const a = tile("a");
    tick([a]);
    for (const n of [-1, 0.25, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        expect(() => tick([{ ...a, sourceBytes: n }])).toThrow();
        expect(() => tick([{ ...a, placementBytes: n }])).toThrow();
    }
    expect(() => tick([a, tile("a", 2)])).toThrow();
    expect(() => tick([a, { ...tile("b", 0, "a"), sourceBytes: 4 }])).toThrow();
    expect(() => tick([a], [view(), view()])).toThrow();
    expect(stream.stats.reservedBytes).toBe(13);
    tick([]);
});
it("caps duplicate emissions and clears view history on empty demand", () => {
    const { tick, stream } = fixture({ maxCandidates: 8 });
    tick(Array(9).fill(tile("a")));
    expect(stream.stats.truncated).toBe(true);
    expect(stream.stats.loading).toBe(1);
    tick([], []);
    expect(stream._history.size).toBe(0);
});

// Never settles unless the scheduler cancels it.
function pendingLoads() {
    const cancelled = vi.fn();
    const prepare = vi.fn(
        (_: unknown, signal: AbortSignal) =>
            new Promise<string>((_resolve, reject) => {
                signal.addEventListener("abort", () => {
                    cancelled();
                    reject(signal.reason);
                });
            })
    );
    return { prepare, cancelled };
}

it("keeps a predicted load when the camera moves on every other frame", () => {
    const { prepare, cancelled } = pendingLoads();
    const { tick, stream } = fixture({ prepare, warmDistance: 0, retainDistance: 0 });
    const far = [tile("far", 20)];
    // 60 Hz input on a 120 Hz display, traveling at 24 m/s.
    for (let i = 0; i < 40; i++) {
        tick(far, [view(Math.floor(i / 2) * 0.4)], 1000 / 120);
    }
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(cancelled).not.toHaveBeenCalled();
    // Measure speed since the last movement, not since the last frame.
    expect(stream._history.get("main")!.delta[0]).toBeCloseTo(24, 6);
});

it("stops predicting 200 ms after the last movement and at once on a jump", () => {
    const { prepare, cancelled } = pendingLoads();
    const { tick, stream } = fixture({ prepare, warmDistance: 0, retainDistance: 0 });
    const far = [tile("far", 20)];
    tick(far, [view(0)], 20);
    tick(far, [view(0.5)], 20);
    for (let i = 0; i < 10; i++) {
        tick(far, [view(0.5)], 20);
        expect(stream._placements.size).toBe(1);
    }
    expect(cancelled).not.toHaveBeenCalled();
    tick(far, [view(0.5)], 20);
    expect(cancelled).toHaveBeenCalledTimes(1);

    tick([], [view(0.5)], 20);
    tick([tile("next", 20)], [view(1)], 20);
    expect(prepare).toHaveBeenCalledTimes(2);
    tick([tile("next", 20)], [{ ...view(1), jump: true }], 20);
    expect(cancelled).toHaveBeenCalledTimes(2);
});

it.each([false, true])("keeps retained placements beyond the prediction limit, views reversed: %s", async (reversed) => {
    const { tick, stream } = fixture({ maxPredictions: 1, warmDistance: 0, retainDistance: 10 });
    const list = [tile("a", 5), tile("b", 7), tile("c", 9), tile("new", 12), tile("newer", 14)];
    const order = (views: BlockView[]) => (reversed ? views.reverse() : views);
    const wide: BlockView = { id: "main", focus: [0, 0, 0], bounds: { min: [0, 0, 0], max: [10, 1, 0] } };
    for (let i = 0; i < 3; i++) {
        tick(list.slice(0, 3), [wide]);
        await Promise.resolve();
    }
    expect(stream.stats.resident).toBe(3);
    // The second view approaches from beyond its own retention band.
    tick(list, order([view(0), view(-6, 0, "second")]));
    tick(list, order([view(0), view(-5.5, 0, "second")]));
    // Every tile lies ahead of the second view, but only one new block may load.
    expect([...stream._placements.keys()]).toEqual(["a", "b", "c", "new"]);
});
