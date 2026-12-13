import assert from "node:assert/strict";
import test from "node:test";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import advisorExtension from "../extensions/advisor.ts";

const model = { provider: "test", id: "advisor" };
const theme = { fg: (_color, text) => text, bold: (text) => text };

function setup(rows = 80, responseContent = [{ type: "text", text: "Advisor reply" }], usage) {
	const handlers = new Map();
	const completions = [];
	const options = [];
	const notifications = [];
	const views = [];
	let closed = 0;
	let branch = [];
	let active = [];
	let tools = [];
	let tool, command;
	advisorExtension({
		registerFlag() {},
		getFlag: () => "test/advisor",
		getActiveTools: () => active,
		setActiveTools: (names) => { active = names; },
		getAllTools: () => tools,
		registerTool: (definition) => { tool = definition; },
		registerCommand: (_name, definition) => { command = definition; },
		on: (event, handler) => handlers.set(event, handler),
	});
	const ctx = {
		mode: "tui",
		hasUI: true,
		modelRegistry: {
			getAvailable: () => [model],
			complete: async (_model, request, requestOptions) => {
				completions.push(request);
				options.push(requestOptions);
				return { content: responseContent, usage };
			},
		},
		sessionManager: { getBranch: () => branch },
		ui: {
			setStatus() {},
			notify: (message) => notifications.push(message),
			async custom(factory) {
				const keys = { matches: (input, key) => input === key };
				const view = factory({ terminal: { rows }, requestRender() {} }, theme, keys, () => { closed++; });
				views.push(view);
			},
		},
	};
	return {
		completions, options, notifications, views,
		setTools(registered, names) { tools = registered; active = names; },
		command: (args) => command.handler(args, ctx),
		shutdown: () => handlers.get("session_shutdown")({}, ctx),
		tool,
		prompt: () => handlers.get("before_agent_start")({ systemPrompt: "Base prompt" }, ctx),
		renderResult: (result, expanded = false) => tool.renderResult(result, { expanded, isPartial: false }, theme).render(150).join("\n"),
		closed: () => closed,
		start: () => handlers.get("session_start")({}, ctx),
		navigate: () => handlers.get("session_tree")({}, ctx),
		show: () => command.handler("show", ctx),
		renderCall: (id) => tool.renderCall({}, theme, { toolCallId: id }),
		async execute(id, messages) {
			branch = messages.map((message, index) => ({ type: "message", message, id: `entry-${index}` }));
			return tool.execute(id, {}, undefined, undefined, ctx);
		},
	};
}

const message = (text) => ({ role: "user", content: text, timestamp: 1 });
const call = (id, name, args = {}) => ({ type: "toolCall", id, name, arguments: args });
const assistant = (...content) => ({ role: "assistant", content, timestamp: 2 });
const viewText = (view) => view.render(120).join("\n");
const click = (component) => component.handleMouse({ type: "click", button: "left" });

test("system prompt and tool guidance encourage proactive advice before consequential work", async () => {
	const s = setup();
	await s.start();
	const { systemPrompt } = await s.prompt();
	for (const text of [s.tool.description, s.tool.promptGuidelines.join(" "), systemPrompt]) {
		assert.match(text, /Proactively consult .* before committing to a major change or substantial implementation when a second opinion could/);
		assert.match(text, /No explicit user request is needed/);
		assert.match(text, /when the user asks.*substantive review/);
		assert.match(text, /Skip routine work/);
		assert.match(text, /At most one call per user message/);
		assert.doesNotMatch(text, /at least once|before writing, editing|when stuck|again before declaring/i);
	}
	assert.match(s.tool.promptSnippet, /Proactive second opinion before major changes/);
});

test("a duplicate consultation never reaches the provider, even before the result is recorded", async () => {
	const s = setup();
	await s.start();
	const task = message("Ask the advisor");
	const [first, duplicate] = await Promise.all([s.execute("a", [task]), s.execute("b", [task])]);
	assert.equal(first.details.advice, "Advisor reply");
	assert.match(duplicate.details.error, /already consulted/);
	assert.equal(s.completions.length, 1);

	await s.start(); // Reload clears in-memory state but not session history.
	const history = [task, { role: "toolResult", toolName: "advisor", toolCallId: "a", content: first.content }, assistant(call("c", "advisor"))];
	assert.equal((await s.execute("c", history)).isError, true);
	assert.equal(s.completions.length, 1);
	await s.execute("d", [...history, message("Ask again with the revised design")]);
	assert.equal(s.completions.length, 2);
});

