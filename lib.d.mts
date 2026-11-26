// Tool payloads remain opaque to the transport; the library owns their shape.
export function buildIndex(): Promise<unknown>;
export function searchWithFallback(query: unknown, limit?: unknown): unknown;
export function loadSkillById(id: unknown): Promise<unknown>;
