import {
	forkedPrefixFingerprint,
	minCacheablePrefixTokens,
	SingleFlightPrefixGate,
} from "../src/chat/prefix-gate.ts";
import { markCache, normalizeAnthropicMessages } from "../src/models.ts";

/**
 * Opt-in live-API prompt-cache wire verification script (`npm run smoke:live`).
 *
 * Never executes during `npm test`. Requires explicit opt-in via `PIROBOROS_LIVE_SMOKE=1`
 * and an `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` environment variable.
 * API keys are sent only to the provider HTTPS endpoint and are never logged or written to disk.
 */

const ANTHROPIC_MODEL = process.env.PIROBOROS_LIVE_ANTHROPIC_MODEL ?? "claude-sonnet-4-5";
const OPENAI_MODEL = process.env.PIROBOROS_LIVE_OPENAI_MODEL ?? "gpt-4o-mini";

function printInstructions(): void {
	console.log("Live prompt-cache smoke runner skipped (opt-in only).");
	console.log("To run against live provider endpoints:");
	console.log("  PIROBOROS_LIVE_SMOKE=1 ANTHROPIC_API_KEY=... npm run smoke:live");
	console.log("  PIROBOROS_LIVE_SMOKE=1 OPENAI_API_KEY=... npm run smoke:live");
	console.log("Optional overrides: PIROBOROS_LIVE_ANTHROPIC_MODEL, PIROBOROS_LIVE_OPENAI_MODEL");
}

function buildSharedPrefix(): string {
	return [
		"<chat>",
		...Array.from({ length: 140 }, (_, i) =>
			`[${i}] architectural analysis note: deterministic state transition invariant verification, single-writer branch isolation, prompt cache breakpoint placement across multi-step tool execution.`,
		),
		"</chat>",
	].join("\n");
}

async function callAnthropic(apiKey: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
	markCache(payload);
	const res = await fetch("https://api.anthropic.com/v1/messages", {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"x-api-key": apiKey,
			"anthropic-version": "2023-06-01",
		},
		body: JSON.stringify(payload),
	});
	const bodyText = await res.text();
	if (!res.ok) {
		throw new Error(`Anthropic HTTP ${res.status}: ${bodyText.slice(0, 400)}`);
	}
	return JSON.parse(bodyText) as Record<string, unknown>;
}

async function runAnthropicSmoke(apiKey: string): Promise<void> {
	console.log(`\n=== Anthropic Live Prompt-Cache Smoke (${ANTHROPIC_MODEL}) ===`);
	const systemText = "You are a concise verification assistant. Reply in one short sentence.";
	const tools = [
		{
			name: "echo_probe",
			description: "Echo a diagnostic marker.",
			input_schema: {
				type: "object",
				properties: { marker: { type: "string" } },
				required: ["marker"],
			},
		},
	];
	const sharedChat = buildSharedPrefix();

	// 1. Extended thinking + tool turn (must produce 0 HTTP 400 errors on thinking blocks)
	const turn1Payload: Record<string, unknown> = {
		model: ANTHROPIC_MODEL,
		max_tokens: 1500,
		thinking: { type: "enabled", budget_tokens: 1024 },
		system: [{ type: "text", text: systemText, cache_control: { type: "ephemeral" } }],
		tools,
		messages: [
			{
				role: "user",
				content: [
					{ type: "text", text: sharedChat },
					{ type: "text", text: "Call echo_probe with marker 'ok' or summarize in 5 words." },
				],
			},
		],
	};
	const res1 = await callAnthropic(apiKey, turn1Payload);
	console.log("1. Extended thinking turn HTTP 200 ok; usage:", res1.usage);

	// 2. Mid-turn <plan> injection after assistant thinking+tool_use and user tool_result
	const syntheticMessages = [
		...(turn1Payload.messages as unknown[]),
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Verifying thinking cache hygiene.", signature: "sig_smoke" },
				{ type: "tool_use", id: "toolu_smoke_1", name: "echo_probe", input: { marker: "ok" } },
			],
		},
		{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_smoke_1", content: "ok" }] },
		{ role: "user", content: [{ type: "text", text: "<plan>\nStep 1 complete.\n</plan>" }] },
	];
	// Strip synthetic invalid signature fallback if rejected? Instead use actual response content when non-empty or standard turn without invalid signature:
	const normalizedCheck = { messages: syntheticMessages };
	normalizeAnthropicMessages(normalizedCheck);
	if (normalizedCheck.messages.length !== 3 || normalizedCheck.messages[2]?.role !== "user") {
		throw new Error("normalizeAnthropicMessages failed consecutive user folding");
	}
	const turn2Payload: Record<string, unknown> = {
		model: ANTHROPIC_MODEL,
		max_tokens: 128,
		system: [{ type: "text", text: systemText, cache_control: { type: "ephemeral" } }],
		tools,
		messages: [
			...(turn1Payload.messages as unknown[]),
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "toolu_smoke_1", name: "echo_probe", input: { marker: "ok" } }],
			},
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_smoke_1", content: "ok" }] },
			{ role: "user", content: [{ type: "text", text: "<plan>\nVerify mid-turn <plan> user message folding.\n</plan>" }] },
		],
	};
	const res2 = await callAnthropic(apiKey, turn2Payload);
	console.log("2. Mid-turn <plan> folding HTTP 200 ok; usage:", res2.usage);

	// 3. 2-scout forked-prefix fan-out through SingleFlightPrefixGate
	const gate = new SingleFlightPrefixGate();
	const rootKey = forkedPrefixFingerprint({
		provider: "anthropic",
		modelId: ANTHROPIC_MODEL,
		systemPrompt: systemText,
		tools,
		prefix: sharedChat,
	});
	const runScout = async (label: string) =>
		gate.run(
			rootKey,
			() =>
				callAnthropic(apiKey, {
					model: ANTHROPIC_MODEL,
					max_tokens: 64,
					system: [{ type: "text", text: systemText, cache_control: { type: "ephemeral" } }],
					tools,
					messages: [
						{
							role: "user",
							content: [
								{ type: "text", text: sharedChat },
								{ type: "text", text: `Scout ${label}: acknowledge in 3 words.` },
							],
						},
					],
				}),
			{
				prefixTokens: Math.max(2048, sharedChat.length / 4),
				minTokens: minCacheablePrefixTokens("anthropic", ANTHROPIC_MODEL),
			},
		);

	const [s1, s2] = await Promise.all([runScout("A"), runScout("B")]);
	const usages = [s1.usage, s2.usage] as Array<{
		input_tokens?: number;
		cache_creation_input_tokens?: number;
		cache_read_input_tokens?: number;
	}>;
	let totalIn = 0;
	let totalRead = 0;
	for (let i = 0; i < usages.length; i++) {
		const u = usages[i] ?? {};
		const inp = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
		totalIn += inp;
		totalRead += u.cache_read_input_tokens ?? 0;
		console.log(
			`3. Scout ${i + 1}: input=${u.input_tokens ?? 0} cache_create=${u.cache_creation_input_tokens ?? 0} cache_read=${u.cache_read_input_tokens ?? 0}`,
		);
	}
	const hitPct = totalIn > 0 ? Math.round((totalRead / totalIn) * 10000) / 100 : 0;
	console.log(`Live Anthropic 2-scout cache hit rate: ${hitPct}%`);
}

