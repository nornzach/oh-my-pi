import { describe, expect, it } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildRpcCommandArgCompletions } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-completions";
import { BUILTIN_SLASH_COMMANDS_INTERNAL } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";

describe("RPC upstream sync regressions", () => {
	it("completes /dose presets and off for models supporting neuron doses", async () => {
		const model = {
			id: "dosed-model",
			provider: "test",
			compat: { dosePresets: { cheese: "L43N1087+1", calm: "L12N34-0.5" } },
		} as unknown as Model;

		const initial = await buildRpcCommandArgCompletions(process.cwd(), "dose", "", model);
		expect(initial?.map(item => item.label)).toEqual(["cheese", "calm", "off"]);

		const secondToken = await buildRpcCommandArgCompletions(process.cwd(), "dose", "cheese ca", model);
		expect(secondToken?.map(item => item.value)).toEqual(["cheese calm "]);
	});

	it("registers /dose in builtin slash commands with allowArgs", () => {
		const doseCommand = BUILTIN_SLASH_COMMANDS_INTERNAL.find(cmd => cmd.name === "dose");
		expect(doseCommand).toBeDefined();
		expect(doseCommand?.allowArgs).toBe(true);
	});
});
