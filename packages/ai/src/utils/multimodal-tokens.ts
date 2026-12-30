import { decodeDataUri } from "../providers/openai-data-uri";
import { isUnresolvedBlobRef, UNRESOLVED_BLOB_IMAGE_PLACEHOLDER } from "./blob-ref";

export const EMPTY_IMAGE_DATA_PLACEHOLDER = "[image omitted: empty image data]";

const PIPE_MULTIMODAL_CONTROL_TOKEN_RE =
	/<\|(image_pad|vision_pad|vision_start|vision_end|video_pad|video_start|video_end|audio_pad|audio_start|audio_end|begin_of_image|end_of_image|begin_of_video|end_of_video|media_start|media_end|media_pad|media_content|image_start|image_end|image_token|video_token|audio_token|image|image_bos|image_eos|image_\d+|video|video_bos|video_eos|video_\d+|audio|audio_bos|audio_eos|audio_\d+|img|img_start|img_end)\|>/gi;

const ANGLE_MULTIMODAL_CONTROL_TOKEN_RE =
	/<(start_of_image|end_of_image|image_soft_token|image_placeholder|IMG_CONTEXT)>/gi;

export type NormalizedImagePayload =
	| { kind: "url"; url: string }
	| { kind: "base64"; mimeType: string; data: string }
	| { kind: "placeholder"; text: string };

/**
 * Neutralizes literal multimodal tokenizer control tokens (e.g. `<|image_pad|>`,
 * `<|vision_pad|>`, `<start_of_image>`, `<IMG_CONTEXT>`) in plain text so VLM
 * backends (vLLM / SGLang / MLX-VLM / llama.cpp / Ollama) do not count them as
 * extra media placeholders and fail with HTTP 400 placeholder/input mismatches.
 *
 * Intentionally leaves bare `<image>`/`</image>` intact so SVG/RSS/XML code
 * edits stay byte-for-byte verbatim.
 */
export function sanitizeMultimodalControlTokens(text: string): string {
	if (!text.includes("<")) return text;
	let sanitized = text;
	if (sanitized.includes("<|")) {
		sanitized = sanitized.replace(PIPE_MULTIMODAL_CONTROL_TOKEN_RE, "<\uFF5C$1\uFF5C>");
	}
	return sanitized.replace(ANGLE_MULTIMODAL_CONTROL_TOKEN_RE, "[$1]");
}

/**
 * Normalizes an image block's `url`/`data`/`mimeType` fields before wire
 * encoding so unresolved blob refs, empty payloads, malformed data URIs, and
 * double-prefixed `data:image/...;base64,data:...` strings never reach the wire.
 */
export function normalizeImagePayload(image: {
	data?: string;
	mimeType?: string;
	url?: string;
}): NormalizedImagePayload {
	const trimmedUrl = image.url?.trim() ?? "";
	if (trimmedUrl.length > 0) {
		if (isUnresolvedBlobRef(trimmedUrl)) {
			return { kind: "placeholder", text: UNRESOLVED_BLOB_IMAGE_PLACEHOLDER };
		}
		return { kind: "url", url: trimmedUrl };
	}

	if (isUnresolvedBlobRef(image.data)) {
		return { kind: "placeholder", text: UNRESOLVED_BLOB_IMAGE_PLACEHOLDER };
	}

	const raw = image.data?.trim() ?? "";
	if (raw.length === 0) {
		return { kind: "placeholder", text: EMPTY_IMAGE_DATA_PLACEHOLDER };
	}
	if (isUnresolvedBlobRef(raw)) {
		return { kind: "placeholder", text: UNRESOLVED_BLOB_IMAGE_PLACEHOLDER };
	}

	if (raw.slice(0, 5).toLowerCase() === "data:") {
		let decoded: { data: string; mimeType: string } | undefined;
		try {
			decoded = decodeDataUri(raw);
		} catch {
			return { kind: "placeholder", text: EMPTY_IMAGE_DATA_PLACEHOLDER };
		}
		const decodedData = decoded?.data.trim() ?? "";
		if (!decoded || decodedData.length === 0) {
			return { kind: "placeholder", text: EMPTY_IMAGE_DATA_PLACEHOLDER };
		}
		if (isUnresolvedBlobRef(decodedData)) {
			return { kind: "placeholder", text: UNRESOLVED_BLOB_IMAGE_PLACEHOLDER };
		}
		return { kind: "base64", mimeType: decoded.mimeType, data: decodedData };
	}

	return {
		kind: "base64",
		mimeType: image.mimeType?.trim() || "image/png",
		data: raw,
	};
}
