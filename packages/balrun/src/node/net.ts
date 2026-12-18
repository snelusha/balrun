import { createSocket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { connect, createServer, isIP } from "node:net";
import * as tls from "node:tls";

import { NetError } from "../core/net";
import { closed, Inbox, PacketInbox } from "../core/socket-inbox";
import {
	ACCEPT_BACKLOG,
	interruptedWrite,
	StreamReader,
	UDP_QUEUE_LIMIT,
} from "../core/socket-stream";
import { clientTLS, serverTLS } from "./tls";

import type {
	ClientTLSOptions,
	Connection,
	Endpoint,
	Listener,
	NetSession,
	NetTransport,
	SocketOptions,
	TLSOptions,
} from "../core/net";
import type { Socket as DatagramSocket } from "node:dgram";
import type { AddressInfo, Server, Socket } from "node:net";

function endpoint({ address, port }: AddressInfo): Endpoint {
	return { host: address, port };
}

async function resolveHost(host: string, family: SocketOptions["family"], signal?: AbortSignal) {
	const ip = isIP(host);
	if (ip) {
		if (family && ip !== family)
			throw new NetError("EAFNOSUPPORT", `Expected an IPv${family} address: ${host}`);
		return host;
	}
	// dns.lookup doesn't accept an AbortSignal.
	const { promise, reject } = Promise.withResolvers<never>();
	const abort = () => reject(signal?.reason);
	signal?.throwIfAborted();
	signal?.addEventListener("abort", abort, { once: true });
	try {
		const result = await Promise.race([lookup(host, { family, order: "ipv4first" }), promise]);
		return result.address;
	} finally {
		signal?.removeEventListener("abort", abort);
	}
}

function send(
	signal: AbortSignal,
	size: number,
	write: (done: (err?: Error | null) => void) => void,
	pending?: Set<(error: Error) => void>,
) {
	return new Promise<void>((resolve, reject) => {
		signal.throwIfAborted();
		const abort = () => done(interruptedWrite(signal.reason, size));
		const done = (error?: unknown) => {
			pending?.delete(done);
			signal.removeEventListener("abort", abort);
			if (error) reject(error);
			else resolve();
		};
		pending?.add(done);
		signal.addEventListener("abort", abort, { once: true });
		try {
			write(done);
		} catch (error) {
			done(error);
		}
	});
}

function stream(socket: Socket): Connection {
	const reader = new StreamReader();
	let failed = false;
	socket.on("data", (chunk: Buffer) => {
		socket.pause();
		reader.push(chunk);
	});
	socket.on("error", (error) => {
		failed = true;
		reader.fail(error);
	});
	socket.once("end", () => reader.end());
	socket.once("close", () => {
		if (!failed && !socket.readableEnded) reader.close();
	});
	return {
		local: endpoint(socket.address() as AddressInfo),
		remote: { host: socket.remoteAddress!, port: socket.remotePort! },
		read: (size, signal) => reader.read(size, signal, () => socket.resume()),
		write: (data, signal) => send(signal, data.byteLength, (done) => socket.write(data, done)),
		close: () => {
			reader.close();
			socket.destroy();
		},
	};
}

export class NodeNet implements NetTransport {
	createSession(): NetSession {
		return new NodeSession();
	}
}

class NodeSession implements NetSession {
	private resources = new Set<() => void>();
	private stopped = false;

	close() {
		this.stopped = true;
		for (const close of this.resources) close();
		this.resources.clear();
	}

	private track(resource: Socket | Server | DatagramSocket, close: () => void) {
		if (this.stopped) {
			close();
			throw closed();
		}
		this.resources.add(close);
		resource.once("close", () => this.resources.delete(close));
	}

	async dial(
		options: SocketOptions,
		signal: AbortSignal,
		local?: Endpoint,
		config?: ClientTLSOptions,
	): Promise<Connection> {
		signal.throwIfAborted();
		const host = options.family
			? await resolveHost(options.host, options.family, signal)
			: options.host;
		const localAddress = local?.host
			? await resolveHost(local.host, options.family, signal)
			: undefined;
		signal.throwIfAborted();
		if (this.stopped) throw closed();
		const target = { ...options, host, localAddress, localPort: local?.port };
		const socket = config
			? tls.connect({ ...target, ...clientTLS(config, options.host) })
			: connect(target);
		const close = () => socket.destroy();
		this.track(socket, close);
		let timer: ReturnType<typeof setTimeout> | undefined;
		if (config && config.handshakeTimeout > 0) {
			socket.once("connect", () => {
				timer = setTimeout(
					() => socket.destroy(new NetError("ETIMEDOUT", "TLS handshake timed out")),
					config.handshakeTimeout,
				);
			});
		}
		try {
			await ready(socket, config ? "secureConnect" : "connect", signal);
			return stream(socket);
		} catch (error) {
			close();
			throw error;
		} finally {
			clearTimeout(timer);
		}
	}

	async listen({ host, port, family }: SocketOptions, config?: TLSOptions): Promise<Listener> {
		const address = host ? await resolveHost(host, family) : family === 4 ? "0.0.0.0" : "::";
		if (this.stopped) throw closed();
		const inbox = new Inbox<Connection>();
		const trackSocket = (socket: Socket) => {
			if (this.stopped) socket.destroy();
			else this.track(socket, () => socket.destroy());
		};
		const accept = (socket: Socket) => {
			if (this.stopped) return void socket.destroy();
			if (!config) trackSocket(socket);
			if (!inbox.push(stream(socket), ACCEPT_BACKLOG)) socket.destroy();
		};
		const server = config ? tls.createServer(serverTLS(config), accept) : createServer(accept);
		// server.close() leaves pending TLS handshakes open.
		if (config) server.on("connection", trackSocket);
		server.on("error", (error) => inbox.fail(error));
		let closing = false;
		const close = () => {
			if (closing) return;
			closing = true;
			inbox.fail(closed(), (connection) => connection.close());
			server.close();
		};
		this.track(server, close);
		try {
			server.listen({
				host: address,
				port,
				ipv6Only: family === 6,
			});
			await ready(server, "listening");
			return {
				local: endpoint(server.address() as AddressInfo),
				accept: () => inbox.take(),
				close,
			};
		} catch (error) {
			close();
			throw error;
		}
	}

	async resolvePacketAddr(
		{ host, port, family }: SocketOptions,
		signal?: AbortSignal,
	): Promise<Endpoint> {
		const address = await resolveHost(host || (family === 6 ? "::" : "0.0.0.0"), family, signal);
		return { host: address, port };
	}

	dialPacket(options: SocketOptions, signal: AbortSignal, local?: Endpoint) {
		return this.packet(options, signal, local);
	}

	listenPacket(options: SocketOptions) {
		return this.packet(options);
	}

	private async packet(
		options: SocketOptions,
		signal?: AbortSignal,
		local?: Endpoint,
	): Promise<Connection> {
		signal?.throwIfAborted();
		const target = await this.resolvePacketAddr(options, signal);
		signal?.throwIfAborted();
		if (this.stopped) throw closed();
		const socket = createSocket(isIP(target.host) === 6 ? "udp6" : "udp4");
		const inbox = new PacketInbox();
		const pending = new Set<(error: Error) => void>();
		let closing = false;
		const finish = () => {
			closing = true;
			inbox.close();
			// Node skips send callbacks when closed during peer lookup.
			for (const done of pending) done(closed());
		};
		const close = () => {
			if (closing) return;
			finish();
			socket.close();
		};
		this.track(socket, close);
		socket.once("close", finish);
		socket.on("error", (error) => inbox.push(error, UDP_QUEUE_LIMIT));
		socket.on("message", (data, peer) =>
			inbox.push({ data, peer: endpoint(peer) }, UDP_QUEUE_LIMIT),
		);
		try {
			const bind = signal ? local : target;
			socket.bind(bind?.port ?? 0, bind?.host);
			await ready(socket, "listening", signal);
			if (signal) {
				// Bun requires an int32 port here.
				socket.connect(target.port | 0, target.host);
				await ready(socket, "connect", signal);
			}
			return {
				local: endpoint(socket.address()),
				remote: signal ? target : undefined,
				read: (size, abort) => inbox.read(size, abort),
				write: (data, abort, peer) => {
					if (closing) return Promise.reject(closed());
					return send(
						abort,
						data.byteLength,
						(done) => {
							if (peer) socket.send(data, peer.port, peer.host, done);
							else socket.send(data, done);
						},
						peer ? pending : undefined,
					);
				},
				close,
			};
		} catch (error) {
			close();
			throw error;
		}
	}
}

async function ready(
	target: Socket | Server | DatagramSocket,
	event: string,
	signal?: AbortSignal,
) {
	const controller = new AbortController();
	const onClose = () => controller.abort(closed());
	target.once("close", onClose);
	try {
		await once(target, event, {
			signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
		});
	} catch (error) {
		if (controller.signal.aborted) throw controller.signal.reason;
		throw error;
	} finally {
		target.off("close", onClose);
	}
}
