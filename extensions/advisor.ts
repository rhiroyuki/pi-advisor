/**
 * pi-advisor — bring the "advisor" pattern from popular agentic coding
 * harnesses to Pi.
 *
 * The pattern, as implemented by the leading CLIs:
 *   - A CLI flag (`--advisor <model>`) and an `/advisor` slash command pick
 *     the advisor model.
 *   - Model capability tiers decide pairing: the advisor should be at least
 *     as capable as the base model.
 *   - When enabled, a parameterless `advisor` tool is attached to the
 *     session; in harnesses with server-side support the API forwards the
 *     entire conversation to the advisor model and returns its advice as
 *     the tool result.
 *   - An "# Advisor Tool" instructions block is injected into the system
 *     prompt while the tool is available, telling the agent when to consult
 *     it.
 *
 * This package replicates it client-side:
 *   - `/advisor [model|off]` (plus a `--advisor <model>` flag and a global
 *     config file) selects the advisor model.
 *   - Registers a parameterless `advisor` tool that is only active when a
 *     model is configured.
 *   - On call, the whole current-branch conversation (compaction-aware) is
 *     sent to the advisor model via ctx.modelRegistry.complete() and the
 *     advice comes back as the tool result.
 *   - The advisor instructions are appended to the system prompt while the
 *     tool is active.
 */

import { join } from "node:path";
import { homedir } from "node:os";
import { mkdir, readFile, writeFile } from "node:fs/promises";

