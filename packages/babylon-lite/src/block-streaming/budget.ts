import type { Rank } from "./window.js";

export interface Capacity {
    cost: number;
    copy: number;
    peak: number;
}

// Return Infinity for a charge that cannot fit a safe-integer budget.
export function charge(asset: Capacity, n: number): number {
    if (!n) {
        return 0;
    }
    const bytes = asset.cost + Math.max(n, asset.peak) * asset.copy;
    return Number.isSafeInteger(bytes) ? bytes : Infinity;
}

export function plan<T>(
    ranked: Rank<T>[],
    sources: ReadonlyMap<string, Capacity>,
    budget: number,
    limit: number,
    predictions: number,
    failedKeys: Set<string>,
    failedSources: Set<string>
) {
    const target = new Map<string, Rank<T>>();
    const first = new Map<string, Rank<T>>();
    const counts = new Map<string, number>();
    let retire: Set<Capacity> | undefined;
    for (const rank of ranked) {
        if (target.size >= limit) {
            break;
        }
        const { key, source, sourceBytes, placementBytes } = rank.block;
        const predicted = rank.tier === 2 && !rank.held;
        if (failedKeys.has(key) || failedSources.has(source) || (predicted && !predictions)) {
            continue;
        }
        const live = sources.get(source);
        const count = counts.get(source) ?? 0;
        // If retaining this source excludes even its first user, plan the fresh batch
        // now, before a lower-priority source can take the reclaimed space.
        if (!count && live && live.peak > 1 && charge(live, 1) > budget && sourceBytes + placementBytes <= budget) {
            (retire ??= new Set()).add(live);
        }
        const capacity = live && !retire?.has(live) ? live : { cost: sourceBytes, copy: placementBytes, peak: 0 };
        const delta = charge(capacity, count + 1) - charge(capacity, count);
        if (delta > budget) {
            continue;
        }
        budget -= delta;
        if (!count) {
            first.set(source, rank);
        }
        counts.set(source, count + 1);
        target.set(key, rank);
        if (predicted) {
            predictions--;
        }
    }
    return { target, first, retire };
}
