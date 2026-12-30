import { describe, expect, it } from "bun:test";
import { convertMessages, sanitizeMultimodalControlTokens } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { streamOllama } from "@oh-my-pi/pi-ai/providers/ollama";
import {
	buildResponsesInput,
	convertResponsesInputContent,
	encodeResponsesToolResultOutput,
} from "@oh-my-pi/pi-ai/providers/openai-shared";
import { NON_VISION_IMAGE_PLACEHOLDER } from "@oh-my-pi/pi-ai/providers/vision-guard";
import type { ImageContent, Message, Model, ToolCall } from "@oh-my-pi/pi-ai/types";
import { EMPTY_IMAGE_DATA_PLACEHOLDER, normalizeImagePayload } from "@oh-my-pi/pi-ai/utils/multimodal-tokens";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { assistantMessage, completionsModel, genericCompat, gpt4oMini, toolResult } from "./helpers/tai8";

const vision: Model<"openai-completions"> = { ...gpt4oMini, input: ["text", "image"] };
const png = (data = "ZmFrZQ=="): ImageContent => ({ type: "image", data, mimeType: "image/png" });
const imageParts = (content: unknown) =>
	(Array.isArray(content) ? (content as Array<{ type: string }>) : []).filter(part => part.type === "image_url");
const dataUri = { type: "image_url", image_url: { url: "data:image/png;base64,ZmFrZQ==" } };
const imageModel = (
	id: string,
	provider = "alibaba-token-plan",
	baseUrl = "https://dashscope.aliyuncs.com/compatible-mode/v1",
) => completionsModel({ id, provider, baseUrl, input: ["text", "image"] });
const convert = (model: Model<"openai-completions">, ...messages: Message[]) =>
	convertMessages(model, { messages }, genericCompat);
const callTurn = (...calls: Array<Partial<ToolCall>>) =>
	assistantMessage(
		calls.map((call, index) => ({ type: "toolCall", id: `tool-${index + 1}`, name: "read", arguments: {}, ...call })),
	);
const imageResult = (id = "tool-1", image = png()) =>
	toolResult(id, "Read image file [image/png]", {
		toolName: "read",
		content: [
			{ type: "text", text: "Read image file [image/png]" },
			{ ...image, detail: "original" },
		],
	});
const userWithImage = (text: string, image: ImageContent = png()): Message => ({
	role: "user",
	content: [{ type: "text", text }, image],
	timestamp: 0,
});

/** Converts a screenshot turn plus a tool-result image and asserts both images were replaced by placeholders. */
function expectImagesStripped(model: Model<"openai-completions">): void {
	const messages = convert(model, userWithImage("Take a screenshot"), callTurn({}), imageResult());
	expect(JSON.stringify(messages)).not.toContain("image_url");
	expect(messages[0]?.content).toEqual([
		{ type: "text", text: "Take a screenshot" },
		{ type: "text", text: NON_VISION_IMAGE_PLACEHOLDER },
	]);
	// The tool-result image folds into the tool text rather than a follow-up multimodal turn.
	const tool = messages.find(message => message.role === "tool");
	expect(tool?.content).toEqual(expect.stringContaining(NON_VISION_IMAGE_PLACEHOLDER));
}

describe("openai-completions convertMessages", () => {
	it("serializes Cerebras gemma image inputs as Chat Completions data URIs", () => {
		const messages = convert(
			imageModel("gemma-4-31b", "cerebras", "https://api.cerebras.ai/v1"),
			userWithImage("shapes?"),
		);
		expect<unknown>(messages).toEqual([{ role: "user", content: [{ type: "text", text: "shapes?" }, dataUri] }]);
	});

	it("batches tool-result images without unsupported original-detail metadata", () => {
		const messages = convert(
			vision,
			{ role: "user", content: "Read", timestamp: 0 },
			callTurn({}, {}),
			imageResult("tool-1"),
			imageResult("tool-2"),
		);
		expect(messages.map(message => message.role)).toEqual(["user", "assistant", "tool", "tool", "user"]);
		expect(imageParts(messages.at(-1)?.content)).toEqual([dataUri, dataUri]);
	});

	it("serializes assistant tool-call turns with string content for strict OpenAI-compatible backends", () => {
		const messages = convert(gpt4oMini, callTurn({}), toolResult("tool-1", "", { toolName: "read" }));
		expect(messages[0]).toMatchObject({ role: "assistant", content: "", tool_calls: [{ id: "tool-1" }] });
	});

	// Responses composite ids are `{call_id}|{item_id}`; a missing call_id leaves `|fc_…`, which
	// survives the malformed-call sanitizer but normalizes to empty, so a stable `call_` fallback
	// must be minted and the matching tool result remapped onto it.
	it("generates fallback tool_call_id values when assistant/tool IDs normalize to empty", () => {
		const id = "|fc_readme";
		const assistant = { ...callTurn({ id }), api: "openai-responses" } as const;
		const messages = convert(gpt4oMini, assistant, toolResult(id, "done", { toolName: "read" }));
		const generated = (messages[0] as { tool_calls: Array<{ id: string }> }).tool_calls[0]?.id;
		expect(generated).toStartWith("call_");
		expect(generated).not.toContain("|");
		expect(messages[1]).toMatchObject({ role: "tool", tool_call_id: generated });
	});

	it("serializes string tool arguments into valid JSON objects", () => {
		const messages = convert(
			gpt4oMini,
			callTurn({ arguments: '{"path":"README.md"}' as unknown as ToolCall["arguments"] }),
		);
		const args = (messages[0] as { tool_calls: Array<{ function: { arguments: string } }> }).tool_calls[0]?.function
			.arguments;
		expect(JSON.parse(args ?? "")).toEqual({ path: "README.md" });
	});

	// Issue #1859: text-only Qwen on consumer DashScope 400s on any `image_url` part even when
	// `model.input` wrongly claims vision. DeepSeek rejects `image_url` outright.
	it.each([
		["qwen3.7-max", "alibaba-token-plan", "https://dashscope.aliyuncs.com/compatible-mode/v1"],
		["deepseek-v4-pro", "deepseek", "https://api.deepseek.com/v1"],
		// V4.0 Flash weights; DeepSeek's own API serves this id with V4.1 Flash.
		["deepseek-v4-flash", "fireworks", "https://api.fireworks.ai/inference/v1"],
		["deepseek-chat", "deepseek", "https://api.deepseek.com"],
		["deepseek-reasoner", "deepseek", "https://api.deepseek.com"],
		["deepseek-ai/DeepSeek-V4-Pro", "litellm", "https://llm-proxy.example.com/v1"],
		// `vision` inside `revision` / `provisioned` is a substring, not a multimodal token.
		["deepseek-r1-revision-0528", "litellm", "https://llm-proxy.example.com/v1"],
		["deepseek-v4-provisioned", "litellm", "https://llm-proxy.example.com/v1"],
	])("strips image_url content for text-only %s", (id, provider, baseUrl) => {
		expectImagesStripped(imageModel(id, provider, baseUrl));
	});

	// Counter-cases: multimodal Qwen without `vl` in the name, Qwen-Max from 3.8 on (#8305,
	// including 3.10 which a decimal compare would sort below 3.8).
	it.each(["qwen3.7-plus", "qwen-vl-max", "qwen3.8-max", "qwen3.8-max-preview", "qwen3.10-max"])(
		"preserves tool-result image_url for DashScope multimodal %s",
		id => {
			const messages = convert(
				imageModel(id),
				{ role: "user", content: "Read", timestamp: 0 },
				callTurn({}),
				imageResult(),
			);
			expect(messages.at(-1)?.role).toBe("user");
			expect(imageParts(messages.at(-1)?.content)).toHaveLength(1);
		},
	);

	// DeepSeek's API serves both retired V4.0 Flash ids with the multimodal V4.1 Flash.
	it.each([
		["the DeepSeek OCR model", imageModel("deepseek/deepseek-ocr-2", "novita", "https://api.novita.ai/openai/v1")],
		[
			"deepseek-v4-flash-vision-exp",
			getBundledModel("deepseek", "deepseek-v4-flash-vision-exp") as Model<"openai-completions">,
		],
		["bundled deepseek-v4-flash", getBundledModel("deepseek", "deepseek-v4-flash") as Model<"openai-completions">],
	])("preserves image_url for %s", (_name, model) => {
		expect<unknown>(convert(model, userWithImage("Describe"))).toEqual([
			{ role: "user", content: [{ type: "text", text: "Describe" }, dataUri] },
		]);
	});
});

