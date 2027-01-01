import type { EngineContext } from "../engine/engine.js";
import type { BlockCandidate, BlockFrame, BlockOptions, BlockStats, BlockView } from "./types.js";
import { check, validateOptions, windowDemand, type Rank, type Sample } from "./window.js";
import { charge, plan, type Capacity } from "./budget.js";
import { cancelUpload, canStart, drain, enqueue, sample, type Upload, type Pacing } from "./pacing.js";

interface Source<S> extends Capacity {
    state: "reserved" | "preparing" | "ready" | "draining";
    controller: AbortController;
    users: number;
    attached: number;
    value?: S;
    upload?: Upload;
    visible?: boolean;
}
interface Placement<T, S, P> {
    block: BlockCandidate<T>;
    source: Source<S>;
    state: "waiting" | "staging" | "staged" | "provisional" | "resident" | "draining";
    controller?: AbortController;
    value?: P;
}
type Counters = { -readonly [K in keyof BlockStats]: BlockStats[K] };

/** State of one engine and content revision. Drive it with updateBlockStream and confirmBlockFrame. */
export interface BlockStream<T, S, P> {
    readonly stats: BlockStats;
    /** @internal */ readonly _engine: EngineContext;
    /** @internal */ readonly _options: BlockOptions<T, S, P>;
    /** @internal */ readonly _counts: Counters;
    /** @internal */ readonly _placements: Map<string, Placement<T, S, P>>;
    /** @internal */ readonly _sources: Map<string, Source<S>>;
    /** @internal */ readonly _ranked: Rank<T>[];
    /** @internal */ _history: Map<string, Sample>;
    /** @internal */ _failedKeys: Set<string>;
    /** @internal */ _failedSources: Set<string>;
    /** @internal */ readonly _pacing: Pacing;
    /** @internal */ _pending: boolean;
    /** @internal */ _updating: boolean;
    /** @internal */ _waking: boolean;
    /** @internal */ _closing?: Promise<void>;
    /** @internal */ _finish?: () => void;
    /** @internal */ _error?: Error;
}

/** Create an opt-in scheduler. This does not register a scene or start a render loop. */
export function createBlockStream<T, S, P>(engine: EngineContext, options: BlockOptions<T, S, P>): BlockStream<T, S, P> {
    validateOptions(options);
    const stats: Counters = {
        resident: 0,
        loading: 0,
        sources: 0,
        queuedUploads: 0,
        missingVisible: 0,
        deferredVisible: 0,
        failed: 0,
        truncated: false,
        reservedBytes: 0,
        retainedCopyBytes: 0,
        limited: false,
    };
    return {
        stats,
        _engine: engine,
        _options: { ...options },
        _counts: stats,
        _placements: new Map(),
        _sources: new Map(),
        _ranked: [],
        _history: new Map(),
        _failedKeys: new Set(),
        _failedSources: new Set(),
        _pacing: { limited: false, healthy: 0, remaining: 0, spareWrites: 0, idle: false },
        _pending: false,
        _updating: false,
        _waking: false,
    };
}

function wake<T, S, P>(s: BlockStream<T, S, P>): void {
    if (!s._options.wake || s._waking || s._closing || s._error) {
        return;
    }
    s._waking = true;
    queueMicrotask(() => {
        s._waking = false;
        if (!s._closing) {
            try {
                s._options.wake?.();
            } catch (error) {
                fatal(s, error);
            }
        }
    });
}

function fatal<T, S, P>(s: BlockStream<T, S, P>, error: unknown): void {
    s._error ??= error instanceof Error ? error : new Error(String(error));
}

function report<T, S, P>(s: BlockStream<T, S, P>): void {
    const c = s._counts;
    c.limited = s._pacing.limited;
    c.sources = s._sources.size;
    c.reservedBytes = c.retainedCopyBytes = c.queuedUploads = c.resident = c.failed = c.missingVisible = c.deferredVisible = 0;
    for (const a of s._sources.values()) {
        c.reservedBytes += charge(a, a.users);
        c.retainedCopyBytes += Math.max(0, a.peak - a.users) * a.copy;
        if (a.upload) {
            c.queuedUploads++;
        }
    }
    for (const p of s._placements.values()) {
        if (p.state === "resident") {
            c.resident++;
        }
    }
    c.loading = s._placements.size - c.resident;
    for (const { block, tier } of s._ranked) {
        if (s._failedKeys.has(block.key) || s._failedSources.has(block.source)) {
            c.failed++;
        }
        if (tier === 0) {
            const p = s._placements.get(block.key);
            if (p?.state !== "resident") {
                c.missingVisible++;
            }
            if (!p || p.state === "draining") {
                c.deferredVisible++;
            }
        }
    }
}

