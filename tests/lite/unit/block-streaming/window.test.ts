import { it, expect } from "vitest";
import { fixture, tile, view } from "./fixture.js";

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