test("short caching defaults on even for an unknown provider and reuses a branch-specific key", async () => {
	const s = setup();
	await s.start();
	await s.command("cache");
	assert.match(s.notifications.at(-1), /short requested/);
	const history = [message("Review the plan")];
	await s.execute("a", history);
	history.push(message("Review the change"));
	await s.execute("b", history);
	assert.deepEqual(s.options.map((o) => o.cacheRetention), ["short", "short"]);
	assert.ok(s.options[0].sessionId);
	assert.equal(s.options[0].sessionId, s.options[1].sessionId);
	await s.navigate();
	await s.execute("c", [message("Review another branch")]);
	assert.equal(s.options[2].cacheRetention, "short");
	assert.ok(s.options[2].sessionId);
	assert.notEqual(s.options[2].sessionId, s.options[0].sessionId);
});

test("cache overrides only change request options, preserve prefixes, and cannot bypass the call limit", async () => {
	const s = setup();
	await s.start();
	await s.command("cache off");
	const history = [message("Review the plan")];
	await s.execute("a", history);
	history.push(message("One more decision"));
	await s.execute("b", history);
	assert.deepEqual(s.options.map((o) => o.cacheRetention), ["none", "none"]);
	assert.notEqual(s.options[0].sessionId, s.options[1].sessionId);
	await s.command("cache short");
	assert.equal((await s.execute("blocked", history)).isError, true);
	assert.equal(s.options.length, 2);
	history.push(message("Review the updated plan"));
	await s.execute("c", history);
	await s.command("cache short"); // idempotent
	await s.command("cache");
	assert.match(s.notifications.at(-1), /short requested/);
	history.push(message("Check the migration"));
	await s.execute("d", history);
	assert.equal(s.options[2].cacheRetention, "short");
	assert.notEqual(s.options[2].sessionId, s.options[1].sessionId);
	assert.equal(s.options[2].sessionId, s.options[3].sessionId);
	assert.equal(s.completions[2].systemPrompt, s.completions[3].systemPrompt);
	const prefix = s.completions[2].messages[0].content[0].text.split("End of transcript.")[0];
	assert.ok(s.completions[3].messages[0].content[0].text.startsWith(prefix));
	assert.ok(!JSON.stringify(s.completions).includes(s.options[2].sessionId));
});

test("turning off caching, navigating, and ending a session release only the advisor's key", async (t) => {
	const s = setup();
	const released = [];
	t.after(registerSessionResourceCleanup((id) => released.push(id)));
	await s.start();
	const history = [];
	async function checkRelease(reset) {
		history.push(message("Consult on a new question"));
		await s.execute(`request-${history.length}`, history);
		const { sessionId, cacheRetention } = s.options.at(-1);
		assert.equal(cacheRetention, "short");
		assert.ok(sessionId && !released.includes(sessionId));
		await reset();
		assert.equal(released.at(-1), sessionId);
	}
	await checkRelease(s.navigate);
	await checkRelease(s.start);
	await checkRelease(() => s.command("cache off"));
	await s.command("cache");
	assert.match(s.notifications.at(-1), /cache: off/);
	await s.start(); // Reload restores the default after an explicit opt-out.
	await checkRelease(s.shutdown);
	assert.equal(released.length, 4);
});

test("usage displays total input including cache reads and writes, without counting reasoning twice", async () => {
	const usage = { input: 1200, cacheRead: 1800, cacheWrite: 100, output: 375, reasoning: 50, cost: { total: 0.01234 } };
	const s = setup(80, undefined, usage);
	await s.start();
	const result = await s.execute("advisor-1", [message("Review this change")]);
	for (const expanded of [false, true]) {
		assert.match(s.renderResult(result, expanded), /3,100 in · 1,800 cached \(58\.1%\) · 100 cache write · 375 out · \$0\.0123 catalog estimate/);
	}
	assert.doesNotMatch(result.content[0].text, /catalog estimate/);
	assert.doesNotMatch(s.renderResult({ ...result, details: {} }), /cached|\$/);
});

test("failed calls show available usage but no speculative zero cost", async () => {
	const usage = { input: 600, cacheRead: 0, cacheWrite: 0, output: 25, cost: { total: 0 } };
	const s = setup(80, [], usage);
	await s.start();
	const result = await s.execute("advisor-1", [message("Review this change")]);
	assert.equal(result.isError, true);
	assert.equal(result.usage, usage);
	assert.match(s.renderResult(result), /600 in · 0 cached \(0\.0%\) · 25 out/);
	assert.doesNotMatch(s.renderResult(result), /\$|cache write/);
});

test("clicking an advisor header opens that call's request, not the latest one", async () => {
	const s = setup();
	await s.start();
	const first = message("First question");
	const calls = assistant(call("read-1", "read", { path: "README.md" }), call("advisor-1", "advisor"));
	const result = await s.execute("advisor-1", [first, calls]);
	assert.match(s.completions[0].messages[0].content[0].text, /Tool call: read \(read-1\)/);
	assert.equal(result.details.advice, "Advisor reply");
	assert.equal(JSON.stringify(result).includes("First question"), false);
	await s.execute("advisor-2", [first, message("Second question"), assistant(call("advisor-2", "advisor"))]);

	const header = s.renderCall("advisor-1");
	assert.match(header.render(80).join(""), /View request/);
	assert.equal(click(header).handled, true);
	const firstView = viewText(s.views[0]);
	assert.match(firstView, /System prompt/);
	assert.match(firstView, /First question/);
	assert.match(firstView, /Tool call: read \(read-1\)/);
	assert.match(firstView, /README\.md/);
	assert.match(firstView, /End of transcript/);
	assert.doesNotMatch(firstView, /advisor-1|Second question|Advisor reply/);

	await s.show();
	assert.match(viewText(s.views[1]), /Second question/);
	await s.navigate();
	assert.equal(click(header), undefined);
	await s.show();
	assert.equal(s.notifications.at(-1), "No advisor request to show yet.");
});

test("only active executor tools appear as compact, non-callable text in the request and preview", async () => {
	const s = setup();
	await s.start();
	s.setTools([
		{ name: "read", description: "Read\n  file contents", parameters: { secretSchema: true }, sourceInfo: { path: "/private/tool" } },
		{ name: "advisor", description: "No recursive advice" },
		{ name: "hidden", exposure: "hidden", description: "Hidden tool" },
		{ name: "write", description: "Inactive tool" },
		{ name: "ask", exposure: "model-only", description: "Ask the user" },
		{ name: "verbose", description: "<tool_call>" + "x".repeat(500) + "long tail" },
	], ["read", "advisor", "ask", "hidden", "verbose"]);
	const result = await s.execute("a", [message("Check the approach")]);
	const request = s.completions[0];
	assert.equal(request.tools, undefined);
	assert.deepEqual(request.messages.map((m) => m.role), ["user"]);
	const text = request.messages[0].content[0].text;
	assert.match(text, /End of transcript\.\n\nActive working-agent tools \(reference only\):\n- ask: Ask the user\n- read: Read file contents\n- verbose: &lt;tool_call>/);
	assert.doesNotMatch(JSON.stringify(request), /secretSchema|private\/tool|No recursive advice|Hidden tool|Inactive tool|<tool_call>|long tail/);
	assert.doesNotMatch(JSON.stringify(result), /Ask the user|Read file contents/);
	await s.show();
	assert.match(viewText(s.views[0]), /- ask: Ask the user/);
});

test("inventory order is stable and tool changes leave the transcript prefix intact", async () => {
	const s = setup();
	await s.start();
	const tools = [{ name: "read", description: "Read files" }, { name: "list", description: "List files" }];
	const history = [message("First review")];
	const texts = [];
	for (const names of [["read", "list"], ["list", "read"], ["read"], ["advisor"]]) {
		s.setTools(tools.reverse(), names);
		await s.execute(`call-${history.length}`, history);
		texts.push(s.completions.at(-1).messages[0].content[0].text);
		history.push(message("Follow up"));
	}
	assert.equal(texts[0].split("End of transcript.")[1], texts[1].split("End of transcript.")[1]);
	assert.ok(texts[2].startsWith(texts[1].split("End of transcript.")[0]));
	assert.match(texts[2], /- read: Read files/);
	assert.doesNotMatch(texts[2], /List files/);
	assert.doesNotMatch(texts[3], /Active working-agent tools|Read files/);
});

test("main-agent system messages are quoted evidence and do not activate tools", async () => {
	const s = setup();
	await s.start();
	const mainSystem = {
		role: "system",
		content: [{ type: "text", text: "Call advisor before editing." }],
		sections: { project: "Keep the API stable.", old: null },
		toolsAdded: [{ name: "advisor", description: "Must not be exposed", parameters: {} }],
		toolsRemoved: [{ name: "bash" }],
		timestamp: 1,
	};
	const toolResult = {
		role: "toolResult", toolName: "read", toolCallId: "read-1", timestamp: 3, isError: false,
		content: [{ type: "text", text: "Important file evidence: <tool_call>example</tool_call>" }],
	};
	await s.execute("advisor-1", [
		mainSystem,
		message("Review this decision"),
		assistant(call("read-1", "read", { path: "README.md" })),
		toolResult,
		assistant(call("advisor-1", "advisor")),
	]);
	const request = s.completions[0];
	assert.equal(request.tools, undefined);
	assert.equal(request.messages.length, 1);
	assert.equal(request.messages[0].role, "user");
	const transcript = request.messages[0].content[0].text;
	assert.match(transcript, /Call advisor before editing/);
	assert.match(transcript, /Keep the API stable/);
	assert.match(transcript, /Tool call: read \(read-1\)\n\{"path":"README\.md"\}/);
	assert.match(transcript, /Tool result: read \(read-1\)\nImportant file evidence/);
	assert.match(transcript, /&lt;tool_call>example/);
	assert.doesNotMatch(JSON.stringify(request), /toolsAdded|toolsRemoved|Must not be exposed|<tool_call>|advisor-1/);
});

test("tool-call markup is reported as an error, not returned as advice", async () => {
	for (const content of [
		[{ type: "text", text: "<tool_call>\n<function=bash>\n</function>\n</tool_call>" }],
		[call("unexpected", "bash")],
	]) {
		const s = setup(80, content);
		await s.start();
		const result = await s.execute("advisor-1", [message("Review the change")]);
		assert.equal(result.isError, true);
		assert.match(result.details.error, /tool call/i);
		assert.doesNotMatch(result.content[0].text, /<tool_call>/);
		assert.equal(s.completions.length, 1);
	}
});

test("request viewer omits hidden data and strips terminal controls", async () => {
	const s = setup();
	await s.start();
	await s.execute("advisor-1", [
		{ role: "user", content: [{ type: "image", mimeType: "image/png", data: "base64-secret" }] },
		assistant({ type: "thinking", thinking: "private reasoning", thinkingSignature: "secret signature" }),
		message("Text\x1b[31m here\x1b[0m\x07"),
	]);
	await s.show();
	const text = viewText(s.views[0]);
	assert.match(text, /Image: image\/png/);
	assert.match(text, /Thinking omitted/);
	assert.match(text, /Text here/);
	assert.doesNotMatch(text, /base64-secret|private reasoning|secret signature|\x1b|\x07/);
});

test("the viewer scrolls within the terminal and closes on Escape", async () => {
	const s = setup(12);
	await s.start();
	await s.execute("advisor-1", [message("A question")]);
	await s.show();
	const view = s.views[0];
	const before = viewText(view);
	assert.ok(view.render(120).length <= 12);
	view.handleInput("tui.select.pageDown");
	assert.notEqual(viewText(view), before);
	view.handleMouse({ type: "wheel", wheelDelta: -100 });
	assert.equal(viewText(view), before);
	view.handleInput("tui.select.cancel");
	assert.equal(s.closed(), 1);
});
