/**
 * Named secrets in an OpenBao KV v2 mount: every client on the estate reads the same values and the
 * vault's audit log records who read them. The protocol is plain HTTP+JSON and this needs six
 * paths, so there is no client dependency (OpenBao publishes an official client for Go only).
 *
 * Credentials come from an AppRole credential file the way the dotfiles' `omp-secret` writes it —
 * `role_id=` and `secret_id=` lines — and the token is held in memory only; nothing here writes a
 * token to disk.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { Settings } from "../config/settings";
import { normalizeSecretId } from "./id";
import { cfgSecretsOpenBaoAddress, cfgSecretsOpenBaoCredentials, cfgSecretsOpenBaoMount } from "./settings";
import { type SecretBackend, SecretStoreError, type StoredSecretMeta } from "./store";

/** Every request, so a vault that stops answering fails the call instead of hanging the client. */
const REQUEST_TIMEOUT_MS = 8_000;

/** Re-login when the held token has less than this left, rather than mid-request. */
const TOKEN_REFRESH_MS = 300_000;

/** `listMeta` reads one metadata row per key, so its answer is reused briefly. */
const LIST_CACHE_MS = 30_000;

const LoginResponse = type({ auth: { "client_token?": "string", "lease_duration?": "number" } });
const ReadResponse = type({ "data?": { "data?": { "value?": "unknown" } } });
const WriteResponse = type({ "data?": { "created_time?": "string", "updated_time?": "string" } });
const ListResponse = type({ "data?": { "keys?": "string[]" } });

interface AppRoleCredentials {
	readonly roleId: string;
	readonly secretId: string;
}

interface HeldToken {
	readonly token: string;
	readonly expiresAt: number;
}

interface ListCache {
	readonly at: number;
	readonly rows: readonly StoredSecretMeta[];
}

/** Expand a leading `~`, matching how the settings file spells paths. */
function expandHome(file: string): string {
	return file === "~" ? os.homedir() : file.startsWith("~/") ? path.join(os.homedir(), file.slice(2)) : file;
}

