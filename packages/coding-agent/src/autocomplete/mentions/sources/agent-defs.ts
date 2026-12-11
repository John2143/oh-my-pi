/**
 * Unified mention source for agent definitions (`@agent:<name>`).
 *
 * Lists the agents the `task` tool can spawn — bundled ones plus the user and
 * project definitions discovery finds — loaded once per cwd and cached;
 * keystrokes rank the cached list. The inserted token is plain text: the task
 * roster already carries every agent's name and description.
 */
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { discoverAgents } from "../../../task/discovery";
import type { AgentDefinition } from "../../../task/types";
import {
	MATCH_TIER,
	type MatchTier,
	type MentionItem,
	type MentionQuery,
	type MentionSource,
	type MentionSourceResult,
	rankedSourceResult,
} from "../types";

const MAX_AGENT_ITEMS = 25;
const CACHE_TTL_MS = 60_000;

export interface AgentDefsMentionHost {
	readonly getCwd: () => string;
	/** Agent loader; defaults to filesystem discovery merged with bundled agents. */
	readonly loadAgents?: (cwd: string) => Promise<AgentDefinition[]>;
}

interface AgentSnapshot {
	readonly cwd: string;
	readonly agents: readonly AgentDefinition[];
	readonly loadedAt: number;
}

function buildAgentItem(def: AgentDefinition, tier: MatchTier): MentionItem {
	const token = `@agent:${def.name}`;
	const detail = (def.description.split("\n")[0] ?? "").trim();
	return {
		category: "agents",
		tier,
		value: token,
		insertText: token,
		appendSpace: true,
		label: def.name,
		description: detail,
		nativeDetail: def.source,
		icon: currentTheme().symbols.symbol("mention.agent"),
		iconName: "users",
		pickerItem: {
			id: `agent:${def.name}`,
			label: def.name,
			detail,
			icon: "users",
		},
	};
}

/** Agent definitions mention source (`@agent:`). */
export class AgentDefsMentionSource implements MentionSource {
	readonly id = "agents" as const;
	readonly label = "Agents";

	readonly #host: AgentDefsMentionHost;
	#snapshot: AgentSnapshot | undefined;
	#inflight: { cwd: string; promise: Promise<AgentSnapshot> } | undefined;

	constructor(host: AgentDefsMentionHost) {
		this.#host = host;
	}

	warm(): void {
		const cwd = this.#host.getCwd();
		if (!this.#isFresh(cwd)) void this.#refresh(cwd);
	}

	#isFresh(cwd: string): boolean {
		return this.#snapshot?.cwd === cwd && Date.now() - this.#snapshot.loadedAt < CACHE_TTL_MS;
	}

	#refresh(cwd: string): Promise<AgentSnapshot> {
		if (this.#inflight?.cwd === cwd) return this.#inflight.promise;
		const load = this.#host.loadAgents ?? (dir => discoverAgents(dir).then(r => r.agents));
		const promise = load(cwd)
			.catch(() => [] as AgentDefinition[])
			.then(agents => {
				const snap: AgentSnapshot = { cwd, agents, loadedAt: Date.now() };
				this.#snapshot = snap;
				return snap;
			})
			.finally(() => {
				if (this.#inflight?.promise === promise) this.#inflight = undefined;
			});
		this.#inflight = { cwd, promise };
		return promise;
	}

	querySync(q: MentionQuery): MentionSourceResult {
		const cwd = this.#host.getCwd();
		const explicit = q.syntaxLock === "agents";
		const fresh = this.#isFresh(cwd);
		if (!fresh) void this.#refresh(cwd);
		const agents = this.#snapshot?.cwd === cwd ? this.#snapshot.agents : [];
		return this.#rank(q, agents, !fresh && explicit, explicit);
	}

	async queryAsync(
		q: MentionQuery,
		signal: AbortSignal,
		_onPartial: (result: MentionSourceResult) => void,
	): Promise<MentionSourceResult | null> {
		const cwd = this.#host.getCwd();
		if (this.#isFresh(cwd)) return null;
		const snap = await this.#refresh(cwd);
		if (signal.aborted) return null;
		return this.#rank(q, snap.agents, false, q.syntaxLock === "agents");
	}

	#rank(
		q: MentionQuery,
		agents: readonly AgentDefinition[],
		loading: boolean,
		explicit: boolean,
	): MentionSourceResult {
		if (agents.length === 0) {
			return { category: "agents", items: [], bestTier: MATCH_TIER.None, total: 0, loading, available: explicit };
		}
		const lower = q.query.trim().toLowerCase();
		const scored: Array<{ item: MentionItem; score: number }> = [];
		for (const def of agents) {
			const name = def.name.toLowerCase();
			let tier: MatchTier | null;
			let score = 0;
			if (!lower) tier = MATCH_TIER.Medium;
			else if (name === lower) tier = MATCH_TIER.Exact;
			else if (name.startsWith(lower) || name.includes(`-${lower}`) || name.includes(`_${lower}`)) {
				tier = MATCH_TIER.Strong;
				score = 10;
			} else if (explicit && (name.includes(lower) || def.description.toLowerCase().includes(lower))) {
				tier = MATCH_TIER.Medium;
				score = 25;
			} else tier = null;
			if (tier === null) continue;
			scored.push({ item: buildAgentItem(def, tier), score });
		}
		scored.sort((a, b) => a.item.tier - b.item.tier || a.score - b.score);
		return rankedSourceResult("agents", scored, MAX_AGENT_ITEMS, { loading, available: true });
	}
}
