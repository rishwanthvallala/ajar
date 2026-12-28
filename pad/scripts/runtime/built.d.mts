/** Every built file in the mirror, fetched if it is not; returns the folders of the engine and of a first Run's Python, unpacked. */
export function runtime(say?: (line: string) => void): Promise<{ engine: URL; first: URL | null }>;
