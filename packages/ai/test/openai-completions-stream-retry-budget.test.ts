import { afterEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { streamAzureOpenAIResponses } from "@oh-my-pi/pi-ai/providers/azure-openai-responses";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { sseResponse, userContext } from "./helpers/tai8";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("issue #19729 - stream replay vs transport retries", () => {
	it.each([
		// retry-after 0 keeps backoff sleeps out; the transport's own budget only, not doubled by replay.
		[
			"does not replay an HTTP 500 the transport already retried",
			() =>
				Response.json(
					{ error: { code: 500, message: "boom", type: "server_error" } },
					{ status: 500, headers: { "retry-after": "0" } },
				),
			6,
		],
		// HTTP 200 means only the outer replay can retry the in-stream error frame.
		[
			"still replays an error frame inside an HTTP 200 stream once",
			() => sseResponse([{ error: { code: 429, message: "rate limited", type: "rate_limit_error" } }]),
			2,
		],
	])(
		"%s",
		async (_name, respond, expectedPosts) => {
			let posts = 0;
			using server = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch(request) {
					if (request.method !== "POST" || !new URL(request.url).pathname.endsWith("/chat/completions")) {
						return new Response("not found", { status: 404 });
					}
					posts += 1;
					return respond();
				},
			});
			const model: Model<"openai-completions"> = {
				...getBundledModel("deepseek", "deepseek-v4-flash"),
				baseUrl: `http://127.0.0.1:${server.port}/v1`,
			};
			const result = await streamSimple(model, userContext(), {
				apiKey: "dummy",
				reasoning: Effort.High,
				providerRetryWait: async () => {},
			}).result();

			expect(result.stopReason).toBe("error");
			expect(posts).toBe(expectedPosts);
		},
		30_000,
	);

	it("does not double pre-response ConnectionLostBeforeResponseError retries in openai-completions or azure-openai-responses", async () => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const preResponseReset = () =>
			new AIError.ConnectionLostBeforeResponseError(
				Object.assign(new Error("Connection reset by peer"), { code: "ECONNRESET" }),
				{ bodyBytes: 1_500_000, bodySent: true, elapsedMs: 1_200 },
			);

		let completionsPosts = 0;
		const completionsFetch = Object.assign(
			async (): Promise<Response> => {
				completionsPosts += 1;
				throw preResponseReset();
			},
			{ preconnect: globalThis.fetch.preconnect },
		) as FetchImpl;
		const completionsModel: Model<"openai-completions"> = {
			...getBundledModel("deepseek", "deepseek-v4-flash"),
			baseUrl: "https://api.deepseek.test/v1",
		};
		const completionsResult = await streamOpenAICompletions(completionsModel, userContext(), {
			apiKey: "dummy",
			fetch: completionsFetch,
			providerRetryWait: async () => {},
		}).result();
		expect(completionsResult.stopReason).toBe("error");
		// Only fetchWithRetry's 6 attempts — never doubled to 12 by withReplaySafeStreamRetry.
		expect(completionsPosts).toBe(6);

		let azurePosts = 0;
		const azureFetch = Object.assign(
			async (): Promise<Response> => {
				azurePosts += 1;
				throw preResponseReset();
			},
			{ preconnect: globalThis.fetch.preconnect },
		) as FetchImpl;
		const azureModel: Model<"azure-openai-responses"> = buildModel({
			id: "gpt-5-mini",
			name: "GPT-5 Mini",
			api: "azure-openai-responses",
			provider: "azure",
			baseUrl: "https://example.openai.azure.com/openai/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_384,
		});
		const azureResult = await streamAzureOpenAIResponses(azureModel, userContext(), {
			apiKey: "dummy",
			azureBaseUrl: azureModel.baseUrl,
			azureApiVersion: "v1",
			fetch: azureFetch,
			providerRetryWait: async () => {},
		}).result();
		expect(azureResult.stopReason).toBe("error");
		expect(azurePosts).toBe(6);
	});
});
