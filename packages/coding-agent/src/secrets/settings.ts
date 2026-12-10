/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { configureCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { effect, register } from "../config/registry";

// ────────────────────────────────────────────────────────────────────────
// Providers
// ────────────────────────────────────────────────────────────────────────

export const SECRETS_MODES = ["auto", "on", "off"] as const;
export type SecretsMode = (typeof SECRETS_MODES)[number];

export function isSecretsScannerEnabled(mode: SecretsMode): boolean {
	return mode === "on";
}

export function isSecretsPasteEnabled(mode: SecretsMode): boolean {
	return mode !== "off";
}

export const cfgSecretsEnabled = register({
	id: "secrets.enabled",
	type: "enum",
	values: SECRETS_MODES,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Privacy",
		label: "Hide Secrets",
		description:
			"auto: obfuscate pasted and @s: secrets; on: also scan env vars, secrets.yml, and built-in credential patterns; off: disabled",
	},
});
// Process-wide fallback for requests outside a session; a session's own requests redact per its
// settings (`withCredentialRedaction` in `sdk.ts`), whichever instance holds the effects.
effect(cfgSecretsEnabled, mode => configureCredentialRedaction(isSecretsScannerEnabled(mode)));

export const SECRETS_BACKENDS = ["local", "openbao"] as const;
export type SecretsBackend = (typeof SECRETS_BACKENDS)[number];

export const cfgSecretsBackend = register({
	id: "secrets.backend",
	type: "enum",
	values: SECRETS_BACKENDS,
	default: "local",
	ui: {
		tab: "providers",
		group: "Privacy",
		label: "Secret storage",
		description:
			"local: agent.db on this machine; openbao: the agents/ KV mount, shared by every client and recorded in its audit log",
	},
});

export const cfgSecretsOpenBaoAddress = register({
	id: "secrets.openbaoAddress",
	type: "string",
	default: "https://openbao.ts.2143.me",
	ui: {
		tab: "providers",
		group: "Privacy",
		label: "OpenBao address",
		description: "Base URL of the OpenBao server holding the secrets, without a trailing /v1",
	},
});

export const cfgSecretsOpenBaoMount = register({
	id: "secrets.openbaoMount",
	type: "string",
	default: "agents",
	ui: {
		tab: "providers",
		group: "Privacy",
		label: "OpenBao KV mount",
		description: "KV v2 mount that holds the named secrets, one secret per key under it",
	},
});

export const cfgSecretsOpenBaoCredentials = register({
	id: "secrets.openbaoCredentials",
	type: "string",
	default: "~/.config/omp/openbao-approle",
	ui: {
		tab: "providers",
		group: "Privacy",
		label: "OpenBao AppRole credential file",
		description: "A file of role_id= and secret_id= lines, readable only by its owner",
	},
});
