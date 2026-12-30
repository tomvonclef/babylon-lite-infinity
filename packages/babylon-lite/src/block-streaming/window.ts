import type { BlockBounds, BlockPoint, BlockView, BlockOptions, BlockCandidate, BlockFrame } from "./types.js";

export interface Rank<T> {
    block: BlockCandidate<T>;
    tier: number;
    score: number;
    tie: number;
    /** Already staged and inside a view's retention band. */
    held: boolean;
}

export interface Sample {
    focus: BlockPoint;
    time: number;
    delta: [number, number, number];
    horizon: number;
}

export function check(ok: boolean, field: string): void {
    if (!ok) {
        throw new RangeError("Invalid block stream " + field);
    }
}

export function validateOptions<T, S, P>(o: BlockOptions<T, S, P>): void {
    for (const n of [o.budgetBytes, o.maxPlacements, o.maxCandidates, o.maxViews, o.maxSourcesLoading, o.maxPlacementsLoading]) {
        check(Number.isSafeInteger(n) && n > 0, "limit");
    }
    check(
        o.maxCandidates >= o.maxPlacements && Math.max(o.maxSourcesLoading, o.maxPlacementsLoading) <= o.maxPlacements && Number.isSafeInteger(o.maxCandidates * o.maxViews),
        "capacity"
    );
    check(Number.isSafeInteger(o.maxPredictions) && o.maxPredictions >= 0, "prediction limit");
    for (const n of [o.warmDistance, o.retainDistance, o.leadSeconds, o.maxLeadDistance]) {
        check(Number.isFinite(n) && n >= 0, "distance or time");
    }
    check(o.retainDistance >= o.warmDistance, "retention");
}

function point(p: BlockPoint): boolean {
    return p.length === 3 && Number.isFinite(p[0]) && Number.isFinite(p[1]) && Number.isFinite(p[2]);
}
function bounds(b: BlockBounds): void {
    check(point(b.min) && point(b.max) && b.min[0] <= b.max[0] && b.min[1] <= b.max[1] && b.min[2] <= b.max[2], "bounds");
}
function gap(min: BlockPoint, max: BlockPoint, b: BlockBounds): number {
    let sum = 0;
    for (let i = 0; i < 3; i++) {
        const d = Math.max(0, b.min[i]! - max[i]!, min[i]! - b.max[i]!);
        sum += d * d;
    }
    return sum;
}

// Intersect the per-axis overlap intervals to reject diagonal near misses.
function entry(a: BlockBounds, b: BlockBounds, delta: BlockPoint): number {
    let start = 0,
        end = 1;
    for (let i = 0; i < 3; i++) {
        const d = delta[i]!,
            lo = b.min[i]! - a.max[i]!,
            hi = b.max[i]! - a.min[i]!;
        if (!d) {
            if (lo > 0 || hi < 0) {
                return Infinity;
            }
            continue;
        }
        start = Math.max(start, (d > 0 ? lo : hi) / d);
        end = Math.min(end, (d > 0 ? hi : lo) / d);
        if (start > end) {
            return Infinity;
        }
    }
    return start;
}

