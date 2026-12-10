/**
 * Contract: pasting a secret while a dialog already holds the composer's place (an ask, say) must
 * not freeze the client. The naming prompt cannot take a place another dialog occupies, and the
 * paste must not hold the keys that dialog needs — so the value becomes a session-only secret, the
 * ask stays answerable, and no prompt is left queued behind it.
 */
import { beforeEach, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { useModeHarness } from "./helpers/tcodingagen19";

const SECRET = "sk-live-0123456789abcdef0123456789abcdef";

const FORM = `<form><label><input type="radio" name="db" value="sqlite" checked> SQLite</label></form>`;

describe("a secret pasted under a waiting dialog", () => {
	const h = useModeHarness({
		startTerminal: true,
		session: () => ({ settings: Settings.isolated({ "startup.quiet": true }) }),
	});

	beforeEach(async () => {
		await h.mode.init({ suppressWelcomeIntro: true });
	});

	it("protects the value for the session instead of queueing a prompt behind the ask", async () => {
		// A draft keeps the keys in the composer, which is the state the freeze was reported in.
		h.mode.composer.setText("look at this");
		const abort = new AbortController();
		const ask = h.mode.getToolUIContext()?.formDialog?.(FORM, { signal: abort.signal });
		if (!ask) throw new Error("the interactive mode offers no ask dialog");
		await h.term.settle();

		h.term.paste(SECRET);
		await h.term.settle();

		// The value is protected, and the draft never holds it as plain text.
		const protectedSecrets = (h.mode.session.obfuscator?.getNamedSecrets() ?? []).filter(entry => entry.ephemeral);
		expect(protectedSecrets).toHaveLength(1);
		expect(h.mode.composer.text()).not.toContain(SECRET);

		// The keys never left the dialog: typing still reaches the draft.
		h.term.press("z");
		await h.term.settle();
		expect(h.mode.composer.text()).toContain("z");

		// Nothing was queued behind the ask, so settling it leaves the composer's place free.
		abort.abort();
		await ask;
		await h.term.settle();
		expect(h.mode.dialogBusy()).toBe(false);
	});
});
