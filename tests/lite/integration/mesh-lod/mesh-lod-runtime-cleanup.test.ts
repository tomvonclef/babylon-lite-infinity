import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as format from "../../../../packages/babylon-lite/src/mesh-lod/mesh-lod-format.js";
import { loadMeshLoD } from "../../../../packages/babylon-lite/src/mesh-lod/mesh-lod.js";
import { _recoverMeshLoDAsset } from "../../../../packages/babylon-lite/src/mesh-lod/mesh-lod-runtime.js";
import { _setMeshLoDPageDecoder } from "../../../../packages/babylon-lite/src/mesh-lod/mesh-lod-page-decoder.js";
import { clearMeshLoDCpuPageCache } from "../../../../packages/babylon-lite/src/mesh-lod/mesh-lod-cache.js";
import type { MeshoptDecoderModule } from "../../../../packages/babylon-lite/src/loader-gltf/meshopt-decode.js";
import { buildMinimalContainer } from "../../unit/mesh-lod/fixtures/mlod-fixture.js";
import { createFillDecoder, createMockDevice, createMockEngine, type MockDevice } from "../../unit/mesh-lod/fixtures/gpu-mock.js";

function source(): ArrayBuffer {
    return buildMinimalContainer().bytes.buffer as ArrayBuffer;
}

