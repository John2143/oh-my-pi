/**
 * Protocol handler for `tmux://<session>/<window>.<pane>` URLs.
 *
 * A pane is a device-backed line source: its kept scrollback followed by the
 * visible screen, paged through the read line selectors (`tmux://0/1.0:-200`).
 * Reads are exec-tier, as for `ssh://`, because a pane can be showing a
 * credential; the scheme has no write.
 */
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { hasMultiplexerSession } from "@oh-my-pi/pi-tui/driver/mux/detect";
import { type DetectedSecretSpan, detectTextSecrets } from "../secrets/detect";
import { cfgSecretsEnabled, isSecretsPasteEnabled } from "../secrets/settings";
import { formatSingleLine } from "../tools/details/read";
import type { LineRange } from "../tools/line-ranges";
import { type ParsedSelector, resolveTailSelector } from "../tools/read-selector";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHeadBytes } from "../tools/streaming-output";
import tmuxPromptDoc from "../prompts/internal-urls/tmux.md" with { type: "text" };
import type { InternalResource, InternalUrl, ProtocolHandler, ResolveContext, SchemeSpec } from "./types";

/** `tmux://<session>/<window>.<pane>`, optionally `-N` for the last N lines (`tmux://0/1.0-15` = `tmux://0/1.0:-15`). */
const TARGET_PATH = /^\/(\d+)\.(\d+)(?:-([1-9]\d*))?$/;

/** A tmux invocation's exit code and stdout. */
export interface TmuxRunResult {
	code: number;
	stdout: string;
}

/** Runs one argv-only tmux command; never a shell. */
export type TmuxRun = (argv: string[]) => Promise<TmuxRunResult>;

export interface TmuxProtocolOptions {
	readonly run?: TmuxRun;
	readonly inTmux?: () => boolean;
}

/** The absolute line ranges a read selector asks for; a plain read is its tail. */
function pageRanges(selector: ParsedSelector, total: number, maxLines: number): readonly LineRange[] {
	if (selector.kind === "none" || selector.kind === "raw")
		return [{ startLine: Math.max(1, total - maxLines + 1), endLine: total }];
	const resolved = resolveTailSelector(selector, total);
	return resolved.kind === "lines" ? resolved.ranges : [];
}

/** Irreversible fallback when no session secret registrar is available or registration fails. */
function fallbackMask(span: DetectedSecretSpan): string {
	return `[redacted: ${span.label.toLowerCase()}]`;
}

/** Replace credential-shaped spans in one sanitized pane row with reversible session placeholders (or fail-closed masks). */
async function redactPaneRow(
	text: string,
	registerEphemeral: ((value: string) => Promise<string | undefined>) | undefined,
	cache: Map<string, string>,
	obfuscate: ((value: string) => string) | undefined,
): Promise<string> {
	const spans = detectTextSecrets(text);
	let redacted = text;
	if (spans.length > 0) {
		let out = "";
		let cursor = 0;
		for (const span of spans) {
			if (span.start > cursor) out += text.slice(cursor, span.start);
			let replacement = cache.get(span.value);
			if (replacement === undefined) {
				if (registerEphemeral) {
					try {
						replacement = await registerEphemeral(span.value);
					} catch {
						// Fail closed (e.g. closed session or value equals placeholder encryption key).
						replacement = undefined;
					}
				}
				replacement ??= fallbackMask(span);
				cache.set(span.value, replacement);
			}
			out += replacement;
			cursor = span.end;
		}
		if (cursor < text.length) out += text.slice(cursor);
		redacted = out;
	}
	return obfuscate ? obfuscate(redacted) : redacted;
}

async function runTmux(argv: string[]): Promise<TmuxRunResult> {
	const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
	const [stdout] = await Promise.all([
		new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
		new Response(proc.stderr as ReadableStream<Uint8Array>).text(),
	]);
	return { code: await proc.exited, stdout };
}

export class TmuxProtocolHandler implements ProtocolHandler {
	readonly scheme = "tmux";
	readonly spec: SchemeSpec = {
		backing: "device",
		selectors: "lines",
		immutable: false,
		readTier: "exec",
	};

	readonly #run: TmuxRun;
	readonly #inTmux: () => boolean;

