import { it, expect } from "vitest";
import { fixture, tile } from "./fixture.js";
import { charge } from "../../../../packages/babylon-lite/src/block-streaming/budget.js";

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
