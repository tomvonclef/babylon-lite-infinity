import { it, expect } from "vitest";
import { deferred, fixture, tile } from "./fixture.js";
import { charge } from "../../../../packages/babylon-lite/src/block-streaming/budget.js";

it("plans a fresh visible copy before warming an unrelated source", async () => {
    const { tick, load, stream, calls } = fixture({ budgetBytes: 10 });
    const copies = ["x", "y", "z"].map((key) => ({ ...tile(key, 0, "shared"), sourceBytes: 0 }));
    await load(copies);
    tick([
        { ...tile("a"), sourceBytes: 3 },
        { ...tile("b", 0, "shared"), sourceBytes: 0 },
        { ...tile("warm", 1), sourceBytes: 1 },
    ]);
    expect(calls).toContain("release shared");
    expect([...stream._sources.keys()]).toEqual(["a", "shared"]);
    expect(stream.stats).toMatchObject({ reservedBytes: 9, deferredVisible: 0 });
});
it("reserves the last source slot for a visible block blocked by retiring bytes", async () => {
    const pending = deferred<string>();
    const { tick, stream, o } = fixture({ budgetBytes: 10, maxSourcesLoading: 1, stage: () => pending.promise });
    const old = { ...tile("old"), sourceBytes: 5 };
    const next = [
        { ...tile("next"), sourceBytes: 5 },
        { ...tile("warm", 1), sourceBytes: 2, placementBytes: 0 },
    ];
    tick([old]);
    await Promise.resolve();
    tick([old]);
    tick(next);
    expect(o.prepare).toHaveBeenCalledTimes(1);
    pending.resolve("old");
    await pending.promise;
    tick(next);
    expect(stream._sources.get("next")?.state).toBe("preparing");
    expect(stream._sources.get("warm")?.state).toBe("reserved");
});
it("shares the peak allocation until the last placement leaves", async () => {
    const { tick, stream, load, calls, o } = fixture({ budgetBytes: 22 });
    const copies = ["a", "b", "c", "d"].map((k) => tile(k, 0, "same"));
    await load(copies);
    expect(o.prepare).toHaveBeenCalledTimes(1);
    expect(stream.stats).toMatchObject({ resident: 4, reservedBytes: 22 });
    tick(copies.slice(0, 1));
    expect(stream.stats).toMatchObject({ resident: 1, reservedBytes: 22, retainedCopyBytes: 9 });
    tick(copies.slice(0, 2));
    expect(stream.stats.reservedBytes).toBe(22);
    tick([]);
    expect(stream.stats.loading).toBe(1);
    await Promise.resolve();
    tick([]);
    expect(calls.at(-1)).toBe("release same");
    expect(stream.stats.reservedBytes).toBe(0);
    tick(copies.slice(0, 1));
    expect(stream.stats.reservedBytes).toBe(13);
});
it("skips oversized blocks, accepts zero cost and never wraps arithmetic", () => {
    const { tick, stream } = fixture({ budgetBytes: 13 });
    tick([{ ...tile("a"), sourceBytes: Number.MAX_SAFE_INTEGER }, tile("b"), { ...tile("c"), sourceBytes: 0, placementBytes: 0 }]);
    expect(stream.stats).toMatchObject({ reservedBytes: 13, loading: 2, deferredVisible: 1 });
    expect(charge({ cost: 1, copy: Number.MAX_SAFE_INTEGER, peak: 2 }, 1)).toBe(Infinity);
});
it("does not charge staging capacity for cancelled waiters", () => {
    const { tick, stream } = fixture();
    tick([tile("a"), tile("b", 0, "a")]);
    tick([tile("a")]);
    expect(stream.stats.reservedBytes).toBe(13);
});
it("bounds the working set across a long synthetic trip", async () => {
    const { tick, stream } = fixture({ budgetBytes: 26 });
    for (let i = 0; i < 1000; i++) {
        tick([tile(String(i)), tile(String(i + 1)), tile(String(i + 2))]);
        await Promise.resolve();
        expect(stream.stats.reservedBytes).toBeLessThanOrEqual(26);
        expect(stream._placements.size).toBeLessThanOrEqual(2);
        expect(stream._sources.size).toBeLessThanOrEqual(2);
    }
});
