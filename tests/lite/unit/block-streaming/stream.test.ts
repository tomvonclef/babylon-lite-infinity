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
it("suppresses only the failed key when stage() rejects, keeping its shared source healthy", async () => {
    const onError = vi.fn();
    const prepare = vi.fn(async (b: { source: string }) => b.source);
    const { load, stream, calls } = fixture({
        onError,
        prepare,
        stage: async (b) => {
            if (b.key === "a") {
                throw new Error("stage failed");
            }
            return b.key;
        },
    });
    await load([tile("a", 0, "shared"), tile("b", 0, "shared")]);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(stream.stats).toMatchObject({ failed: 1, resident: 1, sources: 1 });
    expect(calls).toEqual(["show b"]);
    await disposeBlockStream(stream);
});
it("prunes source and key failure suppression when demand leaves the window", async () => {
    let failPrepare = true;
    let failStage = true;
    const { load, tick, stream } = fixture({
        prepare: async (b) => {
            if (failPrepare && b.source === "src-fail") {
                throw new Error("prep fail");
            }
            return b.source;
        },
        stage: async (b) => {
            if (failStage && b.key === "key-fail") {
                throw new Error("stage fail");
            }
            return b.key;
        },
    });
    const list = [tile("src-fail"), tile("key-fail")];
    await load(list);
    expect(stream.stats).toMatchObject({ failed: 2, resident: 0 });
    // Leave window completely: failure markers are pruned without calling retryBlockLoads.
    tick([]);
    expect(stream.stats.failed).toBe(0);
    failPrepare = false;
    failStage = false;
    await load(list);
    expect(stream.stats).toMatchObject({ failed: 0, resident: 2 });
    await disposeBlockStream(stream);
});
it("recovers tick slots and budget when prepare() throws synchronously", async () => {
    const onError = vi.fn();
    const draining = deferred<string>();
    const { tick, stream, load } = fixture({
        budgetBytes: 26,
        maxSourcesLoading: 2,
        onError,
        prepare: (b) => {
            if (b.key === "old") {
                return draining.promise;
            }
            if (b.key === "a") {
                throw new Error("sync prepare boom");
            }
            return Promise.resolve(b.source);
        },
    });
    // Start "old" (13 bytes, 1 source slot) and abandon it so it drains while "a" and "b" compete
    // for the remaining 13 bytes and 1 source slot in the next tick.
    tick([tile("old")]);
    tick([tile("a"), tile("b")]);
    expect(onError).toHaveBeenCalledTimes(1);
    // "old" is draining (13 bytes) and "b" started in the same tick (13 bytes) after "a" threw synchronously.
    expect(stream.stats).toMatchObject({ failed: 1, loading: 2, sources: 2, reservedBytes: 26 });
    draining.resolve("old");
    await draining.promise;
    await load([tile("a"), tile("b")]);
    expect(stream.stats).toMatchObject({ failed: 1, resident: 1, reservedBytes: 13 });
    await disposeBlockStream(stream);
});
it("recovers tick slots, budget and source peak when stage() throws synchronously", async () => {
    const onError = vi.fn();
    const { tick, stream, calls } = fixture({
        maxPlacementsLoading: 1,
        onError,
        stage: (b) => {
            if (b.key === "a") {
                throw new Error("sync stage boom");
            }
            return Promise.resolve(b.key);
        },
    });
    const list = [tile("a", 0, "shared"), tile("b", 0, "shared")];
    tick(list);
    await Promise.resolve();
    // Source "shared" is now ready. "a" throws synchronously in stage(), so "b" must
    // stage in this same tick without inflating a.peak (retainedCopyBytes stays 0).
    tick(list);
    await Promise.resolve();
    tick(list);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["show b"]);
    expect(stream.stats).toMatchObject({ failed: 1, resident: 1, retainedCopyBytes: 0, reservedBytes: 13 });
    await disposeBlockStream(stream);
});
it("treats show() throw as fatal without leaving the frame pending and rejects disposal", async () => {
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
    expect(stream._pending).toBe(false);
    // Admission stopped on first fatal error: "b" was not shown.
    expect(calls).toEqual([]);
    // Subsequent updates immediately rethrow the fatal error.
    expect(() => updateBlockStream(stream, [view()], { nowMs: 64, intervalMs: 16, renderMs: 4 })).toThrow(boom);
    await expect(disposeBlockStream(stream)).rejects.toBe(boom);
    expect(calls).toEqual(["remove a", "release a", "remove b", "release b"]);
});
it("treats remove(), release(), wake(), and onError() throws as fatal while attempting remaining cleanups", async () => {
    const removeBoom = new Error("remove boom");
    const fRemove = fixture({
        remove: (p) => {
            fRemove.calls.push("remove " + p);
            if (p === "a") {
                throw removeBoom;
            }
        },
    });
    await fRemove.load([tile("a"), tile("b")]);
    expect(() => fRemove.tick([])).toThrow(removeBoom);
    expect(fRemove.calls).toContain("remove b");
    await expect(disposeBlockStream(fRemove.stream)).rejects.toBe(removeBoom);

    const releaseBoom = new Error("release boom");
    const fRelease = fixture({
        release: (s) => {
            fRelease.calls.push("release " + s);
            if (s === "a") {
                throw releaseBoom;
            }
        },
    });
    await fRelease.load([tile("a"), tile("b")]);
    expect(() => fRelease.tick([])).toThrow(releaseBoom);
    expect(fRelease.calls).toContain("release b");
    await expect(disposeBlockStream(fRelease.stream)).rejects.toBe(releaseBoom);

    const wakeBoom = new Error("wake boom");
    const fWake = fixture({
        wake: () => {
            throw wakeBoom;
        },
    });
    fWake.tick([tile("a")]);
    await Promise.resolve();
    await Promise.resolve();
    expect(() => fWake.tick([tile("a")])).toThrow(wakeBoom);
    await expect(disposeBlockStream(fWake.stream)).rejects.toBe(wakeBoom);

    const onErrorBoom = new Error("onError boom");
    const fOnError = fixture({
        prepare: async () => {
            throw new Error("prep");
        },
        onError: () => {
            throw onErrorBoom;
        },
    });
    fOnError.tick([tile("a")]);
    await Promise.resolve();
    await Promise.resolve();
    expect(() => fOnError.tick([tile("a")])).toThrow(onErrorBoom);
    await expect(disposeBlockStream(fOnError.stream)).rejects.toBe(onErrorBoom);
});
it("rejects invalid BlockOptions via validateOptions", () => {
    const cases = [
        { budgetBytes: 0 },
        { budgetBytes: -10 },
        { budgetBytes: 1.5 },
        { maxPlacements: 0 },
        { maxCandidates: 4, maxPlacements: 8 },
        { maxSourcesLoading: 9, maxPlacements: 8 },
        { maxPlacementsLoading: 9, maxPlacements: 8 },
        { maxViews: 0 },
        { maxCandidates: Number.MAX_SAFE_INTEGER, maxViews: 2 },
        { maxPredictions: -1 },
        { maxPredictions: 0.5 },
        { warmDistance: -1 },
        { warmDistance: Number.POSITIVE_INFINITY },
        { retainDistance: 1, warmDistance: 2 },
        { leadSeconds: Number.NaN },
        { maxLeadDistance: -0.1 },
    ];
    for (const bad of cases) {
        expect(() => fixture(bad)).toThrow(RangeError);
    }
});
