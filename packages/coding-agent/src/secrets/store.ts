import type { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	type CredentialCipher,
	credentialVaultAvailable,
	loadCredentialCipher,
} from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { getAgentDbPath, getAgentDir, logger } from "@oh-my-pi/pi-utils";
import { openSqliteDatabase } from "@oh-my-pi/pi-utils/sqlite";
import { normalizeSecretId } from "./id";

const SCHEMA = `
	CREATE TABLE IF NOT EXISTS user_secrets (
		id TEXT PRIMARY KEY,
		data TEXT NOT NULL,
		salt TEXT,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	);
`;
const META_COLUMNS = "id, created_at AS createdAt, updated_at AS updatedAt";

export interface StoredSecretMeta {
	id: string;
	createdAt: number;
	updatedAt: number;
}

const STORE_ERROR_MESSAGES = {
	exists: "A secret with the new ID already exists.",
	not_found: "Secret to rename was not found.",
	invalid_id: "Invalid secret ID.",
	unavailable: "The secret store is unreachable.",
} as const;

export class SecretStoreError extends Error {
	constructor(readonly code: keyof typeof STORE_ERROR_MESSAGES) {
		super(STORE_ERROR_MESSAGES[code]);
		this.name = "SecretStoreError";
	}
}

interface SecretRow {
	data: string;
	salt: string | null;
}

async function resolveCipher(db: Database, explicit?: CredentialCipher): Promise<CredentialCipher | undefined> {
	if (explicit) return explicit;
	const hasSealed = db.query("SELECT 1 FROM user_secrets WHERE salt IS NOT NULL LIMIT 1").get() !== null;
	const encrypt = hasSealed || (await credentialVaultAvailable());
	if (!encrypt) return undefined;
	return loadCredentialCipher({ create: true });
}

/**
 * Storage for named secrets. Every accessor is async so a backend that lives outside this process
 * (a vault over HTTP) fits beside the local one; the local store simply answers immediately.
 */
export interface SecretBackend {
	/** Which backend answered; the CLI and `/secrets` name it in their storage line. */
	readonly kind: "local" | "openbao";
	/** Whether values are unreadable without a key this machine must fetch (the CLI warns when not). */
	readonly encrypted: boolean;
	listMeta(): Promise<StoredSecretMeta[]>;
	get(id: string): Promise<string | undefined>;
	has(id: string): Promise<boolean>;
	findIdByValue(value: string): Promise<string | undefined>;
	set(name: string, value: string): Promise<StoredSecretMeta>;
	delete(id: string): Promise<boolean>;
	rename(oldId: string, newId: string): Promise<boolean>;
	close(): void;
}

/**
 * Storage for user-named secrets in `agent.db`, sharing the OS keychain cipher
 * (`Bun.secrets`) with auth credentials. Rows seal with AES-256-GCM when the OS
 * vault is available, and fall back to owner-only `agent.db` (`0o600`) when not.
 */
export class UserSecretStore implements SecretBackend {
	readonly kind = "local" as const;
	readonly #db: Database;
	readonly #cipher: CredentialCipher | undefined;

	private constructor(db: Database, cipher: CredentialCipher | undefined) {
		this.#db = db;
		this.#cipher = cipher;
	}

	/** Whether new writes are sealed with the OS keychain (or injected) AES-256-GCM cipher. */
	get encrypted(): boolean {
		return this.#cipher !== undefined;
	}

	static async open(agentDir = getAgentDir(), options: { cipher?: CredentialCipher } = {}): Promise<UserSecretStore> {
		const dbPath = getAgentDbPath(agentDir);
		fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
		return openSqliteDatabase(
			dbPath,
			async db => {
				try {
					fs.chmodSync(dbPath, 0o600);
				} catch {
					// Ignore chmod failures (e.g., Windows)
				}
				db.run(SCHEMA);
				const cipher = await resolveCipher(db, options.cipher);
				return new UserSecretStore(db, cipher);
			},
			{ recoverCorruption: true },
		);
	}

	async listMeta(): Promise<StoredSecretMeta[]> {
		return this.#db
			.query<StoredSecretMeta, []>(`SELECT ${META_COLUMNS} FROM user_secrets ORDER BY updated_at DESC, id ASC`)
			.all();
	}

	async get(id: string): Promise<string | undefined> {
		const row = this.#db.query<SecretRow, [string]>("SELECT data, salt FROM user_secrets WHERE id = ?").get(id);
		return row ? this.#openRow(row, id) : undefined;
	}

	async has(id: string): Promise<boolean> {
		return this.#db.query("SELECT 1 FROM user_secrets WHERE id = ?").get(id) !== null;
	}

	async findIdByValue(value: string): Promise<string | undefined> {
		const rows = this.#db.query<SecretRow & { id: string }, []>(
			"SELECT id, data, salt FROM user_secrets ORDER BY updated_at DESC, id ASC",
		);
		for (const row of rows.iterate()) {
			if (this.#openRow(row, row.id) === value) return row.id;
		}
		return undefined;
	}

	async set(name: string, value: string): Promise<StoredSecretMeta> {
		const id = normalizeSecretId(name);
		if (!id) throw new SecretStoreError("invalid_id");
		if (value.length === 0) throw new Error("A secret value cannot be empty.");
		const sealed = this.#cipher?.seal(value);
		const data = sealed ? sealed.data : value;
		const salt = sealed ? sealed.salt : null;
		const now = Date.now();
		return this.#db
			.query<StoredSecretMeta, [string, string, string | null, number, number]>(`
				INSERT INTO user_secrets (id, data, salt, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
				ON CONFLICT(id) DO UPDATE SET data = excluded.data, salt = excluded.salt, updated_at = excluded.updated_at
				RETURNING ${META_COLUMNS}
			`)
			.get(id, data, salt, now, now)!;
	}

	async delete(id: string): Promise<boolean> {
		return this.#db.run("DELETE FROM user_secrets WHERE id = ?", [id]).changes > 0;
	}

	async rename(oldId: string, newId: string): Promise<boolean> {
		if (normalizeSecretId(newId) !== newId) throw new SecretStoreError("invalid_id");
		if (!(await this.has(oldId))) throw new SecretStoreError("not_found");
		if (oldId === newId) return true;
		if (await this.has(newId)) throw new SecretStoreError("exists");
		// One statement, so the checks above cannot interleave a half-rename: the row either moves
		// or the whole call throws.
		this.#db.run("UPDATE user_secrets SET id = ?, updated_at = ? WHERE id = ?", [newId, Date.now(), oldId]);
		return true;
	}

	close(): void {
		this.#db.close();
	}

	#openRow(row: SecretRow, id: string): string | undefined {
		if (row.salt === null) return row.data;
		if (!this.#cipher) {
			logger.warn("Could not decrypt stored named secret (OS keychain unavailable)", { id });
			return undefined;
		}
		try {
			return this.#cipher.open({ data: row.data, salt: row.salt });
		} catch {
			logger.warn("Could not decrypt stored named secret", { id });
			return undefined;
		}
	}
}
