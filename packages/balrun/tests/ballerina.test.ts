import { describe, expect, it } from "bun:test";

import { BALRUN_VERSION, Ballerina, VirtualNet } from "../src/node";
import { MemFS } from "../src/core/memfs";

import type {
	BallerinaCore,
	BallerinaOptions,
	BallerinaRunOptions,
	BallerinaStopMode,
	Fs,
	HTTPDispatchRequest,
	HTTPListenerResponse,
} from "../src/node";

class SpyCore implements BallerinaCore {
	calls: Array<{ fs: Fs; path: string; options?: BallerinaRunOptions }> = [];
	signals: string[] = [];

	async version() {
		return { version: "dev", revision: "unknown" };
	}

	async run(fs: Fs, path: string, options?: BallerinaRunOptions) {
		this.calls.push({ fs, path, options });
		return 0;
	}

	stop(mode: BallerinaStopMode) {
		this.signals.push(mode);
		return true;
	}

	async dispatchHttpRequest(_request: HTTPDispatchRequest): Promise<HTTPListenerResponse> {
		return { statusCode: 200, headers: {}, body: new Uint8Array() };
	}
}

describe("Ballerina", () => {
	function createBallerina(options?: BallerinaOptions) {
		const core = new SpyCore();
		const defaultOptions = {
			core,
			fs: new MemFS({ "main.bal": "" }),
			...options,
		};

		return {
			ballerina: new Ballerina(defaultOptions),
			core,
		};
	}

	it("uses default run options", async () => {
		const { ballerina, core } = createBallerina();

		await ballerina.run("main.bal");
		expect(core.calls).toHaveLength(1);
		expect(core.calls[0]?.path).toBe("main.bal");
		expect(core.calls[0]?.options).toEqual({
			colors: true,
			stdout: undefined,
			stderr: undefined,
		});
	});

	it("allows constructor defaults to disable colors", async () => {
		const { ballerina, core } = createBallerina({ colors: false });

		await ballerina.run("main.bal");
		expect(core.calls[0]?.options?.colors).toBe(false);
	});

	it("overrides the network for one run", async () => {
		const net = new VirtualNet();
		const override = new VirtualNet();
		const { ballerina, core } = createBallerina({ net });

		await ballerina.run("main.bal", { net: override });
		await ballerina.run("main.bal");

		expect(core.calls[0]?.options?.net).toBe(override);
		expect(core.calls[1]?.options?.net).toBe(net);
	});

	it("passes environment defaults and per-run overrides to the core", async () => {
		const defaultEnv = new Map([["DEFAULT", "one"]]);
		const runEnv = new Map([["RUN", "two"]]);
		const { ballerina, core } = createBallerina({ env: defaultEnv });

		await ballerina.run("main.bal");
		await ballerina.run("main.bal", { env: runEnv });

		expect(core.calls[0]?.options?.env).toBe(defaultEnv);
		expect(core.calls[1]?.options?.env).toBe(runEnv);
	});

	it("overrides defaults with per-run options", async () => {
		const stdout = { write: () => {} };
		const { ballerina, core } = createBallerina({
			colors: false,
		});

		await ballerina.run("main.bal", { colors: true, stdout: stdout });
		expect(core.calls[0]?.options).toMatchObject({
			colors: true,
			stdout: stdout,
			stderr: undefined,
		});
	});

	it("reports the package and interpreter versions", async () => {
		const { ballerina } = createBallerina();

		expect(await ballerina.version()).toEqual({
			balrun: BALRUN_VERSION,
			interpreter: {
				version: "dev",
				revision: "unknown",
			},
		});
	});

	it("sends graceful and immediate stop signals", async () => {
		const { ballerina, core } = createBallerina();

		expect(await ballerina.stop()).toBe(true);
		expect(await ballerina.stop("immediate")).toBe(true);
		expect(core.signals).toEqual(["graceful", "immediate"]);
	});

	it("initializes with provided core and fs", async () => {
		const { ballerina, core } = createBallerina();

		expect(ballerina.init()).resolves.toBe(ballerina);
		await ballerina.run("main.bal");

		expect(core.calls).toHaveLength(1);
	});

	it("throws when run path is empty", async () => {
		const { ballerina, core } = createBallerina();

		expect(ballerina.run("")).rejects.toThrow("[balrun]: run path must not be empty.");
		expect(core.calls).toHaveLength(0);
	});

	it("allows retrying initialization after a bridge load failure", async () => {
		const ballerina = new Ballerina({
			fs: new MemFS({ "main.bal": "" }),
			wasmSource: "https://localhost:6969/missing.wasm",
		});

		expect(ballerina.run("main.bal")).rejects.toThrow(
			"[balrun]: failed to initialize the WASM bridge:",
		);
		expect(ballerina.run("main.bal")).rejects.toThrow(
			"[balrun]: failed to initialize the WASM bridge:",
		);
	});
});
