import { afterEach, beforeEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { NetError, NodeNet, VirtualNet } from "../src/node";

import type { ClientTLSOptions, NetSession } from "../src/node";

const loopback = { host: "127.0.0.1", port: 0, family: 4 } as const;
const signal = new AbortController().signal;
const cert = readFileSync(new URL("./fixtures/localhost-cert.pem", import.meta.url));
const config: ClientTLSOptions = {
	cert,
	key: readFileSync(new URL("./fixtures/localhost-key.pem", import.meta.url)),
	ca: cert,
	serverName: "localhost",
	handshakeTimeout: 1000,
	minVersion: 0x0303,
	maxVersion: 0,
	ciphers: [],
	disableSessionTickets: true,
	insecureSkipVerify: false,
	skipHostnameVerification: false,
};

for (const Transport of [NodeNet, VirtualNet]) {
	describe(`${Transport.name} sockets`, () => {
		let net: NetSession;
		beforeEach(() => {
			net = new Transport().createSession();
		});
		afterEach(() => net.close());

		async function pair() {
			const listener = await net.listen(loopback);
			const client = await net.dial({ ...loopback, ...listener.local }, signal);
			return { client, peer: await listener.accept() };
		}

		it("preserves buffered bytes across cancelled reads", async () => {
			const { client, peer } = await pair();
			const controller = new AbortController();
			const pending = peer.read(1, controller.signal);
			controller.abort();
			await assert.rejects(pending);
			await client.write(Uint8Array.of(255, 0, 128), signal);
			assert.equal((await peer.read(1, signal))?.data[0], 255);
			await assert.rejects(peer.read(1, controller.signal));
			assert.deepEqual(Array.from((await peer.read(2, signal))!.data), [0, 128]);
			client.close();
			assert.equal(await peer.read(1, signal), null);
		});

		it("serializes overlapping TCP reads", async () => {
			const { client, peer } = await pair();
			const reads = [peer.read(1, signal), peer.read(1, signal), peer.read(1, signal)];
			await client.write(Uint8Array.of(1, 2), signal);
			await client.write(Uint8Array.of(3), signal);
			assert.deepEqual(
				(await Promise.all(reads)).map((chunk) => chunk?.data[0]),
				[1, 2, 3],
			);
			const eof = [peer.read(1, signal), peer.read(1, signal)];
			client.close();
			assert.deepEqual(await Promise.all(eof), [null, null]);
		});

		it("keeps TCP usable after cancelling a write", async () => {
			const { client, peer } = await pair();
			const controller = new AbortController();
			const pending = client.write(Uint8Array.of(1), controller.signal);
			controller.abort();
			await assert.rejects(
				pending,
				Transport === NodeNet ? { bytesWritten: 1 } : { name: "AbortError" },
			);
			await peer.write(Uint8Array.of(2), signal);
			assert.equal((await client.read(1, signal))?.data[0], 2);
		});

		it("unblocks pending accepts on shutdown", async () => {
			const listener = await net.listen(loopback);
			const pending = listener.accept();
			net.close();
			await assert.rejects(
				pending,
				(error) => error instanceof NetError && error.code === "ERR_SOCKET_CLOSED",
			);
		});

		it("reports connection refusal", async () => {
			await assert.rejects(net.dial(loopback, signal));
		});

		it("rejects TCP addresses outside the requested family", async () => {
			const listener = await net.listen(loopback);
			await assert.rejects(net.dial({ ...listener.local, family: 6 }, signal), NetError);
			await assert.rejects(
				net.dial({ host: "::1", port: listener.local.port, family: 4 }, signal),
				NetError,
			);
		});

		it("preserves UDP payloads and peer addresses", async () => {
			const server = await net.listenPacket(loopback);
			const client = await net.dialPacket({ ...loopback, ...server.local }, signal);
			const bytes = Uint8Array.of(0, 255, 127);
			await client.write(bytes, signal);
			bytes.fill(1);
			const message = await server.read(1024, signal);
			assert.deepEqual(Array.from(message!.data), [0, 255, 127]);
			assert.deepEqual(message!.peer, client.local);
			await server.write(message!.data, signal, message!.peer);
			assert.deepEqual(Array.from((await client.read(1024, signal))!.data), [0, 255, 127]);
			await client.write(bytes, signal);
			await client.write(bytes, signal);
			await server.read(1024, signal);
			server.close();
			await assert.rejects(server.read(1024, signal), { code: "ERR_SOCKET_CLOSED" });
		});

		it("discards the unread tail of a truncated UDP datagram", async () => {
			const server = await net.listenPacket(loopback);
			const client = await net.dialPacket({ ...loopback, ...server.local }, signal);
			await client.write(Uint8Array.of(1, 2, 3), signal);
			await client.write(Uint8Array.of(4), signal);
			await assert.rejects(server.read(0, signal), RangeError);
			const first = await server.read(1, signal);
			assert.deepEqual(Array.from(first!.data), [1]);
			assert.deepEqual(first!.peer, client.local);
			assert.deepEqual(Array.from((await server.read(3, signal))!.data), [4]);
		});
	});
}

describe("VirtualNet", () => {
	it("isolates networks and session lifetimes", async () => {
		const network = new VirtualNet();
		const server = network.createSession();
		const listener = await server.listen({ ...loopback, host: "0.0.0.0" });
		const { port } = listener.local;
		await assert.rejects(
			new VirtualNet().connect("localhost", port),
			(error) => error instanceof NetError && error.code === "ECONNREFUSED",
		);
		const other = network.createSession();
		await assert.rejects(other.listen({ ...loopback, port }), { code: "EADDRINUSE" });
		const conn = await network.connect("localhost", port);
		const peer = await listener.accept();
		await conn.write(Uint8Array.of(77));
		assert.equal((await peer.read(1, signal))?.data[0], 77);
		await peer.write(Uint8Array.of(42), signal);
		server.close();
		assert.deepEqual(await conn.read(), Uint8Array.of(42));
		assert.equal(await conn.read(), null);
		await assert.rejects(conn.write(Uint8Array.of(1)), { code: "ERR_SOCKET_CLOSED" });
		conn.close();
		const rebound = await other.listen({ ...loopback, port });
		rebound.close();
	});

	it("reports progress when a backpressured write is cancelled", async () => {
		const network = new VirtualNet();
		const server = network.createSession();
		const listener = await server.listen(loopback);
		const client = await network.connect("localhost", listener.local.port);
		const peer = await listener.accept();
		const capacity = 64 * 1024;
		const bytes = new Uint8Array(capacity + 1);
		bytes[capacity] = 42;
		const controller = new AbortController();
		const pending = client.write(bytes, controller.signal);
		setImmediate(() => controller.abort());
		await assert.rejects(pending, { bytesWritten: capacity, code: "ABORT_ERR" });
		const retry = client.write(bytes.subarray(capacity));
		assert.equal((await peer.read(bytes.length, signal))?.data.length, capacity);
		await retry;
		assert.equal((await peer.read(1, signal))?.data[0], 42);
		client.close();
		server.close();
	});

	it("rejects TLS without falling back to plaintext", async () => {
		const network = new VirtualNet().createSession();
		await assert.rejects(network.listen(loopback, config), { code: "ENOTSUP" });
		const listener = await network.listen(loopback);
		await assert.rejects(
			network.dial({ ...loopback, ...listener.local }, signal, undefined, config),
			{ code: "ENOTSUP" },
		);
		network.close();
	});
});

describe("TLS", () => {
	let net: NetSession;
	beforeEach(() => {
		net = new NodeNet().createSession();
	});
	afterEach(() => net.close());

	async function dial(client: Partial<ClientTLSOptions>, server: Partial<ClientTLSOptions> = {}) {
		const listener = await net.listen(loopback, { ...config, ...server });
		const socket = await net.dial({ ...loopback, ...listener.local }, signal, undefined, {
			...config,
			...client,
		});
		return { socket, listener };
	}

	it("supports mutual TLS", async () => {
		const { socket, listener } = await dial({});
		const peer = await listener.accept();
		await socket.write(Uint8Array.of(42), signal);
		assert.equal((await peer.read(1, signal))?.data[0], 42);
	});

	it("verifies trust when hostname checks are disabled", async () => {
		await assert.rejects(dial({ ca: undefined, skipHostnameVerification: true }));
	});

	it("verifies the server name", async () => {
		await assert.rejects(dial({ serverName: "wrong.invalid" }));
	});

	it("allows skipping only hostname verification", async () => {
		const { socket, listener } = await dial({
			serverName: "wrong.invalid",
			skipHostnameVerification: true,
		});
		assert.equal(socket.remote?.port, listener.local.port);
	});

	it("rejects missing TLS credentials and invalid settings", async () => {
		await assert.rejects(net.listen(loopback, { ...config, key: undefined }), /private key/);
		await assert.rejects(
			net.listen(loopback, { ...config, minVersion: 42 }),
			/Unsupported TLS version/,
		);
		await assert.rejects(
			net.listen(loopback, { ...config, ciphers: ["invalid"] }),
			/Unsupported TLS cipher/,
		);
		await assert.rejects(net.listen(loopback, { ...config, ciphers: ["TLS_UNKNOWN_INVALID"] }));
	});

	it("enforces TLS 1.2 cipher restrictions", async () => {
		const options = { ciphers: ["TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256"] };
		await dial(options, options);
		await assert.rejects(dial({ ciphers: ["TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384"] }, options));
	});

	it("limits the handshake time", async () => {
		const listener = await net.listen(loopback);
		await assert.rejects(
			net.dial({ ...loopback, ...listener.local }, signal, undefined, {
				...config,
				handshakeTimeout: 50,
			}),
			/handshake timed out/,
		);
	});
});
