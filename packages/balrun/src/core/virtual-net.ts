import { NetError } from "./net";
import { closed, Inbox, PacketInbox } from "./socket-inbox";
import {
	ACCEPT_BACKLOG,
	interruptedWrite,
	SocketLock,
	STREAM_BUFFER_SIZE,
	StreamReader,
	UDP_QUEUE_LIMIT,
} from "./socket-stream";

import type {
	ClientTLSOptions,
	Connection,
	Endpoint,
	Listener,
	NetSession,
	NetTransport,
	SocketOptions,
	TLSOptions,
} from "./net";

const FIRST_EPHEMERAL_PORT = 49152;
const MAX_PORT = 65535;

function resolve({ host, port }: Endpoint, family: SocketOptions["family"] = 0): Endpoint {
	if (!Number.isInteger(port) || port < 0 || port > MAX_PORT)
		throw new RangeError(`Invalid port: ${port}`);
	if (!host || host.toLowerCase() === "localhost") host = family === 6 ? "::1" : "127.0.0.1";
	if (host === "0.0.0.0") host = "127.0.0.1";
	if (host === "::") host = "::1";
	if ((host !== "127.0.0.1" || family === 6) && (host !== "::1" || family === 4)) {
		throw new NetError("ENOTFOUND", `VirtualNet only supports loopback addresses: ${host}`);
	}
	return { host, port };
}

function key({ host, port }: Endpoint) {
	return `${host}:${port}`;
}

class Ports<T> {
	private entries = new Map<string, T>();
	private next = FIRST_EPHEMERAL_PORT;

	bind(address: Endpoint, value: T): Endpoint {
		if (address.port === 0) {
			for (let i = FIRST_EPHEMERAL_PORT; i <= MAX_PORT; i++) {
				address = { host: address.host, port: this.next };
				this.next = this.next === MAX_PORT ? FIRST_EPHEMERAL_PORT : this.next + 1;
				if (!this.get(address)) break;
			}
		}
		if (this.get(address)) throw new NetError("EADDRINUSE", key(address));
		this.entries.set(key(address), value);
		return Object.freeze(address);
	}

	get(address: Endpoint) {
		return this.entries.get(key(address));
	}
	remove(address: Endpoint) {
		this.entries.delete(key(address));
	}
}

class Pipe {
	private reader = new StreamReader();
	private writer = new SocketLock();
	private space = new Inbox<void>();
	private buffered = 0;
	private ended = false;

	write(data: Uint8Array, signal: AbortSignal) {
		return this.writer.run(signal, async () => {
			if (this.ended) throw closed();
			let offset = 0;
			while (offset < data.length) {
				if (this.buffered === STREAM_BUFFER_SIZE) {
					try {
						await this.space.take(signal);
						signal.throwIfAborted();
						if (this.ended) throw closed();
					} catch (error) {
						throw interruptedWrite(error, offset);
					}
				}
				const chunk = data.subarray(offset, offset + STREAM_BUFFER_SIZE - this.buffered);
				this.reader.push(new Uint8Array(chunk));
				this.buffered += chunk.length;
				offset += chunk.length;
			}
		});
	}

	async read(size: number, signal: AbortSignal) {
		const chunk = await this.reader.read(size, signal);
		if (chunk) {
			this.buffered -= chunk.data.length;
			this.space.push(undefined, 0);
		}
		return chunk;
	}

	end() {
		this.ended = true;
		this.space.fail(closed());
		this.reader.end();
	}

	close() {
		this.ended = true;
		this.space.fail(closed());
		this.reader.close();
	}
}

interface DatagramSink {
	peer?: Endpoint;
	inbox: PacketInbox;
}

export interface VirtualNetOptions {
	onBind?: (address: Endpoint & { protocol: "tcp" | "udp" }) => void;
}

class Network {
	readonly onBind?: VirtualNetOptions["onBind"];

	constructor(options: VirtualNetOptions) {
		this.onBind = options.onBind;
	}

	readonly tcp = new Ports<Inbox<Connection> | "client">();
	readonly udp = new Ports<DatagramSink>();
}

class VirtualSession implements NetSession {
	private readonly network: Network;
	private resources = new Set<() => void>();
	private stopped = false;

	constructor(network: Network) {
		this.network = network;
	}

	close() {
		this.stopped = true;
		for (const close of this.resources) close();
	}

	private own<T extends { close(): void }>(resource: T): T {
		const release = resource.close;
		const close = () => {
			if (this.resources.delete(close)) release();
		};
		if (this.stopped) {
			release();
			throw closed();
		}
		this.resources.add(close);
		return { ...resource, close };
	}