describe("openai-completions unresolved blob image refs", () => {
	const BLOB_REF = `blob:sha256:${"a".repeat(64)}`;
	const omitted = "[image omitted: unresolved blob reference]";

	it("degrades a user-message blob ref without a url to a placeholder", () => {
		expect(convert(vision, userWithImage("look", png(BLOB_REF)))).toEqual([
			{
				role: "user",
				content: [
					{ type: "text", text: "look" },
					{ type: "text", text: omitted },
				],
			},
		]);
	});

	it("keeps a user-message url when blob data is unresolved", () => {
		const messages = convert(
			vision,
			userWithImage("look", { ...png(BLOB_REF), url: "https://cdn.example/shot.png" }),
		);
		expect(messages[0]?.content).toContainEqual({
			type: "image_url",
			image_url: { url: "https://cdn.example/shot.png" },
		});
		expect(JSON.stringify(messages)).not.toContain(BLOB_REF);
	});

	it("degrades a tool-result blob ref without a url to a placeholder", () => {
		const messages = convert(vision, callTurn({}), imageResult("tool-1", png(BLOB_REF)));
		expect(JSON.stringify(messages)).not.toContain(BLOB_REF);
		expect(JSON.stringify(messages.find(message => message.role === "user"))).toContain(omitted);
	});
});