function same(a: BlockPoint, b: BlockPoint): boolean {
    return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

export function windowDemand<T, S, P>(
    o: BlockOptions<T, S, P>,
    views: readonly BlockView[],
    frame: BlockFrame,
    history: Map<string, Sample>,
    placements: ReadonlyMap<string, { block: BlockCandidate<T>; state: string }>,
    sources: ReadonlyMap<string, { cost: number; copy: number }>,
    ranked: Rank<T>[]
) {
    check(views.length <= o.maxViews && Number.isFinite(frame.nowMs), "frame");
    for (const n of [frame.intervalMs, frame.renderMs]) {
        check(n === null || (Number.isFinite(n) && n >= 0), "timing");
    }
    const next = new Map<string, Sample>();
    const keys = new Map<string, Rank<T>>();
    const costs = new Map<string, BlockCandidate<T>>();
    let truncated = false;
    for (const view of views) {
        const { id, focus, bounds: box } = view;
        check(typeof id === "string" && !!id && !next.has(id) && point(focus), "view");
        bounds(box);
        const prior = history.get(id);
        const dt = prior ? (frame.nowMs - prior.time) / 1000 : 0;
        let time = frame.nowMs,
            delta: [number, number, number] = [0, 0, 0],
            horizon = 0;
        if (prior && dt > 0 && dt <= 0.2 && !view.jump && o.maxPredictions && o.leadSeconds && (frame.intervalMs ?? 0) <= 200) {
            const length = Math.hypot(focus[0] - prior.focus[0], focus[1] - prior.focus[1], focus[2] - prior.focus[2]);
            if (length > 0 && length <= o.maxLeadDistance) {
                horizon = Math.min(o.leadSeconds, (dt * o.maxLeadDistance) / length);
                for (let i = 0; i < 3; i++) {
                    delta[i] = (focus[i]! - prior.focus[i]!) * (horizon / dt);
                }
            } else if (!length && prior.horizon) {
                // Input can arrive less often than frames. Keep the last lead until it expires.
                ({ time, delta, horizon } = prior);
            }
        }
        next.set(id, { focus: [...focus], time, delta, horizon });
        const min: [number, number, number] = [...box.min],
            max: [number, number, number] = [...box.max];
        for (let i = 0; i < 3; i++) {
            min[i] = min[i]! + Math.min(-o.retainDistance, delta[i]!);
            max[i] = max[i]! + Math.max(o.retainDistance, delta[i]!);
        }
        const search = { min, max };
        bounds(search);
        let count = 0,
            open = true;
        try {
            o.query({ view, search }, (block) => {
                check(open, "asynchronous query");
                if (++count > o.maxCandidates) {
                    truncated = true;
                    return false;
                }
                const { key, source, sourceBytes, placementBytes, bounds: b } = block;
                check(typeof key === "string" && !!key && typeof source === "string" && !!source, "key");
                bounds(b);
                check(Number.isSafeInteger(sourceBytes) && sourceBytes >= 0 && Number.isSafeInteger(placementBytes) && placementBytes >= 0, "cost");
                const cost = costs.get(source),
                    live = sources.get(source);
                check(
                    (!cost || (cost.sourceBytes === sourceBytes && cost.placementBytes === placementBytes)) &&
                        (!live || (live.cost === sourceBytes && live.copy === placementBytes)),
                    "source conflict"
                );
                costs.set(source, block);
                const previous = keys.get(key),
                    active = placements.get(key),
                    old = previous?.block ?? active?.block;
                check(!old || (old.source === source && same(old.bounds.min, b.min) && same(old.bounds.max, b.max)), "placement conflict");
                const distance = gap(box.min, box.max, b);
                const held = previous?.held || (!!active && active.state !== "draining" && active.state !== "waiting" && distance <= o.retainDistance ** 2);
                let tier = 4,
                    score = distance;
                if (distance === 0) {
                    tier = 0;
                    score = gap(focus, focus, b);
                } else if (distance <= o.warmDistance ** 2) {
                    tier = 1;
                } else {
                    const t = horizon ? entry(box, b, delta) : Infinity;
                    if (t !== Infinity) {
                        tier = 2;
                        score = t * horizon;
                    } else if (held) {
                        tier = 3;
                    }
                }
                if (previous) {
                    previous.held = held;
                }
                if (!previous || tier < previous.tier || (tier === previous.tier && score < previous.score)) {
                    keys.set(key, { block, tier, score, held, tie: active?.state === "resident" ? 0 : active ? 1 : 2 });
                }
                return true;
            });
        } finally {
            open = false;
        }
    }
    ranked.length = 0;
    for (const rank of keys.values()) {
        if (rank.tier < 4) {
            ranked.push(rank);
        }
    }
    ranked.sort((a, b) => a.tier - b.tier || a.score - b.score || a.tie - b.tie || (a.block.key < b.block.key ? -1 : 1));
    return { history: next, truncated };
}
