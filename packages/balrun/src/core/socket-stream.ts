import { NetError } from "./net";
import { closed, Inbox } from "./socket-inbox";

import type { SocketData } from "./net";

export const ACCEPT_BACKLOG = 128;
export const UDP_QUEUE_LIMIT = 256;
export const STREAM_BUFFER_SIZE = 64 * 1024;

export function interruptedWrite(cause: unknown, bytesWritten: number) {
	if (!bytesWritten) return cause;
	const code = cause instanceof NetError ? cause.code : "ABORT_ERR";
	const error = new NetError(code, "Write interrupted", bytesWritten);
	error.cause = cause;
	return error;
}

export class SocketLock {
	private turn = new Inbox<void>();

	constructor() {
		this.turn.push(undefined);
	}

	async run<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
		await this.turn.take(signal);
		try {
			signal.throwIfAborted();
			return await operation();
		} finally {
			this.turn.push(undefined);
		}
	}
}

export class StreamReader {
	private lock = new SocketLock();
	private chunks = new Inbox<Uint8Array | null>();
	private rest?: Uint8Array | null;
	private stopped = false;

	push(chunk: Uint8Array) {
		if (chunk.length) this.chunks.push(chunk);
	}

	read(size: number, signal: AbortSignal, resume?: () => void): Promise<SocketData | null> {
		return this.lock.run(signal, async () => {
			if (!Number.isSafeInteger(size) || size <= 0) throw new RangeError("Invalid read size");
			if (this.stopped) throw closed();
			if (this.rest === null) return null;
			if (!this.rest?.length) {
				if (this.chunks.empty) resume?.();
				this.rest = await this.chunks.take(signal);
				if (this.stopped) throw closed();
				if (this.rest === null) return null;
			}
			const data = this.rest.subarray(0, size);
			this.rest = this.rest.subarray(size);
			return { data };
		});
	}

	end() {
		this.chunks.push(null);
	}

	fail(error: Error) {
		this.chunks.fail(error);
	}

	close() {
		this.stopped = true;
		this.rest = undefined;
		this.chunks.close();
	}
}
