export class NetError extends Error {
	readonly code: string;
	readonly bytesWritten?: number;

	constructor(code: string, message?: string, bytesWritten?: number) {
		super(message === undefined ? code : `${code}: ${message}`);
		this.name = "NetError";
		this.code = code;
		this.bytesWritten = bytesWritten;
	}
}

export interface Endpoint {
	host: string;
	port: number;
}

export interface SocketOptions extends Endpoint {
	family: 0 | 4 | 6;
}

export interface TLSOptions {
	cert?: Uint8Array;
	key?: Uint8Array;
	ca?: Uint8Array;
	minVersion: number;
	maxVersion: number;
	ciphers: string[];
	disableSessionTickets: boolean;
}

export interface ClientTLSOptions extends TLSOptions {
	serverName: string;
	insecureSkipVerify: boolean;
	skipHostnameVerification: boolean;
	handshakeTimeout: number;
}

export interface SocketData {
	data: Uint8Array;
	peer?: Endpoint;
}

export interface Connection {
	local: Endpoint;
	remote?: Endpoint;
	read(size: number, signal: AbortSignal): Promise<SocketData | null>;
	/** On partial failure, reject with the number of accepted bytes in error.bytesWritten. */
	write(data: Uint8Array, signal: AbortSignal, peer?: Endpoint): Promise<void>;
	close(): void;
}

export interface Listener {
	local: Endpoint;
	accept(): Promise<Connection>;
	close(): void;
}

export interface NetTransport {
	createSession(): NetSession;
}

export interface NetSession {
	dial(
		options: SocketOptions,
		signal: AbortSignal,
		local?: Endpoint,
		tls?: ClientTLSOptions,
	): Promise<Connection>;
	listen(options: SocketOptions, tls?: TLSOptions): Promise<Listener>;
	dialPacket(options: SocketOptions, signal: AbortSignal, local?: Endpoint): Promise<Connection>;
	listenPacket(options: SocketOptions): Promise<Connection>;
	resolvePacketAddr(options: SocketOptions): Promise<Endpoint>;
	close(): void;
}
