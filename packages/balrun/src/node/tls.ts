import { constants, X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import { checkServerIdentity, createSecureContext } from "node:tls";

import { NetError } from "../core/net";

import type { ClientTLSOptions, TLSOptions } from "../core/net";
import type { ConnectionOptions, SecureVersion, TlsOptions } from "node:tls";

function version(value: number): SecureVersion {
	switch (value) {
		case 0x0301:
			return "TLSv1";
		case 0x0302:
			return "TLSv1.1";
		case 0x0303:
			return "TLSv1.2";
		case 0x0304:
			return "TLSv1.3";
		default:
			throw new NetError("ENOTSUP", `Unsupported TLS version: ${value}`);
	}
}

// Bun ignores TLS 1.3 cipher restrictions and requires OpenSSL names for older suites.
const bunCiphers: Record<string, string> = {
	TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256: "ECDHE-ECDSA-AES128-GCM-SHA256",
	TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384: "ECDHE-ECDSA-AES256-GCM-SHA384",
	TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256: "ECDHE-RSA-AES128-GCM-SHA256",
	TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384: "ECDHE-RSA-AES256-GCM-SHA384",
	TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256: "ECDHE-ECDSA-CHACHA20-POLY1305",
	TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256: "ECDHE-RSA-CHACHA20-POLY1305",
};

function cipherName(name: string) {
	if (!/^TLS_[A-Z0-9_]+$/.test(name))
		throw new NetError("EINVAL", `Unsupported TLS cipher: ${name}`);
	if (name.startsWith("TLS_RSA_WITH_"))
		throw new NetError("ENOTSUP", `Static RSA key exchange is not supported: ${name}`);
	if (name.startsWith("TLS_DH_") || name.startsWith("TLS_DHE_"))
		throw new NetError("ENOTSUP", `Finite-field DH key exchange is not supported: ${name}`);
	const cipher = process.versions.bun ? bunCiphers[name] : name;
	if (!cipher) throw new NetError("ENOTSUP", `Unsupported TLS cipher on Bun: ${name}`);
	// OpenSSL ignores unknown ciphers in a list.
	createSecureContext({ ciphers: cipher });
	return cipher;
}

function secureOptions(config: TLSOptions) {
	const { ca, cert, key } = config;
	if (!!cert !== !!key)
		throw new NetError("EINVAL", "TLS certificate and private key must be supplied together");
	if (ca) new X509Certificate(ca);
	const ciphers = config.ciphers.map(cipherName);
	let minVersion = config.minVersion || 0x0303;
	let maxVersion = config.maxVersion;
	if (ciphers.length) {
		if (config.ciphers.every((name) => name.includes("_WITH_")))
			maxVersion = Math.min(maxVersion || 0x0303, 0x0303);
		if (config.ciphers.every((name) => !name.includes("_WITH_")))
			minVersion = Math.max(minVersion, 0x0304);
	}
	if (maxVersion && maxVersion < minVersion)
		throw new NetError("EINVAL", "Invalid TLS version range");
	return {
		ca: ca && Buffer.from(ca),
		cert: cert && Buffer.from(cert),
		key: key && Buffer.from(key),
		minVersion: version(minVersion),
		maxVersion: maxVersion ? version(maxVersion) : undefined,
		ciphers: ciphers.length ? ciphers.join(":") : undefined,
		secureOptions: config.disableSessionTickets ? constants.SSL_OP_NO_TICKET : 0,
	};
}

export function clientTLS(config: ClientTLSOptions, host: string): ConnectionOptions {
	const name = config.serverName || host;
	return {
		...secureOptions(config),
		servername: isIP(name) ? undefined : name,
		rejectUnauthorized: !config.insecureSkipVerify,
		checkServerIdentity: (_, cert) =>
			config.skipHostnameVerification ? undefined : checkServerIdentity(name, cert),
	};
}

export function serverTLS(config: TLSOptions): TlsOptions {
	if (!config.cert || !config.key)
		throw new NetError("EINVAL", "TLS listener requires a certificate and private key");
	return { ...secureOptions(config), requestCert: !!config.ca, rejectUnauthorized: true };
}
