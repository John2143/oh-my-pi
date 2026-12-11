/**
 * Unified mention source for tmux panes (`tmux://<session>/<window>.<pane>`).
 *
 * Panes come from `tmux list-panes` on the server `$TMUX` points at, listed
 * once per short TTL and cached; keystrokes rank the cached list. The scope
 * disappears outside tmux, where the URLs could not be read anyway.
 */
import * as os from "node:os";
import * as path from "node:path";
import { hasMultiplexerSession } from "@oh-my-pi/pi-tui/driver/mux/detect";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import {
	MATCH_TIER,
	type MatchTier,
	type MentionItem,
	type MentionQuery,
	type MentionSource,
	type MentionSourceResult,
	rankedSourceResult,
} from "../types";

const MAX_TMUX_ITEMS = 40;
const CACHE_TTL_MS = 5_000;

/** One line of `list-panes` output: the title is last so tabs inside it stay part of it. */
const LIST_PANES_FORMAT = [
	"#{session_name}",
	"#{window_index}",
	"#{pane_index}",
	"#{pane_id}",
	"#{pane_current_command}",
	"#{pane_current_path}",
	"#{pane_title}",
].join("\t");

export interface TmuxPane {
	readonly session: string;
	readonly window: number;
	readonly pane: number;
	readonly paneId: string;
	readonly command: string;
	readonly cwd: string;
	readonly title: string;
}

export interface TmuxMentionHost {
	/** Whether the process runs inside tmux; defaults to the `TMUX` session marker. */
	readonly inTmux?: () => boolean;
	/** Pane loader; defaults to {@link listTmuxPanes}. */
	readonly listPanes?: () => Promise<TmuxPane[]>;
	/** The pane hosting this process, dropped from the list; defaults to `$TMUX_PANE`. */
	readonly ownPaneId?: () => string | undefined;
}

interface PaneSnapshot {
	readonly panes: readonly TmuxPane[];
	readonly loadedAt: number;
}

function parsePaneList(stdout: string): TmuxPane[] {
	const panes: TmuxPane[] = [];
	for (const line of stdout.split("\n")) {
		if (!line) continue;
		const fields = line.split("\t");
		if (fields.length < 7) continue;
		panes.push({
			session: fields[0]!,
			window: Number(fields[1]),
			pane: Number(fields[2]),
			paneId: fields[3]!,
			command: sanitizeText(fields[4]!),
			cwd: sanitizeText(fields[5]!),
			title: sanitizeText(fields.slice(6).join("\t")),
		});
	}
	return panes;
}

/** List every pane of the tmux server `$TMUX` names; `[]` when tmux is absent or fails. */
export async function listTmuxPanes(): Promise<TmuxPane[]> {
	const proc = Bun.spawn(["tmux", "list-panes", "-a", "-F", LIST_PANES_FORMAT], {
		stdout: "pipe",
		stderr: "ignore",
	});
	const [stdout, exitCode] = await Promise.all([
		new Response(proc.stdout as ReadableStream<Uint8Array>).text(),
		proc.exited,
	]);
	return exitCode === 0 ? parsePaneList(stdout) : [];
}

function buildTmuxItem(pane: TmuxPane, tier: MatchTier, hostname: string): MentionItem {
	const target = `${pane.session}:${pane.window}.${pane.pane}`;
	const url = `tmux://${encodeURIComponent(pane.session)}/${pane.window}.${pane.pane}`;
	const detail = pane.title && pane.title !== hostname ? pane.title : `${pane.command} · ${pane.cwd}`;
	return {
		category: "tmux",
		tier,
		value: url,
		insertText: url,
		appendSpace: true,
		label: target,
		description: detail,
		icon: currentTheme().symbols.symbol("mention.tmux"),
		iconName: "terminal",
		pickerItem: { id: `tmux:${pane.paneId}`, label: target, detail, icon: "terminal", mono: true },
	};
}

/** tmux panes mention source (`@tmux:`). */
export class TmuxMentionSource implements MentionSource {
	readonly id = "tmux" as const;
	readonly label = "Tmux";

