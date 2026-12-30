/** Absolute coordinates, independent of the renderer's floating origin. */
export type BlockPoint = readonly [number, number, number];
export interface BlockBounds {
    readonly min: BlockPoint;
    readonly max: BlockPoint;
}
export interface BlockView {
    readonly id: string;
    readonly focus: BlockPoint;
    readonly bounds: BlockBounds;
    readonly jump?: boolean;
}
export interface BlockQuery {
    readonly view: BlockView;
    readonly search: BlockBounds;
}
export interface BlockCandidate<T> {
    readonly key: string;
    readonly source: string;
    readonly bounds: BlockBounds;
    readonly sourceBytes: number;
    readonly placementBytes: number;
    readonly data: T;
}
export interface BlockOptions<T, S, P> {
    readonly budgetBytes: number;
    readonly maxPlacements: number;
    readonly maxCandidates: number;
    readonly maxViews: number;
    readonly warmDistance: number;
    readonly retainDistance: number;
    readonly leadSeconds: number;
    readonly maxLeadDistance: number;
    readonly maxPredictions: number;
    readonly maxSourcesLoading: number;
    readonly maxPlacementsLoading: number;
    /** Allow synchronous submission by visible sources (also prefetches once visible demand is met) between confirmation and the next update, within the remaining frame budget. */
    readonly useSpareUploadBudget?: boolean;
    /** Prepare one shared source. Pass a group signal to cancel uploads on sibling failure. */
    readonly prepare: (block: BlockCandidate<T>, signal: AbortSignal, upload: (bytes: number, submit: () => void, cancel?: AbortSignal) => Promise<void>) => Promise<S>;
    /** Attach hidden bindings. Roll back partial additions before rejecting. */
    readonly stage: (block: BlockCandidate<T>, source: S, signal: AbortSignal) => Promise<P>;
    readonly show: (placement: P) => void;
    readonly remove: (placement: P) => void;
    readonly release: (source: S) => void;
    /** Synchronous, visible-first local query. Stop as soon as emit returns false. */
    readonly query: (query: BlockQuery, emit: (block: BlockCandidate<T>) => boolean) => void;
    /** Receive a recoverable adapter failure once, before explicit retry. */
    readonly onError?: (error: unknown, block: BlockCandidate<T>) => void;
    readonly wake?: () => void;
}
export interface BlockFrame {
    readonly nowMs: number;
    readonly intervalMs: number | null;
    readonly renderMs: number | null;
}
export interface BlockStats {
    readonly resident: number;
    readonly loading: number;
    readonly sources: number;
    readonly queuedUploads: number;
    readonly missingVisible: number;
    readonly deferredVisible: number;
    readonly failed: number;
    readonly truncated: boolean;
    readonly reservedBytes: number;
    readonly retainedCopyBytes: number;
    readonly limited: boolean;
}
