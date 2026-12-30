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
import { deltaStream, sseResponse, userContext } from "./helpers/tai8";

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

	it("retries with Connection: close on a fresh socket after an initial ECONNRESET and preserves caller headers", async () => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const seenHeaders: Headers[] = [];
		const fetchImpl = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
				seenHeaders.push(new Headers(init?.headers));
				if (seenHeaders.length === 1) {
					throw new AIError.ConnectionLostBeforeResponseError(
						Object.assign(new Error("Connection reset by peer"), { code: "ECONNRESET" }),
						{ bodyBytes: 600 * 1024, bodySent: undefined, elapsedMs: 900 },
					);
				}
				return deltaStream([{ role: "assistant", content: "recovered on fresh socket" }]);
			},
			{ preconnect: globalThis.fetch.preconnect },
		) as FetchImpl;
		const model: Model<"openai-completions"> = {
			...getBundledModel("deepseek", "deepseek-v4-flash"),
			baseUrl: "https://api.deepseek.test/v1",
		};
		const result = await streamOpenAICompletions(model, userContext("x".repeat(600 * 1024)), {
			apiKey: "dummy-secret",
			fetch: fetchImpl,
			providerRetryWait: async () => {},
		}).result();

		expect(result.stopReason).toBe("stop");
		expect(result.content).toContainEqual(
			expect.objectContaining({ type: "text", text: "recovered on fresh socket" }),
		);
		expect(seenHeaders).toHaveLength(2);
		expect(seenHeaders[0].get("connection")).toBeNull();
		expect(seenHeaders[1].get("connection")).toBe("close");
		for (const headers of seenHeaders) {
			expect(headers.get("content-type")).toBe("application/json");
			expect(headers.get("accept")).toBe("text/event-stream");
			expect(headers.get("authorization")).toBe("Bearer dummy-secret");
		}
	});

	it("caps persistent large-body (>= 400KB) ConnectionLostBeforeResponseError at 2 attempts with Connection: close on retry", async () => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const seenHeaders: Headers[] = [];
		const largePayload = "a".repeat(600 * 1024);
		const fetchImpl = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
				seenHeaders.push(new Headers(init?.headers));
				throw new AIError.ConnectionLostBeforeResponseError(
					Object.assign(new Error("Connection reset by peer"), { code: "ECONNRESET" }),
					{ bodyBytes: 600 * 1024, bodySent: undefined, elapsedMs: 1_200 },
				);
			},
			{ preconnect: globalThis.fetch.preconnect },
		) as FetchImpl;
		const model: Model<"openai-completions"> = {
			...getBundledModel("deepseek", "deepseek-v4-flash"),
			baseUrl: "https://api.deepseek.test/v1",
		};
		const result = await streamOpenAICompletions(model, userContext(largePayload), {
			apiKey: "dummy-secret",
			fetch: fetchImpl,
			providerRetryWait: async () => {},
		}).result();

		expect(result.stopReason).toBe("error");
		// Attempt 0 (normal pooled socket) + Attempt 1 (fresh socket with Connection: close) = 2 total.
		expect(seenHeaders).toHaveLength(2);
		expect(seenHeaders[0].get("connection")).toBeNull();
		expect(seenHeaders[1].get("connection")).toBe("close");
		expect(seenHeaders[1].get("content-type")).toBe("application/json");
		expect(seenHeaders[1].get("accept")).toBe("text/event-stream");
		expect(seenHeaders[1].get("authorization")).toBe("Bearer dummy-secret");
	});

	it("keeps all 6 attempts (with Connection: close on retries) for small-body (< 400KB) ConnectionLostBeforeResponseError", async () => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const seenHeaders: Headers[] = [];
		const fetchImpl = Object.assign(
			async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
				seenHeaders.push(new Headers(init?.headers));
				throw new AIError.ConnectionLostBeforeResponseError(
					Object.assign(new Error("Connection reset by peer"), { code: "ECONNRESET" }),
					{ bodyBytes: 2_048, bodySent: undefined, elapsedMs: 1_200 },
				);
			},
			{ preconnect: globalThis.fetch.preconnect },
		) as FetchImpl;
		const model: Model<"openai-completions"> = {
			...getBundledModel("deepseek", "deepseek-v4-flash"),
			baseUrl: "https://api.deepseek.test/v1",
		};
		const result = await streamOpenAICompletions(model, userContext("small prompt"), {
			apiKey: "dummy-secret",
			fetch: fetchImpl,
			providerRetryWait: async () => {},
		}).result();

		expect(result.stopReason).toBe("error");
		expect(seenHeaders).toHaveLength(6);
		expect(seenHeaders[0].get("connection")).toBeNull();
		for (const headers of seenHeaders.slice(1)) {
			expect(headers.get("connection")).toBe("close");
			expect(headers.get("content-type")).toBe("application/json");
			expect(headers.get("accept")).toBe("text/event-stream");
			expect(headers.get("authorization")).toBe("Bearer dummy-secret");
		}
	});
});
