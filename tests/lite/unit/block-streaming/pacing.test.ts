import { it, expect, vi } from "vitest";
import { getEventListeners } from "node:events";
import { fixture, tile, view } from "./fixture.js";
import { disposeBlockStream } from "../../../../packages/babylon-lite/src/block-streaming/stream.js";

it("rejects a sibling upload after final timeout with no next frame", async () => {
    const group = new AbortController(),
        submit = vi.fn(),
        onError = vi.fn();
    const { tick, stream } = fixture({
        onError,
        prepare: async (b, _, upload) => {
            await upload(1, submit, group.signal);
            return b.source;
        },
    });
    tick([tile("a")]);
    const timeout = new Error("timeout");
    group.abort(timeout);
    await Promise.resolve();
    await Promise.resolve();
    expect(onError).toHaveBeenCalledWith(timeout, expect.anything());
    expect(submit).not.toHaveBeenCalled();
    expect(getEventListeners(group.signal, "abort")).toHaveLength(0);
    expect(stream._sources.size).toBe(0);
    await disposeBlockStream(stream);
});
it("drains one oversized item per frame and removes listeners before submit", async () => {
    const abort = new AbortController(),
        submit = vi.fn();
    const { tick, stream } = fixture({
        prepare: async (b, _, upload) => {
            await upload(10 * 1024 * 1024, submit, abort.signal);
            return b.source;
        },
    });
    const list = [tile("a"), tile("b")];
    tick(list);
    tick(list);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(getEventListeners(abort.signal, "abort")).toHaveLength(1);
    tick(list);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(getEventListeners(abort.signal, "abort")).toHaveLength(0);
    await disposeBlockStream(stream);
});
it("settles queued uploads on disposal and rejects post-disposal enqueue", async () => {
    const submit = vi.fn();
    let late!: () => Promise<void>;
    const { tick, stream } = fixture({
        prepare: async (b, _, upload) => {
            late = () => upload(1, submit);
            await late();
            return b.source;
        },
    });
    tick([tile("a")]);
    await disposeBlockStream(stream);
    await expect(late()).rejects.toThrow();
    expect(submit).not.toHaveBeenCalled();
});
it("recovers after eight healthy samples with missing render timings", () => {
    const { tick, stream } = fixture();
    tick([], [view()], 23, null);
    for (let i = 0; i < 7; i++) {
        tick([], [view()], 16, null);
    }
    expect(stream.stats.limited).toBe(true);
    tick([], [view()], 16, null);
    expect(stream.stats.limited).toBe(false);
    tick([], [view()], 201, null);
    expect(stream.stats.limited).toBe(false);
});
