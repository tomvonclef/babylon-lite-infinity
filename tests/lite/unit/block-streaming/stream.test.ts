import { it, expect, vi } from "vitest";
import { deferred, fixture, tile, view } from "./fixture.js";
import { updateBlockStream, confirmBlockFrame, disposeBlockStream, retryBlockLoads } from "../../../../packages/babylon-lite/src/block-streaming/stream.js";

it("hands off the only slot without restarting a preparation", async () => {
    const result = deferred<string>();
    const prepare = vi.fn(() => result.promise);
    const { tick, stream, calls } = fixture({ prepare, maxPlacements: 1, maxSourcesLoading: 1, maxPlacementsLoading: 1 });
    for (let i = 0; i < 1000; i++) {
        tick([tile(String(i), 0, "shared")]);
    }
    expect(prepare).toHaveBeenCalledTimes(1);
    result.resolve("shared");
    await result.promise;
    tick([tile("last", 0, "shared")]);
    await Promise.resolve();
    tick([tile("last", 0, "shared")]);
    expect(calls).toEqual(["show last"]);
    await disposeBlockStream(stream);
    expect(calls).toEqual(["show last", "remove last", "release shared"]);
});
it("charges an abandoned source until late success and retries a revisit", async () => {
    const result = deferred<string>();
    const { tick, stream, calls } = fixture({ prepare: () => result.promise });
    tick([tile("a")]);
    tick([]);
    tick([tile("a")]);
    expect(stream.stats).toMatchObject({ loading: 1, reservedBytes: 13 });
    result.resolve("old");
    await result.promise;
    expect(calls).toEqual(["release old"]);
    tick([tile("a")]);
    expect(stream.stats.loading).toBe(1);
    await disposeBlockStream(stream);
    expect(stream.stats.sources).toBe(0);
});
it("drains late stages without showing them or requiring another tick", async () => {
    const stage = deferred<string>();
    const { tick, stream, calls } = fixture({ stage: () => stage.promise });
    const a = tile("a");
    tick([a]);
    await Promise.resolve();
    tick([a]);
    const closed = disposeBlockStream(stream);
    expect(disposeBlockStream(stream)).toBe(closed);
    expect(calls).toEqual([]);
    stage.resolve("p");
    await closed;
    expect(calls).toEqual(["remove p", "release a"]);
    expect(() => tick([a])).toThrow();
});
it("retains a staged placement but frees unstarted work in the retention band", async () => {
    const { tick, stream, calls } = fixture({ maxPredictions: 0, maxPlacementsLoading: 1 });
    const blocks = [tile("a"), tile("b")];
    tick(blocks);
    await Promise.resolve();
    tick(blocks);
    await Promise.resolve();
    tick(blocks, [view(3)]);
    expect(stream.stats).toMatchObject({ resident: 1, loading: 0, reservedBytes: 13 });
    expect(calls).toEqual(["release b", "show a"]);
    await disposeBlockStream(stream);
});
it("confirms visibility only after submission", async () => {
    const { tick, stream } = fixture();
    tick([tile("a")]);
    await Promise.resolve();
    tick([tile("a")]);
    await Promise.resolve();
    const update = () => updateBlockStream(stream, [view()], { nowMs: 48, intervalMs: 16, renderMs: 4 });
    update();
    expect(stream.stats.missingVisible).toBe(1);
    expect(update).toThrow();
    confirmBlockFrame(stream);
    confirmBlockFrame(stream);
    expect(stream.stats.missingVisible).toBe(0);
});
it("suppresses failed preparation until explicit retry, keeping healthy copies", async () => {
    const error = vi.fn();
    let fail = true;
    const { load, stream } = fixture({
        onError: error,
        prepare: async (b) => {
            if (fail && b.key === "a") {
                throw new Error("failed");
            }
            return b.source;
        },
    });
    const list = [tile("a"), tile("b", 0, "a"), tile("c")];
    await load(list);
    expect(stream.stats).toMatchObject({ failed: 2, resident: 1 });
    expect(error).toHaveBeenCalledTimes(1);
    fail = false;
    retryBlockLoads(stream);
    await load(list);
    expect(stream.stats).toMatchObject({ failed: 0, resident: 3 });
});
it("reports an error thrown by show() on every later update and on disposal", async () => {
    const boom = new Error("show boom");
    const { tick, stream, calls } = fixture({
        show: (p) => {
            if (p === "a") {
                throw boom;
            }
            calls.push("show " + p);
        },
    });
    const list = [tile("a"), tile("b")];
    tick(list);
    await Promise.resolve();
    tick(list);
    await Promise.resolve();
    expect(() => updateBlockStream(stream, [view()], { nowMs: 48, intervalMs: 16, renderMs: 4 })).toThrow(boom);
    // Admission stopped on first fatal error: "b" was not shown.
    expect(calls).toEqual([]);
    // Subsequent updates immediately rethrow the fatal error.
    expect(() => updateBlockStream(stream, [view()], { nowMs: 64, intervalMs: 16, renderMs: 4 })).toThrow(boom);
    await expect(disposeBlockStream(stream)).rejects.toBe(boom);
    expect(calls).toEqual(["remove a", "release a", "remove b", "release b"]);
});
