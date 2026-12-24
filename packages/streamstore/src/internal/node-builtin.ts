/**
 * Load a Node.js built-in module lazily without triggering static resolution
 * in browser bundlers or losing resolution when bundling the CommonJS build.
 */
export async function loadNodeBuiltin<T>(specifier: string): Promise<T> {
	if (typeof process !== "undefined") {
		const builtin = process.getBuiltinModule?.(specifier);
		if (builtin !== undefined) {
			return builtin as T;
		}
	}
	return (await import(
		/* webpackIgnore: true */
		/* @vite-ignore */
		specifier
	)) as T;
}