	readonly #host: TmuxMentionHost;
	#snapshot: PaneSnapshot | undefined;
	#inflight: Promise<PaneSnapshot> | undefined;

	constructor(host: TmuxMentionHost = {}) {
		this.#host = host;
	}

	warm(): void {
		if (!this.#inTmux() || this.#isFresh()) return;
		void this.#refresh();
	}

	#inTmux(): boolean {
		return this.#host.inTmux?.() ?? hasMultiplexerSession("tmux", Bun.env);
	}

	#ownPaneId(): string | undefined {
		return this.#host.ownPaneId?.() ?? Bun.env.TMUX_PANE;
	}

	#isFresh(): boolean {
		return this.#snapshot !== undefined && Date.now() - this.#snapshot.loadedAt < CACHE_TTL_MS;
	}

	#refresh(): Promise<PaneSnapshot> {
		if (this.#inflight) return this.#inflight;
		const load = this.#host.listPanes ?? listTmuxPanes;
		// Deferred so a loader that throws synchronously (a missing `tmux` binary) still lands as `[]`.
		const promise = (async () => load())()
			.catch(() => [] as TmuxPane[])
			.then(panes => {
				const snap: PaneSnapshot = { panes, loadedAt: Date.now() };
				this.#snapshot = snap;
				return snap;
			})
			.finally(() => {
				if (this.#inflight === promise) this.#inflight = undefined;
			});
		this.#inflight = promise;
		return promise;
	}

	querySync(q: MentionQuery): MentionSourceResult {
		if (!this.#inTmux())
			return { category: "tmux", items: [], bestTier: MATCH_TIER.None, total: 0, available: false };
		const explicit = q.syntaxLock === "tmux";
		const fresh = this.#isFresh();
		if (!fresh) void this.#refresh();
		return this.#rank(q, this.#snapshot?.panes ?? [], !fresh && explicit, explicit);
	}

	async queryAsync(
		q: MentionQuery,
		signal: AbortSignal,
		_onPartial: (result: MentionSourceResult) => void,
	): Promise<MentionSourceResult | null> {
		if (!this.#inTmux() || this.#isFresh()) return null;
		const snap = await this.#refresh();
		if (signal.aborted) return null;
		return this.#rank(q, snap.panes, false, q.syntaxLock === "tmux");
	}

	#rank(q: MentionQuery, panes: readonly TmuxPane[], loading: boolean, explicit: boolean): MentionSourceResult {
		const ownPaneId = this.#ownPaneId();
		const visible = panes.filter(pane => pane.paneId !== ownPaneId);
		if (visible.length === 0) {
			return { category: "tmux", items: [], bestTier: MATCH_TIER.None, total: 0, loading, available: explicit };
		}
		const lower = q.query.trim().toLowerCase();
		const hostname = os.hostname();
		const scored: Array<{ item: MentionItem; score: number }> = [];
		for (const pane of visible) {
			const target = `${pane.session}:${pane.window}.${pane.pane}`.toLowerCase();
			const session = pane.session.toLowerCase();
			const title = pane.title.toLowerCase();
			const command = pane.command.toLowerCase();
			const directory = path.basename(pane.cwd).toLowerCase();
			let tier: MatchTier | null;
			let score = 0;
			if (!lower) tier = MATCH_TIER.Medium;
			else if (target === lower) tier = MATCH_TIER.Exact;
			else if (target.startsWith(lower) || session.startsWith(lower)) {
				tier = MATCH_TIER.Strong;
				score = 10;
			} else if (title.includes(lower) || command.includes(lower) || directory.includes(lower)) {
				tier = MATCH_TIER.Medium;
				score = 25;
			} else tier = null;
			if (tier === null) continue;
			scored.push({ item: buildTmuxItem(pane, tier, hostname), score });
		}
		scored.sort((a, b) => a.item.tier - b.item.tier || a.score - b.score);
		return rankedSourceResult("tmux", scored, MAX_TMUX_ITEMS, { loading, available: true });
	}
}
