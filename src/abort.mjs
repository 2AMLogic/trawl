// Cancellation: the one error a cancelled render rejects with, and the check
// that raises it. Shared by the waits in src/state.mjs, src/pacing.mjs,
// src/robots.mjs and src/render.mjs, so a caller sees the same error
// wherever the signal caught the call.

// A distinct `name` (the platform's own for this) tells "the caller stopped
// this" apart from every other failure. `cause` is the signal's reason.
export class AbortError extends Error {
	constructor(signal) {
		super("the render was cancelled", { cause: signal?.reason });
		this.name = "AbortError";
	}
}

export function throwIfAborted(signal) {
	if (signal?.aborted) throw new AbortError(signal);
}