	private bound<T extends Listener | Connection>(
		protocol: "tcp" | "udp",
		socket: T,
		signal?: AbortSignal,
	): T {
		try {
			this.network.onBind?.({ protocol, ...socket.local });
			signal?.throwIfAborted();
			if (this.stopped) throw closed();
			return socket;
		} catch (error) {
			socket.close();
			throw error;
		}
	}

	private address(options: SocketOptions, tls?: TLSOptions) {
		if (this.stopped) throw closed();
		if (tls) throw new NetError("ENOTSUP", "VirtualNet does not support TLS");
		return resolve(options, options.family);
	}

	async listen(options: SocketOptions, tls?: TLSOptions): Promise<Listener> {
		const pending = new Inbox<Connection>();
		const local = this.network.tcp.bind(this.address(options, tls), pending);
		const listener = this.own({
			local,
			accept: async () => this.own(await pending.take()),
			close: () => {
				this.network.tcp.remove(local);
				pending.fail(closed(), (socket) => socket.close());
			},
		});
		return this.bound("tcp", listener);
	}

	async dial(
		options: SocketOptions,
		signal: AbortSignal,
		bind?: Endpoint,
		tls?: ClientTLSOptions,
	): Promise<Connection> {
		signal.throwIfAborted();
		const remote = this.address(options, tls);
		const listener = this.network.tcp.get(remote);
		if (!listener || listener === "client") throw new NetError("ECONNREFUSED", key(remote));
		const local = this.network.tcp.bind(
			resolve(bind ?? { host: "", port: 0 }, remote.host === "::1" ? 6 : 4),
			"client",
		);
		const incoming = new Pipe();
		const outgoing = new Pipe();
		const peer: Connection = {
			local: remote,
			remote: local,
			read: (size, signal) => outgoing.read(size, signal),
			write: (data, signal) => incoming.write(data, signal),
			close: () => {
				outgoing.close();
				incoming.end();
			},
		};
		const client = this.own<Connection>({
			local,
			remote,
			read: (size, signal) => incoming.read(size, signal),
			write: (data, signal) => outgoing.write(data, signal),
			close: () => {
				this.network.tcp.remove(local);
				incoming.close();
				outgoing.end();
			},
		});
		this.bound("tcp", client, signal);
		if (!listener.push(peer, ACCEPT_BACKLOG)) {
			client.close();
			throw new NetError("ECONNREFUSED", key(remote));
		}
		return client;
	}

	async resolvePacketAddr(options: SocketOptions) {
		return this.address(options);
	}

	async listenPacket(options: SocketOptions) {
		return this.bound("udp", this.packet(this.address(options)));
	}

	async dialPacket(options: SocketOptions, signal: AbortSignal, bind?: Endpoint) {
		signal.throwIfAborted();
		const peer = this.address(options);
		const local = resolve(bind ?? { host: "", port: 0 }, peer.host === "::1" ? 6 : 4);
		return this.bound("udp", this.packet(local, peer), signal);
	}

	private packet(address: Endpoint, remote?: Endpoint): Connection {
		const inbox = new PacketInbox();
		const ports = this.network.udp;
		const local = ports.bind(address, { peer: remote, inbox });
		let active = true;
		return this.own({
			local,
			remote,
			read: (size, signal) => inbox.read(size, signal),
			write: async (data, signal, peer) => {
				signal.throwIfAborted();
				if (!active) throw closed();
				if (!!remote === !!peer)
					throw new NetError("EINVAL", "Expected a destination only for unconnected UDP sockets");
				const destination = remote ?? resolve(peer!, local.host === "::1" ? 6 : 4);
				const receiver = ports.get(destination);
				if (!receiver || (receiver.peer && key(receiver.peer) !== key(local))) return;
				receiver.inbox.push({ data: new Uint8Array(data), peer: local }, UDP_QUEUE_LIMIT);
			},
			close: () => {
				active = false;
				ports.remove(local);
				inbox.close();
			},
		});
	}
}

export class VirtualNet implements NetTransport {
	private readonly network: Network;

	constructor(options: VirtualNetOptions = {}) {
		this.network = new Network(options);
	}

	createSession(): NetSession {
		return new VirtualSession(this.network);
	}

	/** Reads return null at EOF. */
	async connect(host: string, port: number, signal = new AbortController().signal) {
		const socket = await this.createSession().dial({ host, port, family: 0 }, signal);
		return {
			local: socket.local,
			remote: socket.remote!,
			async read(size = STREAM_BUFFER_SIZE, abort = signal) {
				return (await socket.read(size, abort))?.data ?? null;
			},
			write: (data: Uint8Array, abort = signal) => socket.write(data, abort),
			close: socket.close,
		};
	}
}