// Retain the last reservation until an abandoned preparation or stage actually settles.
function drop<T, S, P>(s: BlockStream<T, S, P>, p: Placement<T, S, P>, replacement?: BlockCandidate<T>): void {
    const a = p.source;
    if (p.state === "draining") {
        return;
    }
    if (p.state === "staging") {
        p.state = "draining";
        p.controller!.abort();
        return;
    }
    if (p.state !== "waiting") {
        a.attached--;
        try {
            s._options.remove(p.value!);
        } catch (error) {
            fatal(s, error);
        }
    }
    s._placements.delete(p.block.key);
    if (replacement) {
        s._placements.set(replacement.key, { block: replacement, source: a, state: "waiting" });
        return;
    }
    if (--a.users) {
        return;
    }
    if (a.state === "preparing") {
        p.state = "draining";
        a.users = 1;
        s._placements.set(p.block.key, p);
        a.state = "draining";
        a.controller.abort();
        cancelUpload(a, a.controller.signal.reason);
        return;
    }
    s._sources.delete(p.block.source);
    if (a.state === "ready") {
        try {
            s._options.release(a.value!);
        } catch (error) {
            fatal(s, error);
        }
    }
    if (s._closing && !s._placements.size) {
        s._finish?.();
    }
}

async function prepare<T, S, P>(s: BlockStream<T, S, P>, block: BlockCandidate<T>, a: Source<S>): Promise<void> {
    a.state = "preparing";
    try {
        a.value = await s._options.prepare(block, a.controller.signal, (bytes, submit, signal) => enqueue(a, s._pacing, bytes, submit, () => wake(s), signal));
        a.state = "ready";
    } catch (error) {
        a.state = "reserved";
        if (!a.controller.signal.aborted) {
            s._failedSources.add(block.source);
            try {
                s._options.onError?.(error, block);
            } catch (e) {
                fatal(s, e);
            }
        }
    }
    if (a.upload) {
        cancelUpload(a, new Error("Block preparation ended"));
    }
    if (a.state !== "ready" || a.controller.signal.aborted) {
        for (const p of s._placements.values()) {
            if (p.source === a) {
                p.state = "waiting";
                drop(s, p);
            }
        }
    }
    wake(s);
}

async function stage<T, S, P>(s: BlockStream<T, S, P>, p: Placement<T, S, P>): Promise<void> {
    const a = p.source;
    p.state = "staging";
    p.controller = new AbortController();
    let pending: Promise<P>;
    try {
        pending = s._options.stage(p.block, a.value!, p.controller.signal);
    } catch (error) {
        if (!p.controller.signal.aborted) {
            s._failedKeys.add(p.block.key);
            try {
                s._options.onError?.(error, p.block);
            } catch (e) {
                fatal(s, e);
            }
        }
        p.state = "waiting";
        drop(s, p);
        wake(s);
        return;
    }
    a.peak = Math.max(a.peak, ++a.attached);
    try {
        p.value = await pending;
        p.state = "staged";
        if (p.controller.signal.aborted) {
            drop(s, p);
        }
    } catch (error) {
        a.attached--;
        if (!p.controller.signal.aborted) {
            s._failedKeys.add(p.block.key);
            try {
                s._options.onError?.(error, p.block);
            } catch (e) {
                fatal(s, e);
            }
        }
        p.state = "waiting";
        drop(s, p);
    }
    wake(s);
}
function startPrepare<T, S, P>(s: BlockStream<T, S, P>, block: BlockCandidate<T>, a: Source<S>): boolean {
    void prepare(s, block, a);
    return a.state === "preparing";
}

function startStage<T, S, P>(s: BlockStream<T, S, P>, p: Placement<T, S, P>): boolean {
    void stage(s, p);
    return p.state === "staging";
}