import { Type } from "typebox";
import { Text } from "@earendil-works/pi-tui";
import { uuidv7 } from "@earendil-works/pi-ai";
import type { Model, Usage } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	CONFIG_DIR_NAME,
	convertToLlm,
} from "@earendil-works/pi-coding-agent";
import type {
	ExtensionAPI,
	ExtensionContext,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";

const TOOL_NAME = "advisor";
const CONFIG_FILE = join(homedir(), CONFIG_DIR_NAME, "agent", "advisor.json");
const ENTRY_TYPE = "advisor-config";

/** System prompt used for the advisor itself (the nested model call). */
const ADVISOR_SYSTEM_PROMPT = `You are the ADVISOR: a stronger reviewer model consulted by a working coding agent. You take no tool actions yourself — you give advice.

The conversation below contains the user's task, everything the agent has done so far: its tool calls, file contents it read, command output it saw, files it wrote, and its reasoning. You see all of it, including evidence the agent may have gathered but underweighted.

When you advise:
- Be direct. Lead with your assessment of the current approach, then concrete next steps or corrections.
- Point at specific evidence from the conversation (a file, a command result, a constraint) when it supports your advice.
- Flag mistakes early: a wrong interpretation, a redundant step, an approach that will not scale, a missing verification.
- If the work looks complete, say so — or name what is still unverified.
- Do not restate the conversation, pad with caveats, or answer as if you were the user's assistant. Advise the agent.
- Keep it tight: a few paragraphs, or a short list, unless the situation genuinely needs more.`;

/**
 * Instructions injected into the MAIN agent's system prompt while the
 * advisor tool is active. Modeled on the "# Advisor Tool" block popular
 * harnesses inject.
 */
const ADVISOR_TOOL_INSTRUCTIONS = `# Advisor Tool

You have access to an \`advisor\` tool backed by a stronger reviewer model. It takes NO parameters -- when you call advisor(), your entire conversation history is automatically forwarded. They see the task, every tool call you've made, every result you've seen.

Call advisor BEFORE substantive work -- before writing, before committing to an interpretation, before building on an assumption. If the task requires orientation first (finding files, fetching a source, seeing what's there), do that, then call advisor. Orientation is not substantive work. Writing, editing, and declaring an answer are.

Also call advisor:
- When you believe the task is complete. BEFORE this call, make your deliverable durable: write the file, save the result, commit the change. The advisor call takes time; if the session ends during it, a durable result persists and an unwritten one doesn't.
- When stuck -- errors recurring, approach not converging, results that don't fit.
- When considering a change of approach.

On tasks longer than a few steps, call advisor at least once before committing to an approach and once before declaring done. On short reactive tasks where the next action is dictated by tool output you just read, you don't need to keep calling -- the advisor adds most of its value on the first call, before the approach crystallizes.

Give the advice serious weight. If you follow a step and it fails empirically, or you have primary-source evidence that contradicts a specific claim (the file says X, the paper states Y), adapt. A passing self-test is not evidence the advice is wrong -- it's evidence your test doesn't check what the advice is checking.

If you've already retrieved data pointing one way and the advisor points another: don't silently switch. Surface the conflict in one more advisor call -- "I found X, you suggest Y, which constraint breaks the tie?" The advisor saw your evidence but may have underweighted it; a reconcile call is cheaper than committing to the wrong branch.`;

interface AdvisorDetails {
	model?: string;
	advice?: string;
	usage?: Usage;
	error?: string;
}

/** Compaction-aware conversation messages from a session branch. */
function entryToMessage(entry: SessionEntry): AgentMessage | undefined {
	if (entry.type === "message") return entry.message;
	if (entry.type === "compaction") {
		return {
			role: "compactionSummary",
			summary: entry.summary,
			tokensBefore: entry.tokensBefore,
			timestamp: new Date(entry.timestamp).getTime(),
		};
	}
	return undefined;
}

function getConversationMessages(branch: SessionEntry[]): AgentMessage[] {
	let compactionIndex = -1;
	for (let i = branch.length - 1; i >= 0; i--) {
		if (branch[i].type === "compaction") {
			compactionIndex = i;
			break;
		}
	}
	if (compactionIndex < 0) {
		return branch.map(entryToMessage).filter((m) => m !== undefined);
	}
	const compaction = branch[compactionIndex];
	const firstKeptIndex =
		compaction.type === "compaction"
			? branch.findIndex((e) => e.id === compaction.firstKeptEntryId)
			: -1;
	const compactedBranch = [
		compaction,
		...(firstKeptIndex >= 0 ? branch.slice(firstKeptIndex, compactionIndex) : []),
		...branch.slice(compactionIndex + 1),
	];
	return compactedBranch.map(entryToMessage).filter((m) => m !== undefined);
}

function modelLabel(model: Model): string {
	return `${model.provider}/${model.id}`;
}

/** Resolve "provider/id", bare "id", or case-insensitive id/prefix match. */
function resolveModel(models: Model[], spec: string): Model | undefined {
	const normalized = spec.trim().toLowerCase();
	return (
		models.find((m) => modelLabel(m).toLowerCase() === normalized) ??
		models.find((m) => m.id.toLowerCase() === normalized) ??
		models.find(
			(m) =>
				modelLabel(m).toLowerCase().includes(normalized) ||
				m.id.toLowerCase().includes(normalized),
		)
	);
}

export default function advisorExtension(pi: ExtensionAPI) {
	// --advisor <model> flag (mirrors the flag popular harnesses offer)
	pi.registerFlag("advisor", {
		description: "Turn on the advisor tool with this model (provider/id)",
		type: "string",
	});

	let advisorModel: Model | undefined;
	let lastCtx: ExtensionContext | undefined;

	// ---- persistence -------------------------------------------------------

	async function loadGlobalModel(models: Model[]): Promise<Model | undefined> {
		try {
			const raw = await readFile(CONFIG_FILE, "utf8");
			const parsed = JSON.parse(raw) as { model?: string };
			if (parsed.model) return resolveModel(models, parsed.model);
		} catch {
			// no config yet
		}
		return undefined;
	}

	async function saveGlobalModel(model: Model | undefined): Promise<void> {
		try {
			await mkdir(join(homedir(), CONFIG_DIR_NAME, "agent"), { recursive: true });
			await writeFile(
				CONFIG_FILE,
				JSON.stringify({ model: model ? modelLabel(model) : null }, null, 2) + "\n",
				"utf8",
			);
		} catch {
			// best effort; session entry still applies
		}
	}

	/** Session-scoped record so a resumed session keeps its advisor. */
	function recordSessionConfig(model: Model | undefined): void {
		pi.appendEntry(ENTRY_TYPE, {
			model: model ? modelLabel(model) : null,
		});
	}

	// ---- activation ---------------------------------------------------------

	function applyToolState(): void {
		if (!lastCtx) return;
		const active = pi.getActiveTools();
		if (advisorModel) {
			if (!active.includes(TOOL_NAME)) {
				pi.setActiveTools([...active, TOOL_NAME]);
			}
		} else {
			pi.setActiveTools(active.filter((t) => t !== TOOL_NAME));
		}
	}

	function updateStatus(): void {
		if (!lastCtx?.hasUI) return;
		lastCtx.ui.setStatus(
			TOOL_NAME,
			advisorModel
				? `advisor: ${modelLabel(advisorModel)}`
				: undefined,
		);
	}

	// ---- /advisor command ------------------------------------------------------

	async function setAdvisor(model: Model | undefined, ctx: ExtensionContext): Promise<void> {
		advisorModel = model;
		applyToolState();
		updateStatus();
		recordSessionConfig(model);
		await saveGlobalModel(model);
	}

	pi.registerCommand("advisor", {
		description: "Choose the advisor model for the advisor tool (arg: model id, or 'off')",
		getArgumentCompletions: (prefix) => {
			const models = ctx0Models(lastCtx);
			const items = models.map((m) => ({
				value: modelLabel(m),
				label: modelLabel(m),
			}));
			items.unshift({ value: "off", label: "off (disable advisor)" });
			const filtered = items.filter((i) => i.value.toLowerCase().startsWith(prefix.toLowerCase()));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args, ctx) => {
			lastCtx = ctx;
			const arg = args.trim();
			const models = ctx.modelRegistry.getAvailable();

			if (!arg) {
				// Interactive picker
				if (!ctx.hasUI) {
					ctx.ui.notify("Usage: /advisor <model> | off", "info");
					return;
				}
				const options = [
					...(advisorModel ? [modelLabel(advisorModel)] : []),
					"off",
					...models.filter((m) => modelLabel(m) !== advisorModel).map(modelLabel),
				];
				const choice = await ctx.ui.select(
					`Advisor model${advisorModel ? ` (current: ${modelLabel(advisorModel)})` : ""}:`,
					options,
				);
				if (choice === undefined || choice === "off") {
					await setAdvisor(undefined, ctx);
					ctx.ui.notify("Advisor: off", "info");
					return;
				}
				const picked = resolveModel(models, choice);
				await setAdvisor(picked, ctx);
				notifyResult(ctx, picked, choice);
				return;
			}

			if (arg.toLowerCase() === "off" || arg.toLowerCase() === "none") {
				await setAdvisor(undefined, ctx);
				ctx.ui.notify("Advisor: off", "info");
				return;
			}

			const picked = resolveModel(models, arg);
			if (!picked) {
				ctx.ui.notify(`Advisor: model "${arg}" not found. Try /advisor for the list.`, "error");
				return;
			}
			await setAdvisor(picked, ctx);
			notifyResult(ctx, picked, arg);
		},
	});

	function ctx0Models(ctx: ExtensionContext | undefined): Model[] {
		return ctx ? ctx.modelRegistry.getAvailable() : [];
	}

	function notifyResult(ctx: ExtensionContext, picked: Model | undefined, spec: string): void {
		if (!picked) {
			ctx.ui.notify(`Advisor: model "${spec}" not found.`, "error");
			return;
		}
		let message = `Advisor set to ${modelLabel(picked)}`;
		// Pairing check: the advisor should be at least as capable
		// as the base model. Pi has no capability ranks, so warn only on the
		// clearest violation: advising with the same model.
		if (ctx.model && modelLabel(ctx.model) === modelLabel(picked)) {
			message += ` — note: the advisor is the same model as the current main model (${modelLabel(ctx.model)}); pick a more capable model for real added value.`;
		}
		ctx.ui.notify(message, "info");
	}

	// ---- advisor tool ---------------------------------------------------------

	pi.registerTool({
		name: TOOL_NAME,
		label: "Advisor",
		description:
			"Consult the advisor: a stronger reviewer model that sees your ENTIRE conversation history (automatically forwarded, no parameters needed). Ask before committing to an approach, when stuck, or before declaring done. Returns advice, not actions.",
		promptSnippet:
			"Consult the advisor model about the current task, approach, or result (no parameters; whole conversation is forwarded)",
		promptGuidelines: [
			"Use advisor before writing, editing, or committing to an interpretation, and again before declaring the task complete (after making the deliverable durable).",
		],
		parameters: Type.Object({}),
		defaultActive: false,
		executionMode: "sequential",
		async execute(toolCallId, _params, signal, onUpdate, ctx) {
			lastCtx = ctx;
			if (!advisorModel) {
				const error = "No advisor model configured. Run /advisor <model> to turn it on.";
				return {
					content: [{ type: "text", text: `[advisor] ${error}` }],
					details: { error },
					isError: true,
				};
			}

			onUpdate?.({
				content: [{ type: "text", text: `Consulting ${modelLabel(advisorModel)}...` }],
				details: { model: modelLabel(advisorModel) },
			});

			const messages = getConversationMessages(ctx.sessionManager.getBranch());
			if (messages.length === 0) {
				return {
					content: [{ type: "text", text: "[advisor] No conversation history to review yet." }],
					details: { model: modelLabel(advisorModel), error: "empty history" },
					isError: true,
				};
			}

			let llmMessages = convertToLlm(messages);

			// Strip the in-flight advisor tool call itself from the forwarded
			// history: its result is the advice being computed right now. (pi-ai
			// would otherwise synthesize a "No result provided" error result for
			// the dangling call, which the advisor would then see.)
			llmMessages = llmMessages.flatMap((m) => {
				if (m.role === "assistant") {
					const content = m.content.filter(
						(b) => !(b.type === "toolCall" && b.id === toolCallId),
					);
					if (content.length === 0) return [];
					return [{ ...m, content }];
				}
				if (m.role === "toolResult" && m.toolCallId === toolCallId) return [];
				return [m];
			});

			try {
				const response = await ctx.modelRegistry.complete(
					advisorModel,
					{
						systemPrompt: ADVISOR_SYSTEM_PROMPT,
						messages: [
							...llmMessages,
							{
								role: "user",
								content: [
									{
										type: "text",
										text: "That is the full conversation so far. You are the advisor, not the working agent. You take no tool calls. Review everything above and give the agent your advice now, as plain text.",
									},
								],
								timestamp: Date.now(),
							},
						],
					},
					{
						signal,
						cacheRetention: "none",
						sessionId: uuidv7(),
					},
				);

				if (response.stopReason === "aborted") {
					return {
						content: [{ type: "text", text: "[advisor] The advisor call was aborted." }],
						details: { model: modelLabel(advisorModel), error: "aborted" },
						isError: true,
					};
				}

				const advice = response.content
					.filter((c): c is { type: "text"; text: string } => c.type === "text")
					.map((c) => c.text)
					.join("\n")
					.trim();

				if (!advice) {
					const blockTypes = response.content.map((c) => c.type).join(",") || "<none>";
					return {
						content: [
							{
								type: "text",
								text: `[advisor] The advisor returned no text (stopReason=${response.stopReason}, blocks=${blockTypes}).`,
							},
						],
						details: { model: modelLabel(advisorModel), error: `empty advice (stopReason=${response.stopReason})` },
						isError: true,
					};
				}

				return {
					content: [{ type: "text", text: advice }],
					details: {
						model: modelLabel(advisorModel),
						advice,
						usage: response.usage,
					},
					usage: response.usage,
				};
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return {
					content: [{ type: "text", text: `[advisor] Advisor call failed: ${message}` }],
					details: { model: modelLabel(advisorModel), error: message },
					isError: true,
				};
			}
		},
		renderCall(_args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold("advisor ")) + theme.fg("muted", "consult advisor"), 0, 0);
		},
		renderResult(result, { expanded, isPartial }, theme) {
			const details = result.details as AdvisorDetails | undefined;
			if (isPartial) {
				return new Text(
					theme.fg("warning", `Consulting ${details?.model ?? "advisor"}...`),
					0,
					0,
				);
			}
			if (details?.error && !details.advice) {
				return new Text(theme.fg("error", `advisor: ${details.error}`), 0, 0);
			}
			const header = theme.fg("success", `✓ Advisor (${details?.model ?? "advisor"})`);
			const advice = details?.advice ?? result.content
				.filter((c): c is { type: "text"; text: string } => c.type === "text")
				.map((c) => c.text)
				.join("\n");
			if (!expanded) {
				const preview = advice.slice(0, 300).replace(/\n/g, " ");
				return new Text(`${header}\n  ${theme.fg("muted", preview)}${advice.length > 300 ? "…" : ""}`, 0, 0);
			}
			return new Text(`${header}\n${advice}`, 0, 0);
		},
	});

	// ---- system prompt injection (only while the tool is active) --------------

	pi.on("before_agent_start", async (event) => {
		if (!advisorModel) return;
		return {
			systemPrompt: `${event.systemPrompt}\n\n${ADVISOR_TOOL_INSTRUCTIONS}`,
		};
	});

	// ---- restore on session start / tree navigation ---------------------------

	const restore = async (ctx: ExtensionContext) => {
		lastCtx = ctx;

		// Session entry (per-conversation choice) wins over the global default.
		let model: Model | undefined;
		const branch = ctx.sessionManager.getBranch();
		for (const entry of branch) {
			if (entry.type === "custom" && entry.customType === ENTRY_TYPE) {
				const data = entry.data as { model?: string | null } | undefined;
				if (data && "model" in data) {
					model = data.model
						? resolveModel(ctx.modelRegistry.getAvailable(), data.model)
						: undefined;
				}
			}
		}
		if (model === undefined) {
			model = await loadGlobalModel(ctx.modelRegistry.getAvailable());
		}

		// --advisor flag wins over everything for this session.
		const flag = pi.getFlag("advisor");
		if (typeof flag === "string" && flag.trim()) {
			const resolved = resolveModel(ctx.modelRegistry.getAvailable(), flag);
			if (resolved) model = resolved;
			else
				ctx.ui.notify(
					`--advisor "${flag}" did not match an available model; using configured advisor.`,
					"warning",
				);
		}

		advisorModel = model;
		applyToolState();
		updateStatus();
	};

	pi.on("session_start", async (_event, ctx) => restore(ctx));
	pi.on("session_tree", async (_event, ctx) => restore(ctx));
	pi.on("model_select", async (_event, ctx) => {
		lastCtx = ctx;
		updateStatus();
	});
}