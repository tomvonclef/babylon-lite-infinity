import type { BlockFrame } from "./types.js";

export interface Pacing {
    limited: boolean;
    healthy: number;
    remaining: number;
    spareWrites: number;
    idle: boolean;
}
export function sample(p: Pacing, frame: BlockFrame): void {
    const interval = (frame.intervalMs ?? 0) > 200 ? null : frame.intervalMs;
    if ((interval ?? 0) > 22 || (frame.renderMs ?? 0) > 12) {
        p.healthy = 0;
        p.limited = true;
    } else if ((interval === null && frame.renderMs === null) || (p.limited && ++p.healthy >= 8)) {
        p.limited = false;
        p.healthy = 0;
    }
}

export function canStart(tier: number, score: number, used: number, limit: number, background: number, limited: boolean): boolean {
    if (used >= limit) {
        return false;
    }
    if (!tier) {
        return true;
    }
    if (tier === 3 || used >= Math.max(1, limit - 1) || (limited && tier === 2)) {
        return false;
    }
    return !background || (!limited && background === 1 && tier === 2 && score <= 0.25);
}

export interface Upload {
    bytes: number;
    submit: () => void;
    resolve: () => void;
    reject: (error: unknown) => void;
    detach?: () => void;
}

interface Owner {
    upload?: Upload;
    controller: AbortController;
    state: string;
    visible?: boolean;
}

export function cancelUpload(owner: Owner, reason: unknown): void {
    const item = owner.upload;
    if (item) {
        owner.upload = undefined;
        item.detach?.();
        item.reject(reason);
    }
}

export function enqueue(owner: Owner, pacing: Pacing, bytes: number, submit: () => void, wake: () => void, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        if (owner.controller.signal.aborted || owner.state !== "preparing" || owner.upload || !Number.isSafeInteger(bytes) || bytes < 0) {
            reject(new Error("Invalid or expired block upload"));
            return;
        }
        // Only a confirmed frame opens this gate. Charge before submitting, including on failure.
        if (pacing.spareWrites && (owner.visible || pacing.idle) && bytes <= pacing.remaining) {
            pacing.spareWrites--;
            pacing.remaining -= bytes;
            submit();
            resolve();
            return;
        }
        // Later arrivals must not bypass a queued upload.
        pacing.spareWrites = pacing.remaining = 0;
        const item: Upload = { bytes, submit, resolve, reject };
        owner.upload = item;
        if (signal) {
            const abort = () => {
                if (owner.upload === item) {
                    cancelUpload(owner, signal.reason);
                }
            };
            item.detach = () => signal.removeEventListener("abort", abort);
            signal.addEventListener("abort", abort, { once: true });
        }
        wake();
    });
}

export function drain(owners: Iterable<Owner>, limited: boolean): number {
    const limit = (limited ? 2 : 8) * 1024 * 1024;
    let remaining = limit,
        first = true;
    for (const owner of owners) {
        const item = owner.upload;
        if (!item) {
            continue;
        }
        if (!first && item.bytes > remaining) {
            return 0;
        }
        owner.upload = undefined;
        item.detach?.();
        try {
            item.submit();
            item.resolve();
        } catch (error) {
            item.reject(error);
        }
        first = false;
        remaining -= item.bytes;
        if (remaining <= 0) {
            return 0;
        }
    }
    return remaining;
}
