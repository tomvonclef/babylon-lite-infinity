import { it, expect, vi } from "vitest";
import { getEventListeners } from "node:events";
import { deferred, fixture, tile, view } from "./fixture.js";
import { confirmBlockFrame, disposeBlockStream, updateBlockStream } from "../../../../packages/babylon-lite/src/block-streaming/stream.js";

function controlledUploads(useSpareUploadBudget = true) {
    const submits: string[] = [];
    const finish = deferred<string>();
    const send = new Map<string, (bytes: number, cancel?: AbortSignal) => Promise<void>>();
    const f = fixture({
        useSpareUploadBudget,
        prepare: (b, _, upload) => {
            send.set(b.key, (bytes, cancel) => upload(bytes, () => submits.push(b.key), cancel));
            return finish.promise;
        },
    });
    return {
        ...f,
        submits,
        send,
        async close() {
            finish.resolve("ready");
            await disposeBlockStream(f.stream);
        },
    };
}
it("shares remaining bytes across visible sources and never bypasses a queued upload", async () => {
    const { tick, send, submits, close } = controlledUploads();
    const list = [tile("a"), tile("b"), tile("c")];
    const mib = 1024 * 1024;
    tick(list);
    await send.get("a")!(6 * mib);
    const large = send.get("b")!(3 * mib),
        small = send.get("c")!(1);
    expect(submits).toEqual(["a"]);
    tick(list);
    await Promise.all([large, small]);
    await send.get("b")!(5 * mib - 1);
    const next = send.get("a")!(1);
    expect(submits).toEqual(["a", "b", "c", "b"]);
    tick(list);
    await next;
    await close();
});
it("caps between-frame writes and rejects cancellations before submission", async () => {
    const { tick, send, submits, close } = controlledUploads();
    const list = [tile("a")];
    tick(list);
    const write = send.get("a")!;
    await expect(write(1, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
    for (let i = 0; i < 8; i++) {
        await write(1);
    }
    const ninth = write(1);
    expect(submits).toHaveLength(8);
    tick(list);
    await ninth;
    await close();
    await expect(write(1)).rejects.toThrow();
});
it("queues offscreen, limited, unconfirmed and default-mode uploads", async () => {
    for (const mode of ["offscreen", "limited", "unconfirmed", "default"]) {
        const { tick, send, submits, stream, close } = controlledUploads(mode !== "default");
        const list = mode === "offscreen" ? [tile("a", 1), tile("visible")] : [tile("a")];
        tick(list, [view()], mode === "limited" ? 25 : 16);
        if (mode === "unconfirmed") {
            updateBlockStream(stream, [view()], { nowMs: 32, intervalMs: 16, renderMs: 4 });
        }
        const queued = send.get("a")!(1);
        expect(submits).toEqual([]);
        confirmBlockFrame(stream);
        tick(list);
        await queued;
        expect(submits).toEqual(["a"]);
        await close();
    }
});

it("allows idle prefetches to use spare capacity after visible demand is met", async () => {
    const { tick, send, submits, close } = controlledUploads();
    tick([tile("a", 1)]);
    await send.get("a")!(1);
    expect(submits).toEqual(["a"]);
    await close();
});
it("never lets warm work overtake a synchronous visible upload, including copies", async () => {
    const submitted: string[] = [];
    const { tick, stream } = fixture({
        prepare: async (block, _, upload) => {
            await upload(8 * 1024 * 1024, () => submitted.push(block.key));
            return block.source;
        },
    });
    const warm = tile("warm", 1);
    const list = [tile("a"), warm, tile("z", 1, "a")];
    tick([warm]);
    tick(list);
    expect(submitted).toEqual([]);
    tick(list);
    expect(submitted).toEqual(["a"]);
    tick(list);
    expect(submitted).toEqual(["a", "warm"]);
    await disposeBlockStream(stream);
});
it("keeps the gate closed behind an upload queued synchronously during preparation", async () => {
    const submitted: string[] = [];
    const list = [tile("a"), tile("b")];
    const { tick, stream } = fixture({
        useSpareUploadBudget: true,
        prepare: async (block, _, upload) => {
            if (block.key === "b") {
                await Promise.resolve();
            }
            await upload(1, () => submitted.push(block.key));
            return block.source;
        },
    });
    tick(list);
    await Promise.resolve();
    expect(submitted).toEqual([]);
    tick(list);
    expect(submitted).toEqual(["a", "b"]);
    await disposeBlockStream(stream);
});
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