	constructor(options: TmuxProtocolOptions = {}) {
		this.#run = options.run ?? runTmux;
		this.#inTmux = options.inTmux ?? (() => hasMultiplexerSession("tmux", Bun.env));
	}

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		if (!this.#inTmux()) throw new Error("tmux:// needs a running tmux session");
		let session: string;
		try {
			session = decodeURIComponent(url.hostname);
		} catch {
			session = "";
		}
		const match = TARGET_PATH.exec(url.pathname);
		if (!session || !match)
			throw new Error("tmux:// URLs look like tmux://<session>/<window>.<pane>, e.g. tmux://0/1.0");
		const window = Number(match[1]);
		const pane = Number(match[2]);
		const tail = match[3] === undefined ? undefined : Number(match[3]);
		const requested = context?.linePage?.selector ?? { kind: "none" as const };
		if (tail !== undefined && requested.kind !== "none")
			throw new Error(`tmux://…-${tail} already selects the last ${tail} lines; drop either it or the :selector`);
		// `=` makes tmux match the session name exactly instead of by prefix.
		const target = `=${session}:${window}.${pane}`;
		const info = await this.#run(["tmux", "display-message", "-p", "-t", target, "#{history_size}\t#{pane_height}"]);
		const [historyField, heightField] = info.stdout.trim().split("\t");
		const history = Number(historyField);
		const height = Number(heightField);
		if (info.code !== 0 || !Number.isFinite(history) || !Number.isFinite(height))
			throw new Error(`No such tmux pane: ${session}:${window}.${pane}`);
		// Absolute line 1 is the oldest kept scrollback line; tmux row 0 is the first visible one.
		const total = history + height;

		const options = context?.linePage;
		const selector: ParsedSelector = tail === undefined ? requested : { kind: "tail", count: tail };
		if (selector.kind === "conflicts" || selector.kind === "image")
			throw new Error("tmux:// supports line selectors only");
		const maxLines = options?.maxLines ?? DEFAULT_MAX_LINES;
		const ranges = pageRanges(selector, total, maxLines);

		const redactEnabled =
			context?.settings === undefined || isSecretsPasteEnabled(cfgSecretsEnabled.get(context.settings));
		const registerEphemeral = context?.registerEphemeralSecret ?? context?.session?.registerEphemeralSecret;
		const obfuscate = context?.session?.obfuscate;
		const placeholderCache = new Map<string, string>();

		let linesLeft = maxLines;
		let bytesLeft = DEFAULT_MAX_BYTES;
		const rows: string[] = [];
		const notes: string[] = [];
		let nextLine: number | undefined;
		for (const { startLine, endLine } of ranges) {
			let line = Math.max(startLine, 1);
			const end = Math.min(endLine ?? total, total);
			if (line > end) continue;
			// No `-J`: returned rows map 1:1 to absolute lines, negative rows are scrollback.
			const captured = await this.#run([
				"tmux",
				"capture-pane",
				"-p",
				"-t",
				target,
				"-S",
				String(line - 1 - history),
				"-E",
				String(end - 1 - history),
			]);
			if (captured.code !== 0) throw new Error(`No such tmux pane: ${session}:${window}.${pane}`);
			const capturedRows = captured.stdout.split("\n");
			if (capturedRows.at(-1) === "") capturedRows.pop();
			for (const raw of capturedRows) {
				if (line > end) break;
				if (linesLeft <= 0 || bytesLeft <= 0) break;
				const clean = sanitizeText(raw);
				const safe = redactEnabled
					? await redactPaneRow(clean, registerEphemeral, placeholderCache, obfuscate)
					: clean;
				const row = formatSingleLine(line, safe, false, options?.numbered === true);
				const bytes = Buffer.byteLength(row) + Number(rows.length > 0);
				if (bytes > bytesLeft) {
					if (!rows.length) {
						rows.push(truncateHeadBytes(row, bytesLeft).text);
						notes.push(`Line ${line} clipped to the read byte limit.`);
						line++;
					}
					bytesLeft = 0;
					break;
				}
				rows.push(row);
				linesLeft--;
				bytesLeft -= bytes;
				line++;
			}
			if (line <= end && (!linesLeft || !bytesLeft)) {
				nextLine = line;
				break;
			}
		}
		// A continuation selector cannot ride on the `-N` shorthand, so point it at the bare pane URL.
		const fullHref = url.rawHref ?? url.href;
		const href = tail === undefined ? fullHref : fullHref.replace(/-\d+$/, "");
		if (nextLine !== undefined) notes.push(`Continue at ${href}:${nextLine}- (${total} lines).`);
		if (!rows.length && !notes.length)
			notes.push(`No complete lines in the requested range (${total} complete lines).`);
		// Re-run session obfuscation across the assembled page so an earlier row's embedded occurrence of a
		// secret first discovered on a later row is masked too.
		const joined = rows.at(-1) === "" ? `${rows.join("\n")}\n` : rows.join("\n");
		const content = redactEnabled && obfuscate && placeholderCache.size > 0 ? obfuscate(joined) : joined;
		if (options)
			return {
				url: href,
				content,
				contentType: "text/plain",
				size: Buffer.byteLength(content),
				notes,
				linePage: { totalLines: total },
			};
		// Non-read consumers don't render sideband notes; keep them after, never before, the content.
		const body = notes.length ? [content, ...notes].filter(Boolean).join("\n") : content;
		return { url: href, content: body, contentType: "text/plain", size: Buffer.byteLength(body) };
	}

	/** One bullet in the system prompt's scheme list, so the doc's lines render as one line. */
	promptDoc(): string {
		return tmuxPromptDoc.trim().replace(/\s*\n\s*/g, " ");
	}
}
