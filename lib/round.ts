import type { AssistantMessage, Context, Message, Usage } from "@earendil-works/pi-ai";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { executeWorkspaceTool } from "./workspace.ts";

export type ContextMode = "transcript" | "briefing" | "auto";
export type ResolvedMode = Exclude<ContextMode, "auto">;
export const modes = ["transcript", "briefing", "auto"] as const;
export const DEFAULT_ROUNDS = 3;
export const DEFAULT_TOOLS = 10;

export function fits(context: Context, limit?: number): boolean {
	if (limit === undefined) return true;
	const prompt = estimateTokens({ role: "user", content: context.systemPrompt ?? "", timestamp: 0 });
	const tools = context.tools?.length ? estimateTokens({ role: "user", content: JSON.stringify(context.tools), timestamp: 0 }) : 0;
	return prompt + tools + context.messages.reduce((sum, msg) => sum + estimateTokens(msg), 0) <= limit;
}

export function availableBudget(context: Context, limit?: number): number | undefined {
	if (limit === undefined || !context.tools?.length) return limit;
	return limit - estimateTokens({ role: "user", content: JSON.stringify(context.tools), timestamp: 0 });
}

function addUsage(previous: Usage | undefined, next: Usage | undefined): Usage | undefined {
	if (!previous || !next) return previous ?? next;
	const value = (key: keyof Omit<Usage, "cost">) => (previous[key] ?? 0) + (next[key] ?? 0);
	const cost = (key: "input" | "output" | "cacheRead" | "cacheWrite" | "total") => (previous.cost?.[key] ?? 0) + (next.cost?.[key] ?? 0);
	return {
		input: value("input"), output: value("output"), cacheRead: value("cacheRead"), cacheWrite: value("cacheWrite"),
		totalTokens: value("totalTokens"), reasoning: value("reasoning"), imageOutput: value("imageOutput"), cacheWrite1h: value("cacheWrite1h"),
		cost: { input: cost("input"), output: cost("output"), cacheRead: cost("cacheRead"), cacheWrite: cost("cacheWrite"), total: cost("total"),
			totalFromProvider: Boolean(previous.cost?.totalFromProvider && next.cost?.totalFromProvider) },
	};
}

interface RoundOptions {
	initial: Context;
	cwd: string;
	toolCap: number;
	limit?: number;
	signal: AbortSignal;
	permitted: (name: string) => boolean;
	complete: (context: Context) => Promise<AssistantMessage>;
}
export interface RoundResult {
	messages?: Message[];
	advice?: string;
	status: "completed" | "failed" | "canceled";
	error?: string;
	usage?: Usage;
	toolAttempts: number;
}

export async function runRound({ initial, cwd, toolCap, limit, signal, permitted, complete }: RoundOptions): Promise<RoundResult> {
	let messages = [...initial.messages];
	let usage: Usage | undefined;
	let toolAttempts = 0;
	let finalOnly = false;
	const fail = (error: string, status: "failed" | "canceled" = "failed"): RoundResult => ({ error, status, usage, toolAttempts });
	try {
		while (true) {
			signal.throwIfAborted();
			const tools = finalOnly ? [] : (initial.tools ?? []).filter(tool => permitted(tool.name));
			const request = { ...initial, messages, ...(tools.length ? { tools } : { tools: undefined }) };
			if (!fits(request, limit)) return fail("Advisor context limit reached; remaining evidence could not fit. No further request was sent.");
			const response = await complete(request);
			usage = addUsage(usage, response.usage);
			if (signal.aborted || response.stopReason === "aborted") return fail("The advisor call was aborted.", "canceled");
			// Providers can echo request content in error messages; don't put it in Pi's transcript.
			if (response.stopReason === "error") return fail("Advisor provider failure; no advice was returned.");
			const calls = response.content.filter(block => block.type === "toolCall");
			const advice = response.content.filter(block => block.type === "text").map(block => block.text).join("\n").trim();
			if (/^\s*<tool_call>/im.test(advice)) return fail("The advisor returned tool-call markup instead of written advice.");
			if (!calls.length || finalOnly) {
				if (!advice) return fail(calls.length ? "The advisor requested tools after its tool budget was exhausted." : `The advisor returned no text (stopReason=${response.stopReason}).`);
				const clean = calls.length ? { ...response, content: response.content.filter(block => block.type !== "toolCall"), stopReason: "stop" as const } : response;
				return { advice, messages: [...messages, clean], status: "completed", usage, toolAttempts };
			}
			if (!tools.length) return fail("The advisor returned a tool call instead of written advice.");
			if (calls.length > 64 || new Set(calls.map(call => call.id)).size !== calls.length) {
				toolAttempts += Math.min(toolCap - toolAttempts, calls.length);
				return fail("The advisor returned an invalid tool-call batch.");
			}
			const results: Message[] = [];
			for (const call of calls) {
				signal.throwIfAborted();
				let text: string;
				let isError = true;
				if (toolAttempts >= toolCap) text = "Tool budget exhausted; call was not executed.";
				else {
					toolAttempts++;
					if (call.argumentsError) text = "Invalid tool arguments.";
					else if (!tools.some(tool => tool.name === call.name) || !permitted(call.name)) text = "This advisor tool is not enabled.";
					else {
						try { text = await executeWorkspaceTool(cwd, call.name, call.arguments, signal); isError = false; }
						catch (error) { text = error instanceof Error ? error.message : "Workspace tool failed."; }
					}
				}
				results.push({ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text }], isError, timestamp: Date.now() });
			}
			messages = [...messages, response, ...results];
			if (toolAttempts >= toolCap) {
				finalOnly = true;
				messages = [...messages, { role: "user", content: "Tool budget exhausted. Answer now without tools and say what you could not verify.", timestamp: Date.now() }];
			}
		}
	} catch {
		return signal.aborted ? fail("The advisor call was aborted.", "canceled") : fail("Advisor provider failure; no advice was returned.");
	}
}