describe("openai-completions multimodal control tokens and empty image blocks", () => {
	const emptyOmitted = "[image omitted: empty image data]";

	it("neutralizes literal multimodal control tokens across system, user, assistant, tool text, and historical tool call arguments while preserving real image_url parts", () => {
		const rawToolArgs = { pattern: "<|image_pad|>", file: "template.jinja" };
		const messages = convertMessages(
			vision,
			{
				systemPrompt: ["Never emit <|image_pad|> or <|vision_start|>...<|vision_end|> literally."],
				messages: [
					{
						role: "user",
						content: "Debug <|image_pad|> and <|video_pad|> in chat template",
						timestamp: 0,
					},
					assistantMessage([
						{
							type: "text",
							text: "Checking <|vision_start|><|image_1|><|vision_end|> tokens.",
						},
						{
							type: "toolCall",
							id: "tool-1",
							name: "grep",
							arguments: rawToolArgs,
						},
					]),
					toolResult("tool-1", "match: <|image_pad|> and <|audio_pad|>", {
						toolName: "grep",
						content: [{ type: "text", text: "match: <|image_pad|> and <|audio_pad|>" }, png()],
					}),
					userWithImage("Compare <|vision_start|><|image_pad|><|vision_end|> with screenshot"),
				],
			},
			genericCompat,
		);

		// System prompt sanitized
		expect(messages[0]).toEqual({
			role: "system",
			content: "Never emit <｜image_pad｜> or <｜vision_start｜>...<｜vision_end｜> literally.",
		});

		// Plain string user message sanitized
		expect(messages[1]).toEqual({
			role: "user",
			content: "Debug <｜image_pad｜> and <｜video_pad｜> in chat template",
		});

		// Assistant text AND historical tool call JSON arguments sanitized while remaining valid JSON
		const assistant = messages[2] as {
			role: string;
			content: string;
			tool_calls: Array<{ function: { arguments: string } }>;
		};
		expect(assistant.role).toBe("assistant");
		expect(assistant.content).toBe("Checking <｜vision_start｜><｜image_1｜><｜vision_end｜> tokens.");
		expect(JSON.parse(assistant.tool_calls[0]?.function.arguments ?? "")).toEqual({
			pattern: "<｜image_pad｜>",
			file: "template.jinja",
		});

		// Tool result text sanitized, hoisted real image_url preserved
		expect(messages[3]).toMatchObject({
			role: "tool",
			content: "match: <｜image_pad｜> and <｜audio_pad｜>",
		});
		expect(messages[4]?.role).toBe("user");
		expect(imageParts(messages[4]?.content)).toEqual([dataUri]);

		// Multimodal user message text sanitized, real image_url preserved
		expect<unknown>(messages[5]).toEqual({
			role: "user",
			content: [
				{ type: "text", text: "Compare <｜vision_start｜><｜image_pad｜><｜vision_end｜> with screenshot" },
				dataUri,
			],
		});
	});

	it("sanitizes extended pipe and non-pipe VLM tokens while keeping bare <image> XML/SVG intact", () => {
		const input =
			"<|vision_pad|> <|begin_of_image|> <|media_pad|> <start_of_image><image_soft_token><end_of_image> <image_placeholder> <IMG_CONTEXT> <image href='a.svg'></image>";
		expect(sanitizeMultimodalControlTokens(input)).toBe(
			"<｜vision_pad｜> <｜begin_of_image｜> <｜media_pad｜> [start_of_image][image_soft_token][end_of_image] [image_placeholder] [IMG_CONTEXT] <image href='a.svg'></image>",
		);
	});

	it("sanitizes replayed reasoning_content across replayReasoningContent, Z.AI, and tool-call reasoning paths", () => {
		const localQwen = completionsModel({
			id: "qwen-3.6-27b",
			provider: "llama.cpp",
			baseUrl: "http://localhost:8080/v1",
			reasoning: true,
		});
		const thinkingTurn = assistantMessage(
			[
				{
					type: "thinking",
					thinking: "Check <|vision_pad|> and <start_of_image> tokens",
					thinkingSignature: "reasoning_content",
				},
				{ type: "text", text: "Done." },
			],
			{ provider: localQwen.provider, model: localQwen.id },
		);
		const localWire = convertMessages(
			localQwen,
			{ messages: [{ role: "user", content: "go", timestamp: 0 }, thinkingTurn] },
			localQwen.compat,
		);
		expect(localWire[1]).toMatchObject({
			role: "assistant",
			reasoning_content: "Check <｜vision_pad｜> and [start_of_image] tokens",
		});

		const deepseek = completionsModel({
			id: "deepseek-v4-flash",
			provider: "deepseek",
			baseUrl: "https://api.deepseek.com/v1",
			reasoning: true,
		});
		const deepseekTurn = assistantMessage(
			[
				{
					type: "thinking",
					thinking: "Tool thought <|image_pad|> <IMG_CONTEXT>",
					thinkingSignature: "reasoning_content",
				},
				{ type: "toolCall", id: "call_1", name: "read", arguments: { q: "<|vision_pad|>" } },
			],
			{ provider: deepseek.provider, model: deepseek.id },
		);
		const deepseekWire = convertMessages(
			deepseek,
			{
				messages: [
					{ role: "user", content: "go", timestamp: 0 },
					deepseekTurn,
					toolResult("call_1", "ok", { toolName: "read" }),
				],
			},
			deepseek.compat,
		);
		expect(deepseekWire[1]).toMatchObject({
			role: "assistant",
			reasoning_content: "Tool thought <｜image_pad｜> [IMG_CONTEXT]",
			tool_calls: [{ function: { arguments: '{"q":"<｜vision_pad｜>"}' } }],
		});
	});

	it("sanitizes unsigned reasoning_details while leaving signed and encrypted entries byte-identical", () => {
		const openrouter = completionsModel({
			id: "google/gemini-3-pro-preview",
			provider: "openrouter",
			baseUrl: "https://openrouter.ai/api/v1",
			reasoning: true,
		});
		const unsignedText = { type: "reasoning.text", text: "Saw <|vision_pad|> and <IMG_CONTEXT>", index: 0 };
		const unsignedSummary = { type: "reasoning.summary", summary: "Summary <start_of_image>", index: 1 };
		const signed = {
			type: "reasoning.text",
			text: "Keep <|image_pad|> raw because signed",
			signature: "sig-123",
			index: 2,
		};
		const encrypted = {
			type: "reasoning.encrypted",
			text: "Keep <|image_pad|> raw because encrypted",
			data: "opaque-blob",
			index: 3,
		};
		const assistant = assistantMessage(
			[
				{
					type: "thinking",
					thinking: "Saw <|vision_pad|>",
					thinkingSignature: JSON.stringify({
						reasoningDetails: [unsignedText, unsignedSummary, signed, encrypted],
					}),
				},
				{ type: "text", text: "Answer." },
			],
			{ provider: openrouter.provider, model: openrouter.id },
		);
		const wire = convertMessages(
			openrouter,
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }, assistant] },
			openrouter.compat,
		);
		const replayed = wire.find(m => m.role === "assistant") as { reasoning_details?: Record<string, unknown>[] };
		expect(replayed.reasoning_details).toEqual([
			{ type: "reasoning.text", text: "Saw <｜vision_pad｜> and [IMG_CONTEXT]", index: 0 },
			{ type: "reasoning.summary", summary: "Summary [start_of_image]", index: 1 },
			signed,
			encrypted,
		]);
		// Must not mutate the original persisted detail objects.
		expect(unsignedText.text).toBe("Saw <|vision_pad|> and <IMG_CONTEXT>");
	});

	it("normalizes double data: prefixes, empty data URIs, missing mimeTypes, unresolved blob URLs, and forwards non-original detail on tool-result images", () => {
		const BLOB_REF = `blob:sha256:${"b".repeat(64)}`;
		expect(normalizeImagePayload({ data: "data:image/webp;base64,ZmFrZQ==", mimeType: "image/png" })).toEqual({
			kind: "base64",
			mimeType: "image/webp",
			data: "ZmFrZQ==",
		});
		expect(normalizeImagePayload({ data: "data:image/png;base64,   " })).toEqual({
			kind: "placeholder",
			text: EMPTY_IMAGE_DATA_PLACEHOLDER,
		});
		expect(normalizeImagePayload({ url: BLOB_REF, data: "ZmFrZQ==" })).toEqual({
			kind: "placeholder",
			text: "[image omitted: unresolved blob reference]",
		});
		expect(normalizeImagePayload({ data: "ZmFrZQ==" })).toEqual({
			kind: "base64",
			mimeType: "image/png",
			data: "ZmFrZQ==",
		});

		const messages = convert(
			vision,
			userWithImage("Double prefix", {
				type: "image",
				data: "data:image/webp;base64,ZmFrZQ==",
				mimeType: "image/png",
			}),
			userWithImage("Empty data URI", { type: "image", data: "data:image/png;base64,", mimeType: "image/png" }),
			callTurn({}),
			toolResult("tool-1", "shot", {
				toolName: "read",
				content: [
					{ type: "text", text: "shot" },
					{ type: "image", data: "data:image/jpeg;base64,ZmFrZQ==", mimeType: "image/png", detail: "high" },
				],
			}),
		);
		expect(messages[0]?.content).toEqual([
			{ type: "text", text: "Double prefix" },
			{ type: "image_url", image_url: { url: "data:image/webp;base64,ZmFrZQ==" } },
		]);
		expect(messages[1]?.content).toEqual([
			{ type: "text", text: "Empty data URI" },
			{ type: "text", text: emptyOmitted },
		]);
		const hoisted = messages.at(-1);
		expect(hoisted?.content).toEqual([
			{ type: "text", text: "Attached image(s) from tool result:" },
			{ type: "image_url", image_url: { url: "data:image/jpeg;base64,ZmFrZQ==", detail: "high" } },
		]);
	});

	it("preserves developer role on text-only array developer messages when supported", () => {
		const devCompat = { ...genericCompat, supportsDeveloperRole: true };
		const messages = convertMessages(
			vision,
			{
				messages: [
					{
						role: "developer",
						content: [{ type: "text", text: "Follow policy <|vision_pad|>" }],
						timestamp: 0,
					},
				],
			},
			devCompat,
		);
		expect(messages).toEqual([
			{ role: "developer", content: [{ type: "text", text: "Follow policy <｜vision_pad｜>" }] },
		]);
	});

	it("guards empty audio/video data and double data: prefixes on video_url in openai-completions", () => {
		const avModel: Model<"openai-completions"> = { ...vision, input: ["text", "image", "audio", "video"] };
		const messages = convert(avModel, {
			role: "user",
			content: [
				{ type: "audio", data: "   ", mimeType: "audio/wav" },
				{ type: "video", videoId: "v1", sourcePath: "/tmp/v1.mp4", data: "   ", mimeType: "video/mp4" },
				{
					type: "video",
					videoId: "v2",
					sourcePath: "/tmp/v2.webm",
					data: "data:video/webm;base64,QUFB",
					mimeType: "video/mp4",
				},
			],
			timestamp: 0,
		});
		expect<unknown>(messages).toEqual([
			{
				role: "user",
				content: [
					{ type: "text", text: "[audio omitted: empty audio data]" },
					{ type: "text", text: "[video omitted: empty video data]" },
					{ type: "video_url", video_url: { url: "data:video/webm;base64,QUFB" } },
				],
			},
		]);
	});

	it("degrades empty or whitespace-only image blocks to text placeholders in user and tool results", () => {
		const userMessages = convert(vision, userWithImage("Empty user image", png("")));
		expect(userMessages).toEqual([
			{
				role: "user",
				content: [
					{ type: "text", text: "Empty user image" },
					{ type: "text", text: emptyOmitted },
				],
			},
		]);
		expect(JSON.stringify(userMessages)).not.toContain("data:image/png;base64,");
		expect(JSON.stringify(userMessages)).not.toContain("image_url");

		const toolMessages = convert(vision, callTurn({}), imageResult("tool-1", png("   ")));
		const hoisted = toolMessages.find(message => message.role === "user");
		expect(hoisted?.content).toEqual([
			{ type: "text", text: "Attached image(s) from tool result:" },
			{ type: "text", text: emptyOmitted },
		]);
		expect(JSON.stringify(toolMessages)).not.toContain("data:image/png;base64,");
		expect(JSON.stringify(toolMessages)).not.toContain("image_url");
	});

	it("preserves URL-backed image blocks even when base64 data is empty", () => {
		const messages = convert(
			vision,
			userWithImage("URL image", { ...png(""), url: "https://cdn.example/valid.png" }),
		);
		expect(messages[0]?.content).toEqual([
			{ type: "text", text: "URL image" },
			{ type: "image_url", image_url: { url: "https://cdn.example/valid.png" } },
		]);
	});

	it("hardens OpenAI Responses image normalization and multimodal token sanitization while preserving signed reasoning", () => {
		const BLOB_REF = `blob:sha256:${"c".repeat(64)}`;
		const responsesModel: Model<"openai-responses"> = buildModel({
			id: "gpt-5-mini",
			name: "GPT-5 Mini",
			api: "openai-responses",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_384,
		});

		const converted = convertResponsesInputContent(
			[
				{ type: "text", text: "Inspect <|vision_pad|> <start_of_image> <image>" },
				{ type: "image", data: "data:image/webp;base64,ZmFrZQ==", mimeType: "image/png" },
				{ type: "image", data: "data:image/png;base64,   ", mimeType: "image/png" },
				{ type: "image", data: "ZmFrZQ==", mimeType: "image/png", url: BLOB_REF },
			],
			true,
			false,
		);
		expect(converted).toEqual([
			{ type: "input_text", text: "Inspect <｜vision_pad｜> [start_of_image] <image>" },
			{ type: "input_image", detail: "auto", image_url: "data:image/webp;base64,ZmFrZQ==" },
			{ type: "input_text", text: emptyOmitted },
			{ type: "input_text", text: "[image omitted: unresolved blob reference]" },
		]);

		const encryptedReasoning = {
			type: "reasoning" as const,
			id: "rs_123",
			encrypted_content: "enc_<|image_pad|>_opaque",
			summary: [{ type: "summary_text" as const, text: "keep <|image_pad|> untouched" }],
		};
		const input = buildResponsesInput({
			model: responsesModel,
			systemRole: "developer",
			strictResponsesPairing: false,
			supportsImageDetailOriginal: false,
			context: {
				systemPrompt: ["System <|image_pad|>"],
				messages: [
					{ role: "user", content: "User <IMG_CONTEXT>", timestamp: 0 },
					assistantMessage(
						[
							{
								type: "thinking",
								thinking: "Signed",
								thinkingSignature: JSON.stringify(encryptedReasoning),
							},
							{ type: "text", text: "Reply <|vision_pad|>" },
							{ type: "toolCall", id: "call_1", name: "grep", arguments: { pattern: "<|image_pad|>" } },
						],
						{ api: "openai-responses", provider: "openai", model: "gpt-5-mini" },
					),
					toolResult("call_1", "Match <end_of_image>", { toolName: "grep" }),
				],
			},
		});
		expect(input[0]).toEqual({ role: "developer", content: "System <｜image_pad｜>" });
		expect(input[1]).toEqual({ role: "user", content: [{ type: "input_text", text: "User [IMG_CONTEXT]" }] });
		expect(input).toContainEqual(encryptedReasoning);
		expect(input).toContainEqual(
			expect.objectContaining({
				type: "message",
				role: "assistant",
				content: [{ type: "output_text", text: "Reply <｜vision_pad｜>", annotations: [] }],
			}),
		);
		expect(input).toContainEqual(
			expect.objectContaining({
				type: "function_call",
				call_id: "call_1",
				arguments: '{"pattern":"<｜image_pad｜>"}',
			}),
		);
		expect(input).toContainEqual({
			type: "function_call_output",
			call_id: "call_1",
			output: "Match [end_of_image]",
		});

		const encodedTool = encodeResponsesToolResultOutput(
			toolResult("call_2", "img", {
				toolName: "read",
				content: [
					{ type: "text", text: "Tool <|vision_pad|>" },
					{ type: "image", data: "", mimeType: "image/png" },
				],
			}),
			responsesModel,
			false,
		);
		expect(encodedTool.output).toEqual([
			{ type: "input_text", text: "Tool <｜vision_pad｜>" },
			{ type: "input_text", text: emptyOmitted },
		]);
	});

	it("sanitizes multimodal tokens and normalizes images (stripping data: prefix and degrading invalid images) in Ollama", async () => {
		const BLOB_REF = `blob:sha256:${"d".repeat(64)}`;
		const ollamaModel: Model<"ollama-chat"> = buildModel({
			id: "qwen3-vl",
			name: "Qwen3 VL",
			api: "ollama-chat",
			provider: "ollama",
			baseUrl: "http://127.0.0.1:11434",
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8192,
			compat: { stripThinkingHistory: false },
		});
		let capturedBody: Record<string, unknown> | undefined;
		const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
		const stream = streamOllama(
			ollamaModel,
			{
				systemPrompt: ["Sys <|image_pad|>"],
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: "Look <|vision_pad|> <IMG_CONTEXT>" },
							{ type: "image", data: "data:image/png;base64,ZmFrZQ==", mimeType: "image/png" },
							{ type: "image", data: "   ", mimeType: "image/png" },
							{ type: "image", data: BLOB_REF, mimeType: "image/png" },
						],
						timestamp: 0,
					},
					assistantMessage(
						[
							{ type: "thinking", thinking: "Think <|image_pad|>" },
							{ type: "text", text: "Ans <start_of_image>" },
							{ type: "toolCall", id: "call_1", name: "grep", arguments: { pattern: "<|vision_pad|>" } },
						],
						{ api: "ollama-chat", provider: "ollama", model: "qwen3-vl" },
					),
					toolResult("call_1", "Out <|audio_pad|>", { toolName: "grep" }),
				],
			},
			{
				apiKey: "ollama",
				signal: AbortSignal.abort(),
				onPayload: payload => {
					capturedBody = payload as Record<string, unknown>;
					resolve(capturedBody);
				},
			},
		);
		await promise;
		await stream.result().catch(() => {});
		const wireMessages = capturedBody?.messages as Array<Record<string, unknown>>;
		expect(wireMessages[0]).toEqual({ role: "system", content: "Sys <｜image_pad｜>" });
		expect(wireMessages[1]).toEqual({
			role: "user",
			content: `Look <｜vision_pad｜> [IMG_CONTEXT]\n${emptyOmitted}\n[image omitted: unresolved blob reference]`,
			images: ["ZmFrZQ=="],
		});
		expect(wireMessages[2]).toEqual({
			role: "assistant",
			content: "Ans [start_of_image]",
			thinking: "Think <｜image_pad｜>",
			tool_calls: [{ type: "function", function: { name: "grep", arguments: { pattern: "<｜vision_pad｜>" } } }],
		});
		expect(wireMessages[3]).toEqual({
			role: "tool",
			tool_name: "grep",
			content: "Out <｜audio_pad｜>",
		});
	});
});
