/**
 * Picks the named-secret backend the settings select. It lives beside `store.ts` rather than in it
 * so the local store need not import `Settings`, which would cycle through the config registry.
 */
import type { CredentialCipher } from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { OpenBaoSecretStore } from "./openbao";
import { cfgSecretsBackend } from "./settings";
import { type SecretBackend, UserSecretStore } from "./store";

/** Open the configured backend; `agentDir` and `cipher` only matter to the local one. */
export async function openSecretStore(
	settings: Settings,
	agentDir = getAgentDir(),
	options: { cipher?: CredentialCipher } = {},
): Promise<SecretBackend> {
	if (cfgSecretsBackend.get(settings) === "openbao") return OpenBaoSecretStore.open(settings);
	return UserSecretStore.open(agentDir, options);
}
