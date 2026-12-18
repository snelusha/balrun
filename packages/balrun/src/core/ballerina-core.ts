import type { Fs } from "./fs";
import type { HTTPDispatchRequest, HTTPListenerReady, HTTPListenerResponse } from "./http-listener";
import type { NetTransport } from "./net";
import type { Environment } from "./os";

export type StreamWriter = {
	write: (chunk: string) => void;
};

export interface BallerinaRunOptions {
	/** Whether ANSI colors should be emitted. Defaults to `true`. */
	colors?: boolean;
	stdout?: StreamWriter;
	stderr?: StreamWriter;
	onListenerReady?: (listener: HTTPListenerReady) => void;
	/** TCP and UDP transport */
	net?: NetTransport;
	/** Environment exposed to Ballerina when running in a browser. */
	env?: Environment;
}

export type BallerinaRunResult = number;
export type BallerinaStopMode = "graceful" | "immediate";

export interface BallerinaInterpreterVersion {
	version: string;
	revision: string;
}

export interface BalrunVersion {
	balrun: string;
	interpreter: BallerinaInterpreterVersion;
}

export interface BallerinaCore {
	run(proxy: Fs, path: string, options?: BallerinaRunOptions): Promise<BallerinaRunResult>;
	version(): Promise<BallerinaInterpreterVersion>;
	stop(mode: BallerinaStopMode): boolean;
	dispatchHttpRequest(request: HTTPDispatchRequest): Promise<HTTPListenerResponse>;
}