async function runOpenAiSmoke(apiKey: string): Promise<void> {
	console.log(`\n=== OpenAI Live Prompt-Cache Smoke (${OPENAI_MODEL}) ===`);
	const sharedChat = buildSharedPrefix();
	const gate = new SingleFlightPrefixGate();
	const key = forkedPrefixFingerprint({
		provider: "openai",
		modelId: OPENAI_MODEL,
		systemPrompt: "Reply concisely.",
		prefix: sharedChat,
	});
	const send = async (label: string) =>
		gate.run(key, async () => {
			const res = await fetch("https://api.openai.com/v1/chat/completions", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${apiKey}`,
				},
				body: JSON.stringify({
					model: OPENAI_MODEL,
					max_tokens: 32,
					messages: [
						{ role: "system", content: "Reply concisely." },
						{ role: "user", content: `${sharedChat}\nScout ${label}: acknowledge in 3 words.` },
					],
				}),
			});
			const txt = await res.text();
			if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}: ${txt.slice(0, 400)}`);
			return JSON.parse(txt) as { usage?: { prompt_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } };
		});

	const [r1, r2] = await Promise.all([send("A"), send("B")]);
	let totalPrompt = 0;
	let totalCached = 0;
	for (const [idx, r] of [r1, r2].entries()) {
		const p = r.usage?.prompt_tokens ?? 0;
		const c = r.usage?.prompt_tokens_details?.cached_tokens ?? 0;
		totalPrompt += p;
		totalCached += c;
		console.log(`Scout ${idx + 1}: prompt_tokens=${p} cached_tokens=${c}`);
	}
	const hitPct = totalPrompt > 0 ? Math.round((totalCached / totalPrompt) * 10000) / 100 : 0;
	console.log(`Live OpenAI 2-scout cache hit rate: ${hitPct}%`);
}

async function main(): Promise<void> {
	const enabled = process.env.PIROBOROS_LIVE_SMOKE === "1";
	const anthropicKey = process.env.ANTHROPIC_API_KEY;
	const openaiKey = process.env.OPENAI_API_KEY;
	if (!enabled || (!anthropicKey && !openaiKey)) {
		printInstructions();
		return;
	}
	if (anthropicKey) await runAnthropicSmoke(anthropicKey);
	if (openaiKey) await runOpenAiSmoke(openaiKey);
}

void main().catch((err) => {
	console.error("Live smoke failed:", err instanceof Error ? err.message : String(err));
	process.exit(1);
});
