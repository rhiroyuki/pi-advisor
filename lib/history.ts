import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ResolvedMode } from "./round.ts";

export const ROUND_ENTRY = "advisor-round";
export interface Reservation {
	version: 1;
	phase: "reserved";
	userId: string;
	callId: string;
	round: number;
	limit: number;
	mode: ResolvedMode;
	model: string;
}
export interface Completion {
	version: 1;
	phase: "finished";
	callId: string;
	status: "completed" | "failed" | "canceled";
	toolAttempts: number;
}

export function getRoundHistory(branch: SessionEntry[]) {
	const rounds = new Map<string, Reservation>();
	const completions = new Map<string, Completion>();
	const results = new Map<string, { text: string; isError: boolean; legacy: boolean }>();
	for (const entry of branch) {
		if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "advisor") {
			const text = entry.message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
			const details = entry.message.details as { vNext?: boolean } | undefined;
			results.set(entry.message.toolCallId, { text, isError: entry.message.isError, legacy: !details?.vNext });
		} else if (entry.type === "custom" && entry.customType === ROUND_ENTRY) {
			const data = entry.data as Reservation | Completion | undefined;
			if (data?.version !== 1 || typeof data.callId !== "string") continue;
			if (data.phase === "reserved") rounds.set(data.callId, data);
			if (data.phase === "finished") completions.set(data.callId, data);
		}
	}
	return { rounds, completions, results };
}

export function formatHistory(branch: SessionEntry[], defaultLimit: number, activeCall?: string, liveUserId?: string): string {
	const { rounds, completions, results } = getRoundHistory(branch);
	const current = branch.findLast(entry => entry.type === "message" && entry.message.role === "user");
	const turnRounds = [...rounds.values()].filter(round => round.userId === current?.id);
	const limit = turnRounds[0]?.limit ?? defaultLimit;
	const count = (status: Completion["status"]) => [...completions.values()].filter(item => item.status === status && rounds.has(item.callId)).length;
	const completed = count("completed");
	const failed = count("failed");
	const canceled = count("canceled");
	const running = Number(Boolean(activeCall && rounds.has(activeCall) && !completions.has(activeCall)));
	const interrupted = rounds.size - completed - failed - canceled - running;
	const toolAttempts = [...completions.values()].reduce((sum, item) => sum + (rounds.has(item.callId) ? item.toolAttempts : 0), 0);
	const lines = [
		`Active branch: ${rounds.size} rounds attempted · ${completed} completed · ${failed} failed · ${canceled} canceled · ${interrupted} interrupted${running ? ` · ${running} running` : ""}`,
		`Recorded advisor tool attempts: ${toolAttempts}`,
		`Current user turn: ${turnRounds.length} used · ${Math.max(0, limit - turnRounds.length)} remaining${!current ? " (no user message yet)" : turnRounds.length && current.id !== liveUserId ? " (thread no longer live)" : ""}`,
	];
	for (const [id, round] of rounds) {
		const done = completions.get(id);
		const status = done?.status ?? (id === activeCall ? "running" : "interrupted");
		lines.push(`\nRound ${round.round}/${round.limit} · ${round.model} · ${round.mode} · ${status}${done ? ` · ${done.toolAttempts} tool attempts` : ""}`);
		if (results.has(id)) lines.push(results.get(id)!.text);
	}
	for (const [id, result] of results) {
		if (!rounds.has(id) && result.legacy) lines.push("\nEarlier advisor result (round metadata unavailable)", result.text);
	}
	return lines.join("\n");
}