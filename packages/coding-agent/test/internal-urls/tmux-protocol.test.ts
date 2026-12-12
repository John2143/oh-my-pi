import { describe, expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { parseInternalUrl } from "../../src/internal-urls/parse";
import { TmuxProtocolHandler, type TmuxRun } from "../../src/internal-urls/tmux-protocol";
import type { ResolveContext } from "../../src/internal-urls/types";
import { deobfuscateToolArguments } from "../../src/secrets/message-transform";
import { SessionSecrets } from "../../src/secrets/session-secrets";
import { SecretWireNumbers, SecretWireRequest } from "../../src/secrets/wire-aliases";
import type { ParsedSelector } from "../../src/tools/read-selector";

/** A pane with 500 scrollback lines above a 50-line screen: absolute lines 1..550. */
const HISTORY = 500;
const HEIGHT = 50;

/** A recorded tmux argv sequence: `display-message` reports the pane geometry, `capture-pane` one row per line. */
function fakeTmux(options: { displayCode?: number } = {}) {
	const calls: string[][] = [];
	const displayCode = options.displayCode ?? 0;
	const run: TmuxRun = async argv => {
		calls.push(argv);
		if (argv[1] === "display-message")
			return { code: displayCode, stdout: displayCode === 0 ? `${HISTORY}\t${HEIGHT}\n` : "" };
		const start = Number(argv[argv.indexOf("-S") + 1]);
		const end = Number(argv[argv.indexOf("-E") + 1]);
		const rows: string[] = [];
		for (let row = start; row <= end; row++) rows.push(`row ${row}`);
		return { code: 0, stdout: `${rows.join("\n")}\n` };
	};
	return { calls, run };
}

function pageContext(selector: ParsedSelector, maxLines: number, numbered = false): ResolveContext {
	return { linePage: { selector, maxLines, numbered } };
}

/** The last recorded argv, which must be a capture-pane for the pane named there. */
function lastCapture(calls: string[][]): string[] {
	const argv = calls.at(-1);
	if (!argv || argv[1] !== "capture-pane") throw new Error("no capture-pane call recorded");
	return argv;
}

/** Assert the captured window: tmux rows are absolute lines `n` shifted by `-1 - history`. */
function expectCapture(calls: string[][], start: string, end: string): void {
	const argv = lastCapture(calls);
	expect(argv.slice(0, 5)).toEqual(["tmux", "capture-pane", "-p", "-t", "=0:1.0"]);
	expect(argv.slice(5)).toEqual(["-S", start, "-E", end]);
}

describe("TmuxProtocolHandler", () => {
	it("declares an exec-tier line-paged device read with no write", () => {
		const handler = new TmuxProtocolHandler({ inTmux: () => true });
		expect(handler.scheme).toBe("tmux");
		expect(handler.spec.readTier).toBe("exec");
		expect(handler.spec.selectors).toBe("lines");
		expect(handler.spec.backing).toBe("device");
		expect(handler.spec.write).toBeUndefined();
	});

	it("pages a tail selector against the pane's absolute lines", async () => {
		const fake = fakeTmux();
		const handler = new TmuxProtocolHandler({ run: fake.run, inTmux: () => true });
		const resource = await handler.resolve(
			parseInternalUrl("tmux://0/1.0"),
			pageContext({ kind: "tail", count: 200 }, 1000),
		);
		// Absolute line 351 is tmux row 351 - 1 - 500 = -150; line 550 is row 49.
		expectCapture(fake.calls, "-150", "49");
		expect(resource.linePage).toEqual({ totalLines: 550 });
		expect(resource.content.split("\n")).toHaveLength(200);
		expect(resource.content.split("\n")[0]).toBe("row -150");
	});

	it("captures an explicit range, numbering rows when the caller asks", async () => {
		const fake = fakeTmux();
		const handler = new TmuxProtocolHandler({ run: fake.run, inTmux: () => true });
		const resource = await handler.resolve(
			parseInternalUrl("tmux://0/1.0"),
			pageContext({ kind: "lines", ranges: [{ startLine: 1, endLine: 10 }] }, 1000, true),
		);
		expectCapture(fake.calls, "-500", "-491");
		expect(resource.content.split("\n")).toEqual(Array.from({ length: 10 }, (_, i) => `${i + 1}|row ${i - 500}`));
	});

	it("reads the last maxLines lines when the selector is none", async () => {
		const fake = fakeTmux();
		const handler = new TmuxProtocolHandler({ run: fake.run, inTmux: () => true });
		await handler.resolve(parseInternalUrl("tmux://0/1.0"), pageContext({ kind: "none" }, 100));
		expectCapture(fake.calls, "-50", "49");
	});

	it("returns the whole pane as text when no line page is requested", async () => {
		const fake = fakeTmux();
		const handler = new TmuxProtocolHandler({ run: fake.run, inTmux: () => true });
		const resource = await handler.resolve(parseInternalUrl("tmux://0/1.0"));
		expectCapture(fake.calls, "-500", "49");
		expect(resource.linePage).toBeUndefined();
		expect(resource.contentType).toBe("text/plain");
		expect(resource.content.split("\n")).toHaveLength(550);
	});

	it("decodes a percent-encoded session name", async () => {
		const fake = fakeTmux();
		const handler = new TmuxProtocolHandler({ run: fake.run, inTmux: () => true });
		await handler.resolve(parseInternalUrl("tmux://my%20sess/2.1"), pageContext({ kind: "none" }, 10));
		expect(lastCapture(fake.calls)[4]).toBe("=my sess:2.1");
	});

	it("rejects an unknown pane", async () => {
		const fake = fakeTmux({ displayCode: 1 });
		const handler = new TmuxProtocolHandler({ run: fake.run, inTmux: () => true });
		await expect(handler.resolve(parseInternalUrl("tmux://0/1.0"))).rejects.toThrow("No such tmux pane: 0:1.0");
	});

	it("refuses to read outside tmux without spawning tmux", async () => {
		const fake = fakeTmux();
		const handler = new TmuxProtocolHandler({ run: fake.run, inTmux: () => false });
		const reading = handler.resolve(parseInternalUrl("tmux://0/1.0"));
		await expect(reading).rejects.toThrow("tmux:// needs a running tmux session");
		expect(fake.calls).toHaveLength(0);
	});

	it("rejects a URL without a window.pane path", async () => {
		const fake = fakeTmux();
		const handler = new TmuxProtocolHandler({ run: fake.run, inTmux: () => true });
		const usage = "tmux:// URLs look like tmux://<session>/<window>.<pane>, e.g. tmux://0/1.0";
		const reading = handler.resolve(parseInternalUrl("tmux://0/abc"));
		await expect(reading).rejects.toThrow(usage);
	});

	it("reads a -N suffix as the last N lines, with or without a line page", async () => {
		const fake = fakeTmux();
		const handler = new TmuxProtocolHandler({ run: fake.run, inTmux: () => true });
		const paged = await handler.resolve(parseInternalUrl("tmux://0/1.0-15"), pageContext({ kind: "none" }, 1000));
		expectCapture(fake.calls, "35", "49");
		expect(paged.content.split("\n")).toHaveLength(15);
		const plain = await handler.resolve(parseInternalUrl("tmux://0/1.0-15"));
		expectCapture(fake.calls, "35", "49");
		expect(plain.content.split("\n")).toHaveLength(15);
	});

	it("continues a -N read cut by maxLines at the bare pane URL", async () => {
		const fake = fakeTmux();
		const handler = new TmuxProtocolHandler({ run: fake.run, inTmux: () => true });
		const resource = await handler.resolve(parseInternalUrl("tmux://0/1.0-100"), pageContext({ kind: "none" }, 10));
		expect(resource.notes).toContain("Continue at tmux://0/1.0:461- (550 lines).");
	});

	it("refuses a -N suffix combined with a selector, and -0", async () => {
		const fake = fakeTmux();
		const handler = new TmuxProtocolHandler({ run: fake.run, inTmux: () => true });
		const both = handler.resolve(parseInternalUrl("tmux://0/1.0-15"), pageContext({ kind: "tail", count: 5 }, 100));
		await expect(both).rejects.toThrow("drop either it or the :selector");
		await expect(handler.resolve(parseInternalUrl("tmux://0/1.0-0"))).rejects.toThrow("tmux:// URLs look like");
		expect(fake.calls).toHaveLength(0);
	});

	describe("secret redaction", () => {
		// Synthetic fixtures built in parts so static repo scanners never mistake them for live keys.
		const fakeVaultToken = ["s", "k9Lm2Np4Qr6St8Uv0Wx2Yz4A"].join(".");
		const fakeVaultLettersOnly = ["s", "cxgbZzeALQXylvnkVHTuPUGk"].join(".");
		const fakeGhToken = ["ghp", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"].join("_");
		const ordinaryRows = [
			"john@office ~/repos/worktrees/oh-my-pi-mentions (feat/mention-agent-tmux*) $ git status",
			"On branch feat/mention-agent-tmux",
			"/nix/store/g7k2m9p4x1v8n3q6r5w0y2z4b7c9d1f3-oh-my-pi-19.4.9/bin/omp",
			"g7k2m9p4x1v8n3q6r5w0y2z4b7c9d1f3-oh-my-pi-19.4.9",
			"https://github.com/John2143/oh-my-pi/commit/b171dfad5291605864ea5ab6d0fd85e226b0bc3b",
			"uuid=de305d54-75b4-431b-adb2-eb6b9e546014 sha=b171dfad5291605864ea5ab6d0fd85e226b0bc3b",
			"sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
			"range 43887f821e..f77c72061a at 2026-12-09T18:47:35.914+05:30",
			"camelCaseLongIdentifierName getUserId_fromSessionToken XMLHttpRequest_polyfill_test",
		];

		function paneWithRows(paneRows: readonly string[]): TmuxRun {
			return async argv => {
				if (argv[1] === "display-message") return { code: 0, stdout: `0\t${paneRows.length}\n` };
				const start = Number(argv[argv.indexOf("-S") + 1]);
				const end = Number(argv[argv.indexOf("-E") + 1]);
				return { code: 0, stdout: `${paneRows.slice(start, end + 1).join("\n")}\n` };
			};
		}

		it("registers detected vault and ghp tokens as reversible ephemeral secrets under secrets.enabled: auto", async () => {
			const dir = await TempDir.create("omp-tmux-secrets-");
			const settings = Settings.isolated({ "secrets.enabled": "auto" });
			const secrets = new SessionSecrets(settings, dir.path(), () => dir.path(), dir.path());
			try {
				await secrets.load([]);
				const paneRows = [
					...ordinaryRows,
					`token                ${fakeVaultToken}`,
					`"client_token": "${fakeVaultToken}",`,
					`backup               \x1b[32m${fakeVaultLettersOnly}\x1b[0m`,
					`export GITHUB_TOKEN="${fakeGhToken}"`,
				];
				const handler = new TmuxProtocolHandler({ run: paneWithRows(paneRows), inTmux: () => true });
				const resource = await handler.resolve(parseInternalUrl("tmux://0/1.0"), {
					settings,
					linePage: { selector: { kind: "none" }, maxLines: 100, numbered: false },
					registerEphemeralSecret: value => secrets.registerEphemeral(value),
				});

				// Raw token bytes never appear in resolved content.
				expect(resource.content).not.toContain(fakeVaultToken);
				expect(resource.content).not.toContain(fakeVaultLettersOnly);
				expect(resource.content).not.toContain(fakeGhToken);

				// Ordinary pane rows stay verbatim.
				const lines = resource.content.split("\n");
				expect(lines.slice(0, ordinaryRows.length)).toEqual(ordinaryRows);

				// Repeated vault token reuses the same keyed placeholder and preserves JSON syntax.
				const vaultPlaceholder = lines[ordinaryRows.length]!.replace(/^token\s+/, "");
				expect(vaultPlaceholder).toMatch(/^\$\$SECRET\d+_[A-Z0-9]+:[A-Z]\$\$$/);
				expect(lines[ordinaryRows.length + 1]).toBe(`"client_token": "${vaultPlaceholder}",`);

				const lettersPlaceholder = lines[ordinaryRows.length + 2]!.replace(/^backup\s+/, "");
				expect(lettersPlaceholder).toMatch(/^\$\$SECRET\d+_[A-Z0-9]+:[A-Z]\$\$$/);

				const ghPlaceholder = lines[ordinaryRows.length + 3]!.slice('export GITHUB_TOKEN="'.length, -1);
				expect(ghPlaceholder).toMatch(/^\$\$SECRET\d+_[A-Z0-9]+:[A-Z]\$\$$/);

				// Provider wire projection replaces keyed placeholders with $$SECn$$ and tools restore the exact tokens.
				const obfuscator = secrets.obfuscator;
				expect(obfuscator?.obfuscates()).toBe(true);
				const wire = new SecretWireRequest(obfuscator!, new SecretWireNumbers(), {
					messages: [{ role: "user", content: resource.content, timestamp: 0 }],
				});
				const projected = wire.projectContext({
					messages: [{ role: "user", content: resource.content, timestamp: 0 }],
				});
				const wireText = String(projected.messages[0]?.content);
				expect(wireText).toContain("$$SEC1$$");
				expect(wireText).toContain("$$SEC2$$");
				expect(wireText).toContain("$$SEC3$$");
				expect(wireText).not.toContain(fakeVaultToken);
				expect(wireText).not.toContain(fakeGhToken);

				const restored = deobfuscateToolArguments(obfuscator!, {
					command: `BAO_TOKEN=${vaultPlaceholder} GH_TOKEN=${ghPlaceholder}`,
				});
				expect(restored.command).toBe(`BAO_TOKEN=${fakeVaultToken} GH_TOKEN=${fakeGhToken}`);
			} finally {
				secrets.dispose();
				await dir.remove();
			}
		});

		it("cannot be bypassed by :raw, explicit line ranges, tail selectors, or non-paged reads", async () => {
			const paneRows = [`row0 ${fakeVaultToken}`, `row1 --token=${fakeGhToken}`, `row2 ${fakeVaultToken}`];
			const handler = new TmuxProtocolHandler({ run: paneWithRows(paneRows), inTmux: () => true });
			const registered = new Map<string, string>();
			const registerEphemeralSecret = async (value: string) => {
				let placeholder = registered.get(value);
				if (!placeholder) {
					placeholder = `$$SECRET${registered.size + 1}_TESTHASH0001:M$$`;
					registered.set(value, placeholder);
				}
				return placeholder;
			};

			const contexts: ResolveContext[] = [
				{ linePage: { selector: { kind: "raw" }, maxLines: 100, numbered: false }, registerEphemeralSecret },
				{
					linePage: {
						selector: { kind: "lines", ranges: [{ startLine: 1, endLine: 2 }] },
						maxLines: 100,
						numbered: true,
					},
					registerEphemeralSecret,
				},
				{
					linePage: { selector: { kind: "tail", count: 2 }, maxLines: 100, numbered: false },
					registerEphemeralSecret,
				},
				{ registerEphemeralSecret },
			];

			for (const context of contexts) {
				const resource = await handler.resolve(parseInternalUrl("tmux://0/1.0"), context);
				expect(resource.content).not.toContain(fakeVaultToken);
				expect(resource.content).not.toContain(fakeGhToken);
				expect(resource.content).toContain("$$SECRET");
			}
		});

		it("fails closed with irreversible masks when no registrar is present or registration throws", async () => {
			const paneRows = [`token ${fakeVaultToken}`, `gh ${fakeGhToken}`];
			const handler = new TmuxProtocolHandler({ run: paneWithRows(paneRows), inTmux: () => true });

			const standalone = await handler.resolve(parseInternalUrl("tmux://0/1.0"));
			expect(standalone.content).toBe("token [redacted: high-entropy token]\ngh [redacted: credential]");

			const failing = await handler.resolve(parseInternalUrl("tmux://0/1.0"), {
				registerEphemeralSecret: async () => {
					throw new Error("Encryption keys cannot be registered as named secrets");
				},
			});
			expect(failing.content).toBe("token [redacted: high-entropy token]\ngh [redacted: credential]");
		});

		it("respects explicit secrets.enabled: off", async () => {
			const paneRows = [`token ${fakeVaultToken}`];
			const handler = new TmuxProtocolHandler({ run: paneWithRows(paneRows), inTmux: () => true });
			const settings = Settings.isolated({ "secrets.enabled": "off" });
			const resource = await handler.resolve(parseInternalUrl("tmux://0/1.0"), { settings });
			expect(resource.content).toBe(`token ${fakeVaultToken}`);
		});
	});
});
