import { EnvOSPlatform } from "../core/os";
import { VirtualNet } from "../core/virtual-net";

import type { Platform } from "../core/platform";

export function webPlatform(wasm: URL): Platform {
	return {
		wasm,
		createNet: () => new VirtualNet().createSession(),
		createOS: (environment) => new EnvOSPlatform(environment),
	};
}
