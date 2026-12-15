import { NetError } from "./net";

import type { SocketData } from "./net";

export function closed() {
	return new NetError("ERR_SOCKET_CLOSED", "Socket closed");
}

export class Inbox<T> {
	private items: T[] = [];
	private waiters = new Map<(item: T) => void, (error: Error) => void>();
	private failure?: Error;

	get empty() {
		return this.items.length === 0;
	}

	push(item: T, limit = Infinity): boolean {
		if (this.failure) return false;
		const waiter = this.waiters.keys().next().value;
		if (waiter) waiter(item);
		else if (this.items.length < limit) this.items.push(item);
		else return false;
		return true;
	}

	async take(signal?: AbortSignal): Promise<T> {
		signal?.throwIfAborted();
		if (this.items.length) return this.items.shift()!;
		if (this.failure) throw this.failure;
		return new Promise<T>((resolve, reject) => {
			const cleanup = () => {
				this.waiters.delete(receive);
				signal?.removeEventListener("abort", abort);
			};
			const receive = (item: T) => {
				cleanup();
				resolve(item);
			};
			const fail = (error: Error) => {
				cleanup();
				reject(error);
			};
			const abort = () => fail(signal?.reason);
			this.waiters.set(receive, fail);
			signal?.addEventListener("abort", abort, { once: true });
		});
	}

	close() {
		this.items.length = 0;
		this.fail(closed());
	}

	fail(error: Error, discard?: (item: T) => void) {
		this.failure ??= error;
		if (discard) for (const item of this.items.splice(0)) discard(item);
		for (const reject of this.waiters.values()) reject(error);
	}
}

export class PacketInbox extends Inbox<SocketData | Error> {
	async read(size: number, signal: AbortSignal): Promise<SocketData> {
		if (!Number.isSafeInteger(size) || size <= 0) throw new RangeError("Invalid read size");
		const packet = await this.take(signal);
		if (packet instanceof Error) throw packet;
		return { data: packet.data.subarray(0, size), peer: packet.peer };
	}
}
