import { describe, expect, it } from "bun:test";

import { MemFS, NodeNet, VirtualNet, WasmBridge } from "../src/node";
import { Ballerina as WebBallerina, WasmBridge as WebBridge } from "../src/web";

const wasm = new URL("../dist/ballerina.wasm", import.meta.url);
const fixture = Bun.file(new URL("./fixtures/udp.bal", import.meta.url));
const loopback = { host: "127.0.0.1", port: 0, family: 4 } as const;

describe("WASM network PAL", () => {
	it("loads a TLS CA certificate from MemFS", async () => {
		const bridge = await WasmBridge.load(wasm);
		const cert = await Bun.file(new URL("./fixtures/localhost-cert.pem", import.meta.url)).bytes();
		const key = await Bun.file(new URL("./fixtures/localhost-key.pem", import.meta.url)).bytes();
		const net = new NodeNet().createSession();
		const listener = await net.listen(loopback, {
			cert,
			key,
			minVersion: 0,
			maxVersion: 0,
			ciphers: [],
			disableSessionTickets: true,
		});
		const source = `import ballerina/ldap;
public function main() returns error? {
    ldap:Client directory = check new ({
        hostName: "127.0.0.1", port: ${listener.local.port},
        domainName: "test", password: "example", clientSecureSocket: {cert: "ca.pem"}
    });
    check directory->close();
}`;
		const fs = new MemFS({ "main.bal": source, "ca.pem": cert });
		const respond = async () => {
			const peer = await listener.accept();
			const signal = AbortSignal.timeout(3000);
			await peer.read(512, signal);
			await peer.write(Buffer.from("300c02010161070a010004000400", "hex"), signal);
		};
		try {
			const [exit] = await Promise.all([bridge.run(fs, "main.bal"), respond()]);
			expect(exit).toBe(0);
		} finally {
			net.close();
		}
	}, 15000);

	it("round-trips connected and unconnected UDP datagrams", async () => {
		const bridge = await WasmBridge.load(wasm);
		const net = new NodeNet().createSession();
		const socket = await net.listenPacket(loopback);
		const source = (await fixture.text()).replaceAll("12345", String(socket.local.port));
		const output: string[] = [];
		const echo = async () => {
			for (let i = 0; i < 2; i++) {
				const signal = AbortSignal.timeout(3000);
				const message = await socket.read(512, signal);
				await socket.write(message!.data, signal, message!.peer);
			}
		};
		try {
			const run = bridge.run(new MemFS({ "main.bal": source }), "main.bal", {
				stdout: { write: (chunk) => output.push(chunk) },
			});
			const [exit] = await Promise.all([run, echo()]);
			expect(exit).toBe(0);
			expect(output.join("").trim()).toBe("hello\nworld");
		} finally {
			net.close();
		}
	}, 15000);

	it("maps read deadlines to Ballerina timeouts", async () => {
		const bridge = await WasmBridge.load(wasm);
		const source = `import ballerina/udp;
public function main() returns error? {
    udp:Client socket = check new ({localHost: "127.0.0.1", timeout: 0.05});
    _ = check socket->receiveDatagram();
}`;
		const errors: string[] = [];
		const exit = await bridge.run(new MemFS({ "main.bal": source }), "main.bal", {
			stderr: { write: (chunk) => errors.push(chunk) },
		});
		expect(exit).not.toBe(0);
		expect(errors.join("")).toContain("Read timed out");
	}, 15000);

	it("restricts browser sockets to loopback by default", async () => {
		const bridge = await WebBridge.load(fetch(wasm));
		const source = `import ballerina/udp;
public function main() returns error? {
    udp:ConnectClient socket = check new ("localhost", 12345);
    check socket->writeBytes("hello".toBytes());
    check socket->close();
}`;
		expect(await bridge.run(new MemFS({ "main.bal": source }), "main.bal")).toBe(0);
		const errors: string[] = [];
		const external = source.replace("localhost", "outside.invalid");
		const exit = await bridge.run(new MemFS({ "main.bal": external }), "main.bal", {
			stderr: { write: (chunk) => errors.push(chunk) },
		});
		expect(exit).not.toBe(0);
		expect(errors.join("")).toContain("VirtualNet only supports loopback");
	}, 15000);

	it("keeps the shared UDP service running between client runs", async () => {
		const ready = Promise.withResolvers<void>();
		const network = new VirtualNet({
			onBind({ protocol, port }) {
				if (protocol === "udp" && port === 12345) ready.resolve();
			},
		});
		const server = new WebBallerina({
			net: network,
			core: await WebBridge.load(fetch(wasm)),
			fs: new MemFS({
				"main.bal": await Bun.file(new URL("./fixtures/udp-listener.bal", import.meta.url)).text(),
			}),
		});
		const output: string[] = [];
		const client = new WebBallerina({
			net: network,
			core: await WebBridge.load(fetch(wasm)),
			fs: new MemFS({ "main.bal": await fixture.text() }),
			stdout: { write: (chunk) => output.push(chunk) },
		});
		const running = server.run("main.bal");
		try {
			await Promise.race([
				ready.promise,
				running.then(() => {
					throw new Error("UDP service exited before binding");
				}),
			]);
			expect(await client.run("main.bal")).toBe(0);
			expect(await client.run("main.bal")).toBe(0);
			expect(output.join("").trim()).toBe("hello\nworld\nhello\nworld");
		} finally {
			await server.stop();
			await running;
		}
		const rebound = await network.createSession().listenPacket({ ...loopback, port: 12345 });
		rebound.close();
	}, 15000);
});