beforeEach(() => {
    _setMeshLoDPageDecoder(createFillDecoder().decoder);
});
afterEach(() => {
    _setMeshLoDPageDecoder(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

function twoPinnedPages(): { bytes: ArrayBuffer; parsed: format.ParsedMeshLoDContainer } {
    const base = buildMinimalContainer().bytes;
    const parsed = format.parseMeshLoDContainer(base);
    const p0 = parsed.pageRecords[0]!;
    const p1Bytes = base.subarray(p0.offset, p0.offset + p0.storedBytes).slice();
    new DataView(p1Bytes.buffer).setUint32(format.SP.pageId, 1, true);
    const combined = new Uint8Array(base.length + p1Bytes.length);
    combined.set(base, 0);
    combined.set(p1Bytes, base.length);
    const p1 = { ...p0, offset: base.length, crc: format.crc32c(p1Bytes) };
    return {
        bytes: combined.buffer,
        parsed: {
            ...parsed,
            header: { ...parsed.header, totalFileBytes: combined.length, bootstrapBytes: combined.length, pageCount: 2, pinnedPageCount: 2 },
            pageRecords: [p0, p1],
        },
    };
}

describe("MeshLoD arena cleanup", () => {
    it("yields before a pinned upload only when a requested time slice expires", async () => {
        const { engine, device } = createMockEngine();
        const pause = vi.fn(() => Promise.resolve());
        vi.stubGlobal("scheduler", { yield: pause });
        let now = 0;
        vi.spyOn(performance, "now").mockImplementation(() => ++now);
        await loadMeshLoD(engine, source());
        await loadMeshLoD(engine, source(), { yieldAfterMs: 4 });
        expect(pause).not.toHaveBeenCalled();
        await loadMeshLoD(engine, source(), { yieldAfterMs: 0.5 });
        expect(pause).toHaveBeenCalledOnce();
        expect(device.writes).toHaveLength(3);
    });

    it("posts a fresh task on a double overrun and resets pressure for the next asset", async () => {
        const { engine, device } = createMockEngine();
        const pause = vi.fn(() => Promise.resolve());
        const postTask = vi.fn(() => Promise.resolve());
        vi.stubGlobal("scheduler", { yield: pause, postTask });
        let now = 0,
            step = 8;
        vi.spyOn(performance, "now").mockImplementation(() => (now += step));
        await loadMeshLoD(engine, source(), { yieldAfterMs: 4 });
        expect(postTask).toHaveBeenCalledWith(expect.any(Function), { priority: "user-visible" });
        expect(pause).not.toHaveBeenCalled();
        step = 4;
        await loadMeshLoD(engine, source(), { yieldAfterMs: 4 });
        expect(pause).toHaveBeenCalledOnce();
        expect(postTask).toHaveBeenCalledOnce();
        expect(device.writes).toHaveLength(2);
    });

    it("breaks a chain of continuations without changing the pinned uploads", async () => {
        const { engine, device } = createMockEngine();
        const { bytes, parsed } = twoPinnedPages();
        vi.spyOn(format, "parseMeshLoDContainer").mockReturnValueOnce(parsed);
        const pause = vi.fn(() => Promise.resolve());
        const postTask = vi.fn(() => Promise.resolve());
        vi.stubGlobal("scheduler", { yield: pause, postTask });
        let now = 0;
        vi.spyOn(performance, "now").mockImplementation(() => ++now);
        await loadMeshLoD(engine, bytes, { yieldAfterMs: 1 });
        expect(pause).toHaveBeenCalledBefore(postTask);
        expect(postTask).toHaveBeenCalledOnce();
        expect(device.writes).toHaveLength(2);
    });

    it("checks each pinned page once, in the slice that decodes it", async () => {
        const { engine, device } = createMockEngine();
        const { bytes, parsed } = twoPinnedPages();
        const parse = vi.spyOn(format, "parseMeshLoDContainer").mockReturnValueOnce(parsed);
        const steps: string[] = [];
        const crc32c = format.crc32c;
        vi.spyOn(format, "crc32c").mockImplementation((...args) => {
            steps.push("check");
            return crc32c(...args);
        });
        vi.stubGlobal("scheduler", { postTask: () => Promise.resolve(steps.push("yield")) });
        let now = 0;
        vi.spyOn(performance, "now").mockImplementation(() => (now += 2));
        await loadMeshLoD(engine, bytes, { yieldAfterMs: 1 });
        // The parser leaves the check to the decoder, so nothing scans all the pages at once.
        expect(parse).toHaveBeenCalledWith(expect.any(Uint8Array), true);
        expect(steps).toEqual(["yield", "check", "yield", "check"]);
        expect(device.writes).toHaveLength(2);
    });

    it("yields before rejecting a corrupt pinned payload and destroys the arena without uploading", async () => {
        const { engine, device } = createMockEngine();
        const { decoder, modes } = createFillDecoder();
        _setMeshLoDPageDecoder(decoder);
        const { bytes, layout } = buildMinimalContainer();
        const payload = layout.pageDataOffset + format.STORED_PAGE_HEADER_SIZE;
        bytes[payload] = bytes[payload]! ^ 1;

        const pause = vi.fn(() => Promise.resolve());
        vi.stubGlobal("scheduler", { yield: pause });
        let now = 0;
        vi.spyOn(performance, "now").mockImplementation(() => ++now);

        await expect(loadMeshLoD(engine, bytes.buffer as ArrayBuffer, { yieldAfterMs: 1 })).rejects.toMatchObject({
            code: "MLOD_PAGE_INTEGRITY",
            pageId: 0,
            byteOffset: layout.pageDataOffset,
        });
        expect(pause).toHaveBeenCalledOnce();
        expect(modes).toHaveLength(0);
        expect(device.writes).toHaveLength(0);
        expect(device.buffers[0]!.destroyed).toBe(true);
    });

    it("keeps the timer fallback without a browser scheduler", async () => {
        const { engine, device } = createMockEngine();
        vi.stubGlobal("scheduler", undefined);
        const timer = vi.spyOn(globalThis, "setTimeout");
        let now = 0;
        vi.spyOn(performance, "now").mockImplementation(() => (now += 2));
        await loadMeshLoD(engine, source(), { yieldAfterMs: 1 });
        expect(timer).toHaveBeenCalledWith(expect.any(Function), 0);
        expect(device.writes).toHaveLength(1);
    });

    it.each(["yield", "postTask"].flatMap((method) => ["abort", "replace device"].map((action) => ({ method, action }))))(
        "releases an unfinished arena after $method ($action)",
        async ({ method, action }) => {
            const { engine, device } = createMockEngine();
            const controller = new AbortController();
            let now = 0;
            vi.spyOn(performance, "now").mockImplementation(() => (now += method === "postTask" ? 2 : 1));
            vi.stubGlobal("scheduler", {
                [method]() {
                    if (action === "abort") {
                        controller.abort();
                    } else {
                        (engine as unknown as { _device: MockDevice })._device = createMockDevice();
                    }
                    return Promise.resolve();
                },
            });
            await expect(loadMeshLoD(engine, source(), { signal: controller.signal, yieldAfterMs: 1 })).rejects.toMatchObject({
                code: action === "abort" ? "MLOD_ABORTED" : "MLOD_DEVICE_RECOVERY",
            });
            expect(device.buffers[0]!.destroyed).toBe(true);
            expect(device.writes).toHaveLength(0);
        }
    );

    it("destroys the arena when pinned decoding fails", async () => {
        const decoder: MeshoptDecoderModule = {
            ready: Promise.resolve(),
            decodeGltfBuffer() {
                throw new Error("decoder failed");
            },
        };
        _setMeshLoDPageDecoder(decoder);
        const { engine, device } = createMockEngine();
        await expect(loadMeshLoD(engine, source())).rejects.toMatchObject({ code: "MLOD_DECODER_FAILURE" });
        expect(device.buffers).toHaveLength(1);
        expect(device.buffers[0]!.destroyed).toBe(true);
    });

    it("destroys the arena when loading is aborted during pinned decoding", async () => {
        const controller = new AbortController();
        const fill = createFillDecoder().decoder;
        _setMeshLoDPageDecoder({
            ready: Promise.resolve(),
            decodeGltfBuffer(target, count, size, encoded, mode, filter) {
                fill.decodeGltfBuffer(target, count, size, encoded, mode, filter);
                controller.abort();
            },
        });
        const { engine, device } = createMockEngine();
        await expect(loadMeshLoD(engine, source(), { signal: controller.signal })).rejects.toMatchObject({ code: "MLOD_ABORTED" });
        expect(device.buffers).toHaveLength(1);
        expect(device.buffers[0]!.destroyed).toBe(true);
    });

    it("shares a fetched bootstrap with the page cache but copies pages out of a caller's file", async () => {
        const { engine } = createMockEngine();
        const file = source();
        const fetch = async (_: unknown, init?: RequestInit): Promise<Response> => {
            const [start, end] = /(\d+)-(\d+)/.exec(new Headers(init!.headers).get("Range")!)!.slice(1).map(Number) as [number, number];
            const last = Math.min(end, file.byteLength - 1);
            return new Response(file.slice(start, last + 1), { status: 206, headers: { "Content-Range": `bytes ${start}-${last}/${file.byteLength}` } });
        };
        const fetched = (await loadMeshLoD(engine, "https://cdn.test/a.mlod", { request: { fetch } }))._runtime;
        expect(fetched.cpuPageCache.entries.get(0)!.bytes.buffer).toBe(fetched.coarseBytes.buffer);

        const owned = (await loadMeshLoD(engine, file))._runtime;
        const encoded = owned.cpuPageCache.entries.get(0)!.bytes;
        expect(encoded.buffer.byteLength).toBe(owned.pageRecords[0]!.storedBytes);
        // The caller can reuse their buffer and the asset still survives losing the device.
        new Uint8Array(file).fill(0);
        for (const runtime of [fetched, owned]) {
            const lost = runtime.gpuDevice;
            const replacement = createMockDevice();
            (engine as unknown as { _device: MockDevice })._device = replacement;
            _recoverMeshLoDAsset(engine, runtime);
            expect(replacement.writes).toHaveLength(1);
            (engine as unknown as { _device: unknown })._device = lost;
        }
    });

    it("holds no recovery bytes for an application that asked for none", async () => {
        const { engine, device } = createMockEngine();
        const runtime = (await loadMeshLoD(engine, source(), { keepRecoveryBytes: false }))._runtime;
        expect(runtime.coarseBytes.byteLength).toBe(0);
        expect(runtime.cpuPageCache.entries.size).toBe(0);
        expect(runtime.diagnostics.cpuPageCacheUsedBytes).toBe(0);
        // Everything that draws is there all the same.
        expect(device.writes).toHaveLength(1);
        expect(runtime.diagnostics.residentPageCount).toBe(1);

        (engine as unknown as { _device: MockDevice })._device = createMockDevice();
        expect(() => _recoverMeshLoDAsset(engine, runtime)).toThrowError(expect.objectContaining({ code: "MLOD_DEVICE_RECOVERY" }));
    });

    it("destroys an incomplete recovery arena when pinned bytes are unavailable", async () => {
        const { engine } = createMockEngine();
        const asset = await loadMeshLoD(engine, source());
        const oldArena = asset._runtime.gpu.arena.buffer;
        clearMeshLoDCpuPageCache(asset._runtime.cpuPageCache);
        const replacement = createMockDevice();
        (engine as unknown as { _device: MockDevice })._device = replacement;

        expect(() => _recoverMeshLoDAsset(engine, asset._runtime)).toThrowError(expect.objectContaining({ code: "MLOD_DEVICE_RECOVERY" }));
        expect(replacement.buffers).toHaveLength(1);
        expect(replacement.buffers[0]!.destroyed).toBe(true);
        expect(asset._runtime.gpu.arena.buffer).toBe(oldArena);
    });

    it("destroys a partially allocated recovery arena after upload failure and permits retry", async () => {
        const { engine } = createMockEngine();
        const asset = await loadMeshLoD(engine, source());
        const oldArena = asset._runtime.gpu.arena.buffer;
        const replacement = createMockDevice();
        const write = vi.spyOn(replacement.queue, "writeBuffer").mockImplementation(() => {
            throw new Error("GPU upload failed");
        });
        (engine as unknown as { _device: MockDevice })._device = replacement;

        expect(() => _recoverMeshLoDAsset(engine, asset._runtime)).toThrowError(expect.objectContaining({ code: "MLOD_DEVICE_RECOVERY", pageId: 0 }));
        expect(replacement.buffers).toHaveLength(1);
        expect(replacement.buffers[0]!.destroyed).toBe(true);
        expect(asset._runtime.gpu.arena.buffer).toBe(oldArena);

        write.mockRestore();
        _recoverMeshLoDAsset(engine, asset._runtime);
        expect(asset._runtime.gpu.arena.buffer).toBe(replacement.buffers[1]);
        expect(replacement.buffers[1]!.destroyed).toBe(false);
    });
});