/** `role_id=` / `secret_id=` lines; a missing or unreadable file is an unusable backend. */
function readAppRoleCredentials(file: string): AppRoleCredentials {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch {
		throw new SecretStoreError("unavailable");
	}
	let roleId: string | undefined;
	let secretId: string | undefined;
	for (const line of text.split("\n")) {
		const at = line.indexOf("=");
		if (at <= 0) continue;
		const key = line.slice(0, at).trim();
		const value = line
			.slice(at + 1)
			.trim()
			.replace(/^["']|["']$/g, "");
		if (key === "role_id") roleId = value;
		else if (key === "secret_id") secretId = value;
	}
	if (!roleId || !secretId) throw new SecretStoreError("unavailable");
	return { roleId, secretId };
}

/**
 * Parse a response body with `schema`. A body this client cannot read is as unusable as an
 * unreachable vault, so it reports the same way instead of leaking a parser error.
 */
async function readBody<T>(response: Response, schema: { assert(value: unknown): T }): Promise<T> {
	try {
		return schema.assert(await response.json());
	} catch {
		throw new SecretStoreError("unavailable");
	}
}

/** Timestamps are RFC 3339 with nanosecond fractions; `Date.parse` keeps the millisecond part. */
function parseTime(value: string | undefined): number {
	const parsed = value === undefined ? Number.NaN : Date.parse(value);
	return Number.isNaN(parsed) ? 0 : parsed;
}

/** A KV v2 secret in `agents/`, read and written over the vault's HTTP API. */
export class OpenBaoSecretStore implements SecretBackend {
	readonly kind = "openbao" as const;
	readonly encrypted = true;
	readonly #address: string;
	readonly #mount: string;
	readonly #credentials: AppRoleCredentials;
	#heldToken: HeldToken | undefined;
	#list: ListCache | undefined;

	private constructor(address: string, mount: string, credentials: AppRoleCredentials) {
		this.#address = address;
		this.#mount = mount;
		this.#credentials = credentials;
	}

	/** Read the settings and the credential file; throws `unavailable` when either is unusable. */
	static async open(settings: Settings): Promise<OpenBaoSecretStore> {
		const address = cfgSecretsOpenBaoAddress.get(settings).trim().replace(/\/+$/, "");
		const mount = cfgSecretsOpenBaoMount
			.get(settings)
			.trim()
			.replace(/^\/+|\/+$/g, "");
		if (!address || !mount) throw new SecretStoreError("unavailable");
		const credentialsFile = expandHome(cfgSecretsOpenBaoCredentials.get(settings));
		return new OpenBaoSecretStore(address, mount, readAppRoleCredentials(credentialsFile));
	}

	async listMeta(): Promise<StoredSecretMeta[]> {
		const cached = this.#list;
		if (!cached || Date.now() - cached.at >= LIST_CACHE_MS) await this.#refreshList();
		return this.#list!.rows.map(row => ({ ...row }));
	}

	async get(id: string): Promise<string | undefined> {
		const response = await this.#call("GET", this.#path("data", id));
		if (response.status === 404) return undefined;
		if (!response.ok) throw new SecretStoreError("unavailable");
		const value = (await readBody(response, ReadResponse)).data?.data?.value;
		return typeof value === "string" ? value : undefined;
	}

	async has(id: string): Promise<boolean> {
		const response = await this.#call("GET", this.#path("metadata", id));
		if (response.status === 404) return false;
		if (!response.ok) throw new SecretStoreError("unavailable");
		return true;
	}

	async findIdByValue(value: string): Promise<string | undefined> {
		const rows = await this.listMeta();
		for (const row of rows) {
			if ((await this.get(row.id)) === value) return row.id;
		}
		return undefined;
	}

	async set(name: string, value: string): Promise<StoredSecretMeta> {
		const id = normalizeSecretId(name);
		if (!id) throw new SecretStoreError("invalid_id");
		if (value.length === 0) throw new Error("A secret value cannot be empty.");
		const response = await this.#call("POST", this.#path("data", id), { data: { value } });
		if (!response.ok) throw new SecretStoreError("unavailable");
		const written = (await readBody(response, WriteResponse)).data;
		this.#list = undefined;
		const now = Date.now();
		return {
			id,
			createdAt: parseTime(written?.created_time) || now,
			updatedAt: parseTime(written?.updated_time) || now,
		};
	}

	async delete(id: string): Promise<boolean> {
		// `metadata/`, not `data/`: deleting the data alone leaves the key in every listing.
		const response = await this.#call("DELETE", this.#path("metadata", id));
		if (response.status === 404) return false;
		if (!response.ok) throw new SecretStoreError("unavailable");
		this.#list = undefined;
		return true;
	}

	async rename(oldId: string, newId: string): Promise<boolean> {
		if (normalizeSecretId(newId) !== newId) throw new SecretStoreError("invalid_id");
		const value = await this.get(oldId);
		if (value === undefined) throw new SecretStoreError("not_found");
		if (oldId === newId) return true;
		if (await this.has(newId)) throw new SecretStoreError("exists");
		await this.set(newId, value);
		await this.delete(oldId);
		return true;
	}

	close(): void {
		this.#heldToken = undefined;
		this.#list = undefined;
	}

	/** KV v2 addresses a secret's value and its metadata under separate prefixes. */
	#path(kind: "data" | "metadata", id: string): string {
		return `${this.#mount}/${kind}/${encodeURIComponent(id)}`;
	}

	/** One metadata read per key, for `updatedAt`; a value is read only when it is needed. */
	async #refreshList(): Promise<void> {
		// `?list=true`, never `X-HTTP-Method-Override: LIST`: this vault answers the query form and
		// rejects the header form with 403.
		const response = await this.#call("GET", `${this.#mount}/metadata?list=true`);
		let keys: string[] = [];
		if (response.status !== 404) {
			if (!response.ok) throw new SecretStoreError("unavailable");
			keys = (await readBody(response, ListResponse)).data?.keys ?? [];
		}
		const rows: StoredSecretMeta[] = [];
		for (const id of keys) {
			const response = await this.#call("GET", this.#path("metadata", id));
			if (response.status === 404) continue;
			if (!response.ok) throw new SecretStoreError("unavailable");
			const metadata = (await readBody(response, WriteResponse)).data;
			rows.push({ id, createdAt: parseTime(metadata?.created_time), updatedAt: parseTime(metadata?.updated_time) });
		}
		// Newest first, the order `UserSecretStore.listMeta` returns.
		rows.sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id));
		this.#list = { at: Date.now(), rows };
	}

	/** The held token, logging in again once it is close enough to expiry to matter. */
	async #token(): Promise<string> {
		const held = this.#heldToken;
		if (held && held.expiresAt - Date.now() > TOKEN_REFRESH_MS) return held.token;
		const response = await this.#fetch(`${this.#address}/v1/auth/approle/login`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ role_id: this.#credentials.roleId, secret_id: this.#credentials.secretId }),
		});
		if (!response.ok) throw new SecretStoreError("unavailable");
		const auth = (await readBody(response, LoginResponse)).auth;
		if (!auth?.client_token) throw new SecretStoreError("unavailable");
		this.#heldToken = {
			token: auth.client_token,
			expiresAt: Date.now() + (auth.lease_duration ?? 0) * 1000,
		};
		return auth.client_token;
	}

	async #call(method: string, apiPath: string, body?: unknown): Promise<Response> {
		const token = await this.#token();
		return this.#fetch(`${this.#address}/v1/${apiPath}`, {
			method,
			headers: {
				"X-Vault-Token": token,
				...(body === undefined ? {} : { "Content-Type": "application/json" }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
		});
	}

	/** A request that never outlives the timeout; a transport failure reads as an unreachable store. */
	async #fetch(url: string, init: RequestInit): Promise<Response> {
		try {
			return await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
		} catch {
			throw new SecretStoreError("unavailable");
		}
	}
}
