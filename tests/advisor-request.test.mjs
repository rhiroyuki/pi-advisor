import assert from "node:assert/strict";
import test, { after } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import { getKeybindings, visibleWidth } from "@earendil-works/pi-tui";

// The extension resolves its global config path during import. Never touch the real config.
const home = await mkdtemp(join(tmpdir(), "pi-advisor-test-"));
after(() => rm(home, { recursive: true, force: true }));
const originalHome = process.env.HOME;
process.env.HOME = home;
const { default: advisorExtension } = await import("../extensions/advisor.ts");
if (originalHome === undefined) delete process.env.HOME;
else process.env.HOME = originalHome;

const model = { provider: "test", id: "advisor" };
const theme = { fg: (_color, text) => text, bold: (text) => text, style: (text) => text };

function setup(rows = 80, responseContent = [{ type: "text", text: "Advisor reply" }], usage, {
	models = [model], flag = "test/advisor", entries = [], cwd = process.cwd(), respond, interact,
} = {}) {
	const handlers = new Map();
	const completions = [];
	const options = [];
	const paths = [];
	const notifications = [];
	const views = [];
	const dialogs = [];
	const selection = [];
	let closed = 0;
	const customEntries = entries.map(entry => ({ entry, after: undefined }));
	const ids = new WeakMap();
	let nextId = 0;
	let messages = [];
	const getBranch = () => [
		...customEntries.filter(item => !item.after).map(item => item.entry),
		...messages.flatMap(entry => [entry, ...customEntries.filter(item => item.after === entry.id).map(item => item.entry)]),
	];
	const setMessages = history => {
		messages = history.map(message => {
			if (!ids.has(message)) ids.set(message, `entry-${nextId++}`);
			return { type: "message", message, id: ids.get(message) };
		});
	};
	let active = [];
	let tools = [];
	let tool, command;
	advisorExtension({
		registerFlag() {},
		getFlag: () => flag,
		appendEntry: (customType, data) => customEntries.push({ entry: { type: "custom", customType, data }, after: messages.at(-1)?.id }),
		getActiveTools: () => active,
		setActiveTools: (names) => { active = names; },
		getAllTools: () => tools,
		registerTool: (definition) => { tool = definition; },
		registerCommand: (_name, definition) => { command = definition; },
		on: (event, handler) => handlers.set(event, handler),
	});
	const ctx = {
		mode: "tui",
		cwd,
		hasUI: true,
		modelRegistry: {
			getAvailable: () => models,
			complete: async (_model, request, requestOptions) => {
				paths.push("complete");
				completions.push(request);
				options.push(requestOptions);
				return respond ? respond(request, requestOptions, completions.length) : { role: "assistant", content: responseContent, usage };
			},
			streamSimple(_model, request, requestOptions) {
				paths.push("streamSimple");
				completions.push(request);
				options.push(requestOptions);
				return { result: async () => respond ? respond(request, requestOptions, completions.length) : { role: "assistant", content: responseContent, usage } };
			},
		},
		sessionManager: { getBranch },
		ui: {
			setStatus() {},
			async select(title, items) {
				dialogs.push({ title, items });
				const response = selection.shift();
				if (typeof response === "number") return items[response];
				if (response !== undefined) assert.ok(items.includes(response));
				return response;
			},
			async input(title) {
				dialogs.push({ title });
				return selection.shift();
			},
			notify: (message) => notifications.push(message),
			async custom(factory, options) {
				const keys = { matches: (input, key) => input === key || getKeybindings().matches(input, key) };
				let result;
				const view = factory({ terminal: { rows }, requestRender() {} }, theme, keys, value => { closed++; result = value; });
				views.push(view);
				interact?.(view, options);
				return result;
			},
		},
	};
	return {
		completions, options, paths, notifications, views, dialogs,
		configEntries: () => getBranch().filter(entry => entry.customType === "advisor-config"),
		entries: getBranch,
		setMessages,
		choose: (...answers) => { selection.push(...answers); return command.handler("", ctx); },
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
		async execute(id, history, args = {}, signal) {
			setMessages(history);
			return tool.execute(id, args, signal, undefined, ctx);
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
		assert.match(text, /configured number of rounds per user message/);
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
	assert.match(duplicate.details.error, /already in progress/);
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
		assert.match(result.details.error, /tool[- ]call/i);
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

test("the settings menu uses the advisor model's effort levels and cancellation is inert", async () => {
	const reasoning = { provider: "test", id: "reasoning", reasoning: true, thinkingLevelMap: { minimal: null, xhigh: "extended" } };
	const s = setup(80, undefined, undefined, { models: [model, reasoning] });
	await s.start();
	await s.choose(); // Escape from the top-level menu.
	await s.choose(0); // Escape from the model picker.
	await s.choose(1); // Escape from limit input.
	await s.choose(1, "1.5");
	assert.match(s.notifications.at(-1), /positive whole number/);
	assert.equal(s.configEntries().length, 0);
	assert.match((await s.prompt()).systemPrompt, /Advisor Tool/);
	assert.match(s.dialogs[0].items[2], /unavailable/);

	await s.choose(0, "test/reasoning");
	await s.command("cache off");
	await s.choose(2, "xhigh");
	assert.deepEqual(s.dialogs.findLast(dialog => dialog.title === "Advisor thinking effort").items, ["provider default", "off", "low", "medium", "high", "xhigh"]);
	const task = [message("Consider the migration")];
	await s.execute("deep", task);
	assert.equal(s.paths.at(-1), "streamSimple");
	assert.equal(s.options.at(-1).reasoning, "xhigh");
	assert.equal(s.options.at(-1).cacheRetention, "none");
	await s.choose(2, "off");
	assert.match((await s.execute("duplicate", task)).details.error, /already consulted/);
	await s.execute("off", [...task, message("Consider the new plan")]);
	assert.equal(s.paths.at(-1), "streamSimple");
	assert.equal(s.options.at(-1).reasoning, undefined);
	await s.choose(2, "provider default");
	await s.execute("default", [...task, message("New plan"), message("Check the plan")]);
	assert.equal(s.paths.at(-1), "complete");
	await s.choose(2, "high");
	await s.choose(0, "test/advisor");
	await s.choose();
	assert.match(s.dialogs.at(-1).items[2], /unavailable/);
	assert.equal(s.configEntries().at(-1).data.thinking, null);
});

test("an explicit context limit bounds the quoted request and preserves the latest task", async () => {
	const s = setup();
	await s.start();
	await s.choose(1, "900");
	s.setTools([{ name: "read", description: "Read file contents" }], ["read", "advisor"]);
	const task = [
		message("stale text ".repeat(1000)),
		message("Review the newest change"),
		{ role: "toolResult", toolName: "read", toolCallId: "read-image", content: [{ type: "image", mimeType: "image/png", data: "base64" }] },
		assistant({ type: "text", text: "Small relevant finding" }, call("limited", "advisor")),
	];
	await s.execute("limited", task);
	const request = s.completions[0];
	assert.ok(estimateTokens(message(request.systemPrompt)) + estimateTokens(request.messages[0]) <= 900);
	await s.show();
	const preview = viewText(s.views[0]);
	assert.match(preview, /Review the newest change/);
	assert.match(preview, /Small relevant finding/);
	assert.match(preview, /Some transcript messages omitted/);
	assert.match(preview, /Read file contents/);
	assert.doesNotMatch(preview, /stale text|read-image|Tool call: advisor/);
	assert.equal(request.messages[0].content.some((block) => block.type === "image"), false);

	const oversized = [...task, message("Task too large ".repeat(1000))];
	assert.match((await s.execute("too-large", oversized)).details.error, /context limit.*too small/);
	assert.equal(s.completions.length, 1);
	await s.choose(1, "full");
	await s.execute("full", oversized);
	assert.match(s.completions[1].messages[0].content[0].text, /stale text/);
	assert.equal(s.completions[1].messages[0].content.some((block) => block.type === "image" && block.data === "base64"), true);
});

test("advisor settings restore from the global default or the active branch snapshot", async () => {
	const reasoning = { provider: "test", id: "reasoning", reasoning: true };
	const registry = { models: [model, reasoning], flag: null };
	const s = setup(80, undefined, undefined, registry);
	await s.start();
	await s.choose(0, "test/reasoning");
	await s.choose(1, "5000");
	await s.choose(2, "medium");
	const configured = s.configEntries();
	const fresh = setup(80, undefined, undefined, registry);
	await fresh.start();
	await fresh.choose();
	assert.deepEqual(fresh.dialogs[0].items.slice(0, 3), [
		"Model: test/reasoning", "Context limit: 5000 estimated input tokens", "Thinking: medium",
	]);

	await s.choose("Turn advisor off"); // A branch that explicitly disables the advisor must stay off.
	const disabled = s.configEntries();
	await fresh.command("test/advisor"); // Override the global default, not the other branch.
	const fork = setup(80, undefined, undefined, { ...registry, entries: disabled });
	await fork.start();
	assert.equal(await fork.prompt(), undefined);
	const resumed = setup(80, undefined, undefined, { ...registry, entries: configured });
	await resumed.navigate();
	await resumed.execute("restored", [message("Review this"), assistant({ type: "text", text: "excess ".repeat(5000) })]);
	assert.equal(resumed.options[0].reasoning, "medium");
	assert.match(resumed.completions[0].messages[0].content[0].text, /Some transcript messages omitted/);
});

const advisorConfig = (data = {}) => ({ type: "custom", customType: "advisor-config", data: { model: "test/advisor", ...data } });
const advisorResult = (id, result) => ({ role: "toolResult", toolName: "advisor", toolCallId: id, ...result });

test("threads preserve their initial prefix, spend failed rounds, and reset on a new user message", async () => {
	const s = setup(80, undefined, undefined, { entries: [advisorConfig()], respond: (_request, _options, index) => {
		if (index === 2) throw new Error("temporary provider failure");
		return assistant({ type: "text", text: `reply ${index}` });
	} });
	await s.start();
	const history = [message("Review this change")];
	const first = await s.execute("opening", history);
	assert.equal(first.details.advice, "reply 1");
	history.push(advisorResult("opening", first));
	assert.match((await s.execute("failed", history, { question: "What could break?" })).details.error, /provider failure/);
	const third = await s.execute("followup", history, { evidence: "The tests passed." });
	assert.equal(third.details.advice, "reply 3");
	assert.deepEqual(s.completions[2].messages.slice(0, 2), [s.completions[0].messages[0], assistant({ type: "text", text: "reply 1" })]);
	assert.match(JSON.stringify(s.completions[2].messages.at(-1)), /The tests passed/);
	assert.match((await s.execute("too-many", history, { question: "Any other risks?" })).details.error, /limit reached/);
	assert.equal(s.completions.length, 3);
	history.push(advisorResult("followup", third));
	await s.start();
	await s.command("history");
	assert.match(viewText(s.views.at(-1)), /3 rounds attempted · 2 completed · 1 failed/);
	assert.match(viewText(s.views.at(-1)), /3 used · 0 remaining/);
	const unrelated = [message("Other branch")];
	s.setMessages(unrelated);
	await s.navigate();
	await s.command("history");
	assert.match(viewText(s.views.at(-1)), /0 rounds attempted/);
	assert.equal((await s.execute("next", [...history, message("New turn")])).details.advice, "reply 4");
});

test("advisor tool flags can be toggled repeatedly with Space in one settings view", async () => {
	const entries = [advisorConfig()];
	const s = setup(80, undefined, undefined, { entries, interact: (view, options) => {
		assert.ok(!options.overlay);
		assert.match(viewText(view), /^─+[\s\S]*Advisor tools/);
		assert.match(viewText(view), /Space Toggle/);
		assert.match(viewText(view), /Enter Save\s+Esc Cancel/);
		assert.ok(view.render(28).every(line => visibleWidth(line) <= 28));
		view.handleInput(" ");
		assert.match(viewText(view), /\[✓\] Read files/);
		view.handleInput("\x1b[B"); // Down
		view.handleInput(" ");
		assert.match(viewText(view), /\[✓\] List directories/);
		assert.equal(s.closed(), 0);
		view.handleInput("\r"); // Enter saves and closes.
	} });
	await s.start();
	await s.choose("Advisor tools: 0 enabled");
	assert.equal(s.views.length, 1);
	assert.equal(s.closed(), 1);
	assert.deepEqual(s.configEntries().at(-1).data.tools, ["read_file", "list_directory"]);
});

test("canceling the advisor checklist discards draft permissions including mouse toggles", async () => {
	const s = setup(80, undefined, undefined, { entries: [advisorConfig({ tools: ["read_file"] })], interact: view => {
		const y = view.render(120).findIndex(line => line.includes("Search text"));
		view.handleMouse({ type: "press", button: "left", y, width: 120 });
		view.handleMouse({ type: "click", button: "left", y, width: 120 });
		assert.match(viewText(view), /\[✓\] Search text/);
		view.handleInput("\x1b");
	} });
	await s.start();
	await s.choose("Advisor tools: 1 enabled");
	assert.equal(s.closed(), 1);
	assert.equal(s.configEntries().length, 1);
	await s.execute("review", [message("Check the plan")]);
	assert.deepEqual(s.completions[0].tools.map(tool => tool.name), ["read_file"]);
});

test("auto validates the opening mode and never attaches transcript to a briefing", async () => {
	const s = setup(80, undefined, undefined, { entries: [advisorConfig({ contextMode: "auto" })] });
	await s.start();
	const history = [message("Excluded private transcript")];
	assert.match((await s.execute("no-mode", history)).details.error, /explicit/);
	assert.match((await s.execute("no-brief", history, { mode: "briefing" })).details.error, /requires/);
	await s.execute("brief", history, { mode: "briefing", briefing: { task: "Check X", questions: ["Does X work?"], evidence: "Test output", hypotheses: "Possible race" } });
	assert.doesNotMatch(JSON.stringify(s.completions[0]), /Excluded private transcript/);
	assert.match(JSON.stringify(s.completions[0]), /Does X work.*Test output.*Possible race/);
	assert.match((await s.execute("switch", history, { mode: "transcript", question: "Switch?" })).details.error, /cannot change/);
	await s.execute("follow", history, { question: "What else?" });
	assert.equal(s.completions.length, 2);
	assert.equal(s.completions[1].messages[0], s.completions[0].messages[0]);
	await s.choose(3);
	const picker = s.views.at(-1);
	assert.match(viewText(picker), /can reduce prompt-cache reuse/);
	picker.handleInput("\x1b[B");
	assert.doesNotMatch(viewText(picker), /can reduce prompt-cache reuse/);
	const autoRow = picker.render(120).findIndex(line => /\bAuto\b/.test(line));
	picker.handleMouse({ type: "move", y: autoRow });
	assert.match(viewText(picker), /can reduce prompt-cache reuse/);
});

test("advisor settings reopens after model, context and tool edits or cancellation", async () => {
	const other = { provider: "test", id: "other" };
	const s = setup(80, undefined, undefined, { models: [model, other], entries: [advisorConfig()], interact: (view, options) => {
		assert.equal(options?.overlay, undefined);
		const text = viewText(view);
		if (text.includes("Advisor context mode")) view.handleInput("\x1b[B");
		else if (text.includes("Advisor tools")) view.handleInput(" ");
		else return;
		view.handleInput("\r");
	} });
	await s.start();
	await s.choose(0, "test/other", 3, 6, 1); // Cancel the last input, then dismiss the parent.
	const parents = s.dialogs.filter(dialog => dialog.title === "Advisor settings");
	assert.equal(parents.length, 5);
	assert.ok(parents[1].items.includes("Model: test/other"));
	assert.ok(parents[2].items.includes("Context mode: briefing"));
	assert.ok(parents[3].items.includes("Advisor tools: 1 enabled"));
	assert.deepEqual(parents[4].items, parents[3].items);
	assert.equal(s.configEntries().length, 4);
});

test("advisor request and history viewers are inline and return to the editor", async () => {
	const s = setup(80, undefined, undefined, { entries: [advisorConfig()], interact: (view, options) => {
		assert.equal(options?.overlay, undefined);
		assert.match(viewText(view), /^─+[\s\S]*Advisor (?:request|history)/);
		view.handleInput("\x1b");
	} });
	await s.start();
	await s.execute("inline-request", [message("Review a plan")]);
	await s.show();
	await s.command("history");
	assert.equal(s.closed(), 2);
	assert.equal(s.dialogs.length, 0);
});

test("advisor tool batches are bounded and only aggregate usage and advice persist", async (t) => {
	const cwd = await mkdtemp(join(tmpdir(), "advisor-round-tools-"));
	t.after(() => rm(cwd, { recursive: true, force: true }));
	await writeFile(join(cwd, "a.txt"), "PRIVATE_NESTED_TOOL_EVIDENCE\n");
	const usage = { input: 12, output: 4, cacheRead: 3, cacheWrite: 2, totalTokens: 21, cost: { total: 0.01 } };
	const s = setup(80, undefined, undefined, { cwd, entries: [advisorConfig({ tools: ["read_file"], maxToolAttempts: 2 })],
		respond: (_request, _options, i) => ({ ...assistant(...(i === 1 ? [call("disallowed", "bash"), call("read", "read_file", { path: "a.txt" }), call("over", "read_file", { path: "a.txt" })] : [{ type: "text", text: "Review passed" }])), usage }),
	});
	await s.start();
	const history = [message("Review the file")];
	const result = await s.execute("review", history);
	assert.equal(result.details.advice, "Review passed");
	assert.equal(result.usage.input, 24);
	assert.equal(result.usage.cacheRead, 6);
	assert.equal(result.usage.cost.total, 0.02);
	assert.deepEqual(s.completions[0].tools.map(tool => tool.name), ["read_file"]);
	assert.equal(s.completions[1].tools, undefined);
	const nested = s.completions[1].messages.filter(item => item.role === "toolResult");
	assert.equal(nested.length, 3);
	assert.match(nested[0].content[0].text, /not enabled/);
	assert.match(nested[1].content[0].text, /PRIVATE_NESTED_TOOL_EVIDENCE/);
	assert.match(nested[2].content[0].text, /exhausted/);
	s.setMessages([...history, advisorResult("review", result)]);
	await s.command("history");
	assert.match(viewText(s.views.at(-1)), /Recorded advisor tool attempts: 2/);
	assert.match(viewText(s.views.at(-1)), /Review passed/);
	assert.doesNotMatch(JSON.stringify(s.entries()), /PRIVATE_NESTED_TOOL_EVIDENCE/);
	assert.equal(s.completions.length, 2);
});

test("navigation interrupts a reserved round without attaching late advice", async () => {
	let resolve;
	const s = setup(80, undefined, undefined, { entries: [advisorConfig()], respond: () => new Promise(done => { resolve = done; }) });
	await s.start();
	const history = [message("Review my edits")];
	const inflight = s.execute("started", history);
	await s.navigate();
	assert.equal(s.options[0].signal.aborted, true);
	resolve(assistant({ type: "text", text: "late advice" }));
	assert.match((await inflight).details.error, /interrupted/);
	assert.match((await s.execute("retry", history, { question: "Continue?" })).details.error, /no longer live/);
	await s.command("history");
	assert.match(viewText(s.views.at(-1)), /1 interrupted/);
	assert.match(viewText(s.views.at(-1)), /1 used · 2 remaining/);
	assert.doesNotMatch(viewText(s.views.at(-1)), /late advice/);
});

test("cancellation counts against a configured one-round limit and preserves measured usage", async () => {
	const usage = { input: 12, cacheRead: 4, cacheWrite: 0, output: 2, totalTokens: 18, cost: { total: 0.001 } };
	let resolve;
	const s = setup(80, undefined, undefined, { entries: [advisorConfig({ maxRounds: 1 })], respond: () => new Promise(done => { resolve = done; }) });
	await s.start();
	const controller = new AbortController();
	const history = [message("Check a decision")];
	const running = s.execute("canceled", history, {}, controller.signal);
	controller.abort();
	resolve({ ...assistant(), usage, stopReason: "aborted" });
	const failed = await running;
	assert.equal(failed.isError, true);
	assert.equal(failed.usage, usage);
	assert.match((await s.execute("too-late", history, { question: "Try again?" })).details.error, /limit reached/);
	assert.equal(s.completions.length, 1);
	await s.command("history");
	assert.match(viewText(s.views.at(-1)), /1 canceled/);
});