function reconcile<T, S, P>(s: BlockStream<T, S, P>): void {
    const o = s._options;
    const { target, first, retire } = plan(s._ranked, s._sources, o.budgetBytes, o.maxPlacements, o.maxPredictions, s._failedKeys, s._failedSources);
    for (const p of s._placements.values()) {
        if (retire?.has(p.source)) {
            drop(s, p);
            continue;
        }
        if (target.has(p.block.key) || p.state === "draining") {
            continue;
        }
        const next = first.get(p.block.source)?.block;
        drop(s, p, next && p.source.users === 1 && !s._placements.has(next.key) ? next : undefined);
    }
    if (s._error) {
        throw s._error;
    }
    let bytes = 0,
        preparing = 0,
        staging = 0;
    for (const a of s._sources.values()) {
        bytes += charge(a, a.users);
        if (a.state === "preparing" || a.state === "draining") {
            preparing++;
        }
    }
    for (const p of s._placements.values()) {
        if (p.state === "staging" || (p.state === "draining" && p.controller)) {
            staging++;
        }
    }
    let backgroundSources = 0,
        backgroundStages = 0;
    let visibleBlocked = false,
        deferUploads = false;
    const uploads = new Set<Source<S>>();
    for (const { block, tier, score } of target.values()) {
        if (s._error) {
            throw s._error;
        }
        const { key, source } = block;
        // A synchronous loader failure can invalidate later users of the same source in this pass.
        if (s._failedSources.has(source)) {
            continue;
        }
        let p = s._placements.get(key);
        let a = s._sources.get(source);
        if (p?.state === "draining" || a?.state === "draining" || (a && retire?.has(a)) || (!p && s._placements.size >= o.maxPlacements)) {
            visibleBlocked ||= tier === 0;
            continue;
        }
        if (!p) {
            a ??= { cost: block.sourceBytes, copy: block.placementBytes, peak: 0, users: 0, attached: 0, controller: new AbortController(), state: "reserved" };
            const extra = charge(a, a.users + 1) - charge(a, a.users);
            if (extra > o.budgetBytes - bytes) {
                visibleBlocked ||= tier === 0;
                continue;
            }
            bytes += extra;
            if (!a.users) {
                s._sources.set(source, a);
            }
            a.users++;
            p = { block, source: a, state: "waiting" };
            s._placements.set(key, p);
        }
        a = p.source;
        if (o.useSpareUploadBudget) {
            a.visible = first.get(source)?.tier === 0;
        }
        if (a.upload && !deferUploads) {
            uploads.add(a);
        }
        const mayStart = !tier || !visibleBlocked;
        if (mayStart && a.state === "reserved" && canStart(tier, score, preparing, o.maxSourcesLoading, backgroundSources, s._pacing.limited)) {
            const before = charge(a, a.users);
            if (startPrepare(s, block, a)) {
                preparing++;
                if (tier) {
                    backgroundSources++;
                }
                // Keep a synchronous first upload cancellable until the next update.
                deferUploads ||= !!a.upload;
            } else {
                bytes -= before - (s._sources.get(source) === a ? charge(a, a.users) : 0);
                if (s._error) {
                    throw s._error;
                }
                continue;
            }
        }
        if (mayStart && p.state === "waiting" && a.state === "ready" && canStart(tier, score, staging, o.maxPlacementsLoading, backgroundStages, s._pacing.limited)) {
            const before = charge(a, a.users);
            if (startStage(s, p)) {
                staging++;
                if (tier) {
                    backgroundStages++;
                }
            } else {
                bytes -= before - (s._sources.get(source) === a ? charge(a, a.users) : 0);
                if (s._error) {
                    throw s._error;
                }
                continue;
            }
        }
        if (p.state === "staged") {
            try {
                s._options.show(p.value!);
            } catch (error) {
                fatal(s, error);
                throw s._error;
            }
            p.state = "provisional";
        }
    }
    s._pacing.remaining = drain(uploads, s._pacing.limited);
    for (const a of uploads) {
        if (a.upload) {
            wake(s);
            break;
        }
    }
}

/** Reconcile one logical frame before rendering all required passes. */
export function updateBlockStream<T, S, P>(s: BlockStream<T, S, P>, views: readonly BlockView[], frame: BlockFrame): void {
    if (s._error) {
        throw s._error;
    }
    check(!s._closing && !s._pending && !s._updating, "frame order");
    s._updating = true;
    try {
        const result = windowDemand(s._options, views, frame, s._history, s._placements, s._sources, s._ranked);
        s._history = result.history;
        s._counts.truncated = result.truncated;
        if (s._failedKeys.size || s._failedSources.size) {
            const keys = new Set<string>(),
                sources = new Set<string>();
            for (const { block } of s._ranked) {
                if (s._failedKeys.has(block.key)) {
                    keys.add(block.key);
                }
                if (s._failedSources.has(block.source)) {
                    sources.add(block.source);
                }
            }
            s._failedKeys = keys;
            s._failedSources = sources;
        }
        s._pacing.spareWrites = 0;
        sample(s._pacing, frame);
        reconcile(s);
        if (s._error) {
            throw s._error;
        }
        s._pending = true;
        report(s);
    } finally {
        s._updating = false;
    }
}

/** Confirm only after the host has submitted all passes for this frame. */
export function confirmBlockFrame<T, S, P>(s: BlockStream<T, S, P>): void {
    if (!s._pending || s._closing) {
        return;
    }
    check(!s._updating, "reentry");
    s._pending = false;
    if (s._options.useSpareUploadBudget && !s._pacing.limited && s._pacing.remaining && !s._counts.queuedUploads) {
        s._pacing.spareWrites = 8;
    }
    let changed = false;
    for (const p of s._placements.values()) {
        if (p.state === "provisional") {
            p.state = "resident";
            changed = true;
        }
    }
    if (changed) {
        report(s);
    }
    s._pacing.idle = !s._counts.missingVisible;
}

/** Clear current failure suppression and request a new frame. */
export function retryBlockLoads<T, S, P>(s: BlockStream<T, S, P>): void {
    if (!s._closing) {
        s._failedKeys.clear();
        s._failedSources.clear();
        wake(s);
    }
}

/** Stop admissions, abort work and drain outstanding adapter callbacks without requiring another frame. */
export function disposeBlockStream<T, S, P>(s: BlockStream<T, S, P>): Promise<void> {
    if (s._closing) {
        return s._closing;
    }
    check(!s._updating, "reentry");
    s._closing = new Promise<void>((resolve) => {
        s._finish = resolve;
    }).then(() => {
        report(s);
        if (s._error) {
            throw s._error;
        }
    });
    s._ranked.length = 0;
    s._history.clear();
    s._failedKeys.clear();
    s._failedSources.clear();
    for (const p of s._placements.values()) {
        drop(s, p);
    }
    if (!s._placements.size) {
        s._finish?.();
    }
    return s._closing;
}
