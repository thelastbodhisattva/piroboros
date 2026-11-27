// Lightweight, zero-allocation in-process cache telemetry registry.
// Tracks hit/miss/eviction counts and current occupancy with O(1) integer counters
// so hot paths pay no serialization or allocation cost.

export interface CacheStatsSnapshot {
	name: string;
	file: string;
	policy: string;
	maxCap: number | "weak";
	size: number | null;
	hits: number;
	misses: number;
	evictions: number;
	hitRatePct: number;
}

export interface CacheMetricHandle {
	hit(): void;
	miss(): void;
	evict(): void;
	reset(): void;
	snapshot(): CacheStatsSnapshot;
}

interface RegisteredCache {
	name: string;
	file: string;
	policy: string;
	maxCap: number | "weak";
	sizeFn?: () => number;
	hits: number;
	misses: number;
	evictions: number;
}

const registry = new Map<string, RegisteredCache>();

export function registerCache(opts: {
	name: string;
	file: string;
	policy: string;
	maxCap: number | "weak";
	size?: () => number;
}): CacheMetricHandle {
	const existing = registry.get(opts.name);
	const entry: RegisteredCache = existing ?? {
		name: opts.name,
		file: opts.file,
		policy: opts.policy,
		maxCap: opts.maxCap,
		sizeFn: opts.size,
		hits: 0,
		misses: 0,
		evictions: 0,
	};
	entry.file = opts.file;
	entry.policy = opts.policy;
	entry.maxCap = opts.maxCap;
	if (opts.size !== undefined) entry.sizeFn = opts.size;
	registry.set(opts.name, entry);

	const snapshot = (): CacheStatsSnapshot => {
		const total = entry.hits + entry.misses;
		const hitRatePct = total === 0 ? 0 : Math.round((entry.hits / total) * 10_000) / 100;
		return {
			name: entry.name,
			file: entry.file,
			policy: entry.policy,
			maxCap: entry.maxCap,
			size: entry.sizeFn === undefined ? null : entry.sizeFn(),
			hits: entry.hits,
			misses: entry.misses,
			evictions: entry.evictions,
			hitRatePct,
		};
	};

	return {
		hit() {
			entry.hits += 1;
		},
		miss() {
			entry.misses += 1;
		},
		evict() {
			entry.evictions += 1;
		},
		reset() {
			entry.hits = 0;
			entry.misses = 0;
			entry.evictions = 0;
		},
		snapshot,
	};
}

export function getAllCacheStats(): CacheStatsSnapshot[] {
	return [...registry.values()].map((entry) => {
		const total = entry.hits + entry.misses;
		return {
			name: entry.name,
			file: entry.file,
			policy: entry.policy,
			maxCap: entry.maxCap,
			size: entry.sizeFn === undefined ? null : entry.sizeFn(),
			hits: entry.hits,
			misses: entry.misses,
			evictions: entry.evictions,
			hitRatePct: total === 0 ? 0 : Math.round((entry.hits / total) * 10_000) / 100,
		};
	});
}

export function getCacheStats(name: string): CacheStatsSnapshot | undefined {
	const entry = registry.get(name);
	if (entry === undefined) return undefined;
	const total = entry.hits + entry.misses;
	return {
		name: entry.name,
		file: entry.file,
		policy: entry.policy,
		maxCap: entry.maxCap,
		size: entry.sizeFn === undefined ? null : entry.sizeFn(),
		hits: entry.hits,
		misses: entry.misses,
		evictions: entry.evictions,
		hitRatePct: total === 0 ? 0 : Math.round((entry.hits / total) * 10_000) / 100,
	};
}

export function resetAllCacheStats(): void {
	for (const entry of registry.values()) {
		entry.hits = 0;
		entry.misses = 0;
		entry.evictions = 0;
	}
}
