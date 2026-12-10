import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CredentialCipher } from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { getAgentDbPath, logger } from "@oh-my-pi/pi-utils";
import { generateEphemeralSecretId, normalizeSecretId } from "../src/secrets/id";
import { UserSecretStore } from "../src/secrets/store";

let root: string;
let agentDir: string;
const cipher = new CredentialCipher(Buffer.alloc(32, 7));

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-secrets-store-"));
	agentDir = path.join(root, "agent");
});

afterEach(() => {
	vi.restoreAllMocks();
	fs.rmSync(root, { recursive: true, force: true });
});

test("encrypts exact values and atomically renames a row without replacing its destination", async () => {
	const store = await UserSecretStore.open(agentDir, { cipher });
	try {
		const value = " synthetic-secret-value-1234\n";
		const meta = await store.set("Stripe Key!", value);
		const id = "stripe-key";
		expect(meta.id).toBe(id);
		expect(await store.get(id)).toBe(value);
		expect(await store.findIdByValue(value)).toBe(id);
		expect(await store.findIdByValue(value.trim())).toBeUndefined();

		using db = new Database(getAgentDbPath(agentDir));
		const row = db.query<{ data: string; salt: string }, [string]>(
			"SELECT data, salt FROM user_secrets WHERE id = ?",
		);
		const sealed = row.get(id)!;
		expect(sealed.data).not.toContain(value.trim());
		expect(sealed.data).not.toBe(Buffer.from(value).toString("base64"));
		expect((await store.set(id, value)).createdAt).toBe(meta.createdAt);
		expect(row.get(id)?.salt).not.toBe(sealed.salt);

		await store.set("existing", "keep me");
		await expect(store.rename(id, "existing")).rejects.toMatchObject({
			code: "exists",
		});
		expect(await store.get("existing")).toBe("keep me");
		expect(await store.get(id)).toBe(value);
		expect(await store.rename(id, "new-stripe-key")).toBe(true);
		expect(await store.has(id)).toBe(false);
		expect(await store.get("new-stripe-key")).toBe(value);
		expect(await store.delete("new-stripe-key")).toBe(true);
		expect(await store.delete("new-stripe-key")).toBe(false);
		await expect(store.rename(id, "other")).rejects.toMatchObject({
			code: "not_found",
		});
		await expect(store.rename("existing", "Invalid Secret!")).rejects.toMatchObject({
			code: "invalid_id",
		});
		await expect(store.set("!!!", value)).rejects.toMatchObject({ code: "invalid_id" });
		await expect(store.set("empty", "")).rejects.toThrow("A secret value cannot be empty");
	} finally {
		store.close();
	}
});

test("lists sorted metadata without opening ciphertext and skips corrupt rows on reverse lookup", async () => {
	const store = await UserSecretStore.open(agentDir, { cipher });
	const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
	try {
		await store.set("broken", "unrecoverable");
		await store.set("z", "findable");
		await store.set("a", "another secret");
		using db = new Database(getAgentDbPath(agentDir));
		db.run("UPDATE user_secrets SET updated_at = 1");
		db.run("UPDATE user_secrets SET data = '', updated_at = 2 WHERE id = 'broken'");

		expect((await store.listMeta()).map(({ id, updatedAt }) => [id, updatedAt])).toEqual([
			["broken", 2],
			["a", 1],
			["z", 1],
		]);
		expect(warn).not.toHaveBeenCalled();
		expect(await store.get("broken")).toBeUndefined();
		expect(warn).toHaveBeenCalledTimes(1);
		expect(await store.findIdByValue("findable")).toBe("z");
	} finally {
		store.close();
	}
});

test("falls back to owner-only agent.db when OS keychain is unavailable and keeps sealed rows unreadable without key", async () => {
	const store = await UserSecretStore.open(agentDir);
	try {
		expect(store.encrypted).toBe(false);
		if (process.platform !== "win32") {
			expect(fs.statSync(getAgentDbPath(agentDir)).mode & 0o777).toBe(0o600);
		}
		await store.set("stored", "value across opens");
	} finally {
		store.close();
	}

	const reopened = await UserSecretStore.open(agentDir);
	try {
		expect(await reopened.get("stored")).toBe("value across opens");
	} finally {
		reopened.close();
	}

	const sealed = await UserSecretStore.open(agentDir, { cipher });
	try {
		expect(sealed.encrypted).toBe(true);
		await sealed.set("sealed-secret", "encrypted value");
	} finally {
		sealed.close();
	}

	const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
	const withoutCipher = await UserSecretStore.open(agentDir);
	try {
		expect(await withoutCipher.get("stored")).toBe("value across opens");
		expect(await withoutCipher.get("sealed-secret")).toBeUndefined();
		expect(warn).toHaveBeenCalledTimes(1);
	} finally {
		withoutCipher.close();
	}
	const withCipher = await UserSecretStore.open(agentDir, { cipher });
	try {
		expect(await withCipher.get("sealed-secret")).toBe("encrypted value");
	} finally {
		withCipher.close();
	}
});

test("keeps a length-limited normalized ID stable when reused for saving and lookup", () => {
	const prefix = "A".repeat(63);
	const id = normalizeSecretId(`${prefix}_suffix`);
	expect(id).toBe(prefix.toLowerCase());
	expect(normalizeSecretId(id!)).toBe(id);
});

test("retries when an ephemeral ID would collide with an existing ID", () => {
	class RejectFirstId extends Set<string> {
		override has(id: string): boolean {
			if (this.size === 0) this.add(id);
			return super.has(id);
		}
	}

	const existing = new RejectFirstId();
	const id = generateEphemeralSecretId(existing);
	expect(id).toMatch(/^e-[a-z0-9]{6}$/);
	expect(existing.has(id)).toBe(false);
});
