import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join, matchesGlob, relative, resolve, sep } from "node:path";
import { Worker } from "node:worker_threads";
import { Type, type TProperties } from "typebox";
import { Value } from "typebox/value";

const OUTPUT = 24_000;
const FILE_SIZE = 128_000;
const MAX_ENTRIES = 500;
const DEADLINE = 4_000;
const path = Type.String({ maxLength: 1024 });
const line = Type.Integer({ minimum: 1, maximum: 128_000 });
const schema = <T extends TProperties>(properties: T) =>
	Type.Object(properties, { additionalProperties: false });

export const workspaceTools = [
	{ name: "read_file", description: "Read workspace text, optionally by inclusive line range", parameters: schema({ path, startLine: Type.Optional(line), endLine: Type.Optional(line) }) },
	{ name: "list_directory", description: "List eligible immediate entries in a workspace directory", parameters: schema({ path: Type.Optional(path) }) },
	{ name: "search_text", description: "Search workspace files; literal by default, with optional regex, glob, and files-only results", parameters: schema({ query: Type.String({ minLength: 1, maxLength: 512 }), path: Type.Optional(path), glob: Type.Optional(path), regex: Type.Optional(Type.Boolean()), ignoreCase: Type.Optional(Type.Boolean()), filesOnly: Type.Optional(Type.Boolean()) }) },
	{ name: "git_status", description: "Show workspace-scoped Git status", parameters: schema({}) },
	{ name: "git_diff", description: "Show scoped staged or unstaged Git diffs", parameters: schema({ path: Type.Optional(path), staged: Type.Optional(Type.Boolean()) }) },
] as const;
export type WorkspaceToolName = typeof workspaceTools[number]["name"];

export function allowedTools(value: unknown): WorkspaceToolName[] {
	return workspaceTools.map(tool => tool.name).filter(name => Array.isArray(value) && value.includes(name));
}

function denied(pathname: string): boolean {
	return pathname.split("/").some(part => /^(?:\.git|\.env(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|.*\.(?:pem|key|p12|pfx))$/i.test(part));
}

function normalize(name = "."): string {
	if (isAbsolute(name) || /[\\:\x00-\x1f\x7f]/.test(name) || name.split("/").includes("..")) throw new Error("Invalid workspace-relative path.");
	return name.split("/").filter(part => part !== "." && part !== "").join("/") || ".";
}

function trim(text: string, cap = OUTPUT): string {
	return text.length > cap ? `${text.slice(0, cap)}\n[Output truncated]` : text;
}

// Never consult external Git configuration, inherited Git overrides, or credential helpers.
const gitEnvironment = () => ({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
	GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0",
	GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" });

function git(cwd: string, args: string[], signal: AbortSignal, input?: string, codes = [0], readIgnoreConfig = false): Promise<string> {
	return new Promise((yes, no) => {
		const env: Record<string, string | undefined> = gitEnvironment();
		// Only a config query (not a worktree command) may read the user's Git settings.
		if (readIgnoreConfig) {
			delete env.GIT_CONFIG_GLOBAL;
			delete env.GIT_CONFIG_NOSYSTEM;
		}
		const child = spawn("git", ["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "protocol.allow=never", ...args], {
			cwd, env, signal, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
		});
		const buffers: Buffer[] = [];
		let length = 0;
		child.on("error", () => no(new Error("Git unavailable or canceled.")));
		child.stdin.on("error", () => {});
		child.stdout.on("data", (chunk: Buffer) => {
			length += chunk.length;
			if (length > 512_000) { child.kill("SIGKILL"); no(new Error("Git output exceeded its safety limit.")); }
			else buffers.push(chunk);
		});
		child.on("close", code => codes.includes(code ?? -1)
			? yes(Buffer.concat(buffers).toString("utf8")) : no(new Error("Git operation failed or was canceled.")));
		child.stdin.end(input);
	});
}

async function checkGit(root: string, signal: AbortSignal): Promise<{ ignoreOptions: string[] } | undefined> {
	// Discover a worktree before invoking Git; standalone workspaces need no Git binary.
	for (let dir = root;;) {
		signal.throwIfAborted();
		const dotGit = await lstat(join(dir, ".git")).catch(error => {
			if (error.code === "ENOENT") return undefined;
			throw error;
		});
		if (dotGit) {
			if (!dotGit.isFile() && !dotGit.isDirectory()) throw new Error("Cannot verify repository location.");
			break;
		}
		const parent = resolve(dir, "..");
		if (parent === dir) return undefined;
		dir = parent;
	}
	// Do not use normal Git operations until we have ruled out local config that can load helpers.
	const config = await git(root, ["config", "--local", "--no-includes", "--null", "--name-only", "--list"], signal);
	if (config.split("\0").some(key => /^(?:include(?:if)?\.|filter\.|extensions\.(?:worktreeconfig|partialclone)$|remote\..*\.promisor$|core\.(?:worktree|attributesfile)$)/i.test(key))) {
		throw new Error("Repository uses Git configuration that advisor tools cannot safely evaluate.");
	}
	const ignore = await git(root, ["config", "--includes", "--null", "--path", "--get", "core.excludesFile"], signal, undefined, [0, 1], true);
	return { ignoreOptions: ignore ? ["-c", `core.excludesFile=${ignore.slice(0, -1)}`] : [] };
}

async function namesIn(root: string, dir: string, recursive: boolean, signal: AbortSignal): Promise<{ paths: string[]; truncated: boolean }> {
	const paths: string[] = [];
	const pending = [dir];
	let visited = 0;
	while (pending.length) {
		signal.throwIfAborted();
		const current = pending.pop()!;
		const expected = await safeStat(root, current);
		if (!expected?.isDirectory()) continue;
		const pathname = join(root, current);
		const handle = process.platform === "linux" ? await open(pathname, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW) : undefined;
		try {
			const source = handle ? `/proc/self/fd/${handle.fd}` : pathname;
			const actual = handle ? await handle.stat() : await lstat(pathname);
			if (actual.ino !== expected.ino || actual.dev !== expected.dev || await realpath(source) !== pathname) continue;
			for await (const entry of await opendir(source)) {
				signal.throwIfAborted();
				if (++visited > MAX_ENTRIES) return { paths, truncated: true };
				const name = current === "." ? entry.name : `${current}/${entry.name}`;
				if (denied(name) || /[\\:\x00-\x1f\x7f\ufffd]/.test(name)) continue;
				if (entry.isDirectory() && recursive) pending.push(name);
				else if (entry.isFile() || entry.isDirectory()) paths.push(name);
			}
		} finally { await handle?.close(); }
	}
	return { paths, truncated: false };
}

async function safeStat(root: string, name: string) {
	if (denied(name)) return;
	let current = root;
	let stat = await lstat(root);
	for (const part of name === "." ? [] : name.split("/")) {
		if (!stat.isDirectory() || stat.isSymbolicLink()) return;
		current = join(current, part);
		const next = await lstat(current).catch(error => {
			if (error.code === "ENOENT") return undefined;
			throw error;
		});
		if (!next || next.isSymbolicLink()) return;
		stat = next;
	}
	if (stat.isDirectory() || stat.isFile()) return stat;
}

async function readText(root: string, name: string, signal: AbortSignal): Promise<string | undefined> {
	const before = await safeStat(root, name);
	if (!before?.isFile() || before.size > FILE_SIZE) return undefined;
	const pathname = join(root, name);
	const file = await open(pathname, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		signal.throwIfAborted();
		const stat = await file.stat();
		if (!stat.isFile() || stat.ino !== before.ino || stat.dev !== before.dev || await realpath(pathname) !== pathname) return undefined;
		if (process.platform === "linux" && await realpath(`/proc/self/fd/${file.fd}`) !== pathname) return undefined;
		const buffer = Buffer.alloc(FILE_SIZE + 1);
		let bytesRead = 0;
		while (bytesRead < buffer.length) {
			signal.throwIfAborted();
			const next = await file.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
			if (!next.bytesRead) break;
			bytesRead += next.bytesRead;
		}
		const text = buffer.subarray(0, bytesRead);
		if (bytesRead > FILE_SIZE || text.includes(0)) return undefined;
		return new TextDecoder("utf-8", { fatal: true }).decode(text);
	} finally { await file.close(); }
}

async function withoutIgnored(root: string, paths: string[], worktree: Awaited<ReturnType<typeof checkGit>>, signal: AbortSignal) {
	if (!paths.length) return paths;
	if (!worktree) {
		// Git ignore rules apply only in a Git worktree. Refuse standalone ignore rule files rather than silently ignoring them.
		for (const dir of new Set([".", ...paths.flatMap(path => path.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/")))])) {
			if (await safeStat(root, join(dir, ".gitignore"))) throw new Error("Cannot safely apply standalone Git ignore rules.");
		}
		return paths;
	}
	const input = paths.map(name => name === "." ? "./" : name).join("\0") + "\0";
	const excluded = new Set((await git(root, [...worktree.ignoreOptions, "check-ignore", "--no-index", "-z", "--stdin"], signal, input, [0, 1])).split("\0"));
	return paths.filter(name => !excluded.has(name === "." ? "./" : name));
}

async function search(files: [string, string][], args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
	return new Promise((yes, no) => {
		// Regex under model control never runs on the Pi event loop.
		const source = `const { workerData: { files, args, cap }, parentPort } = require('node:worker_threads');
			try {
				const regex = args.regex ? new RegExp(args.query, args.ignoreCase ? 'i' : '') : undefined;
				const query = args.ignoreCase ? args.query.toLowerCase() : args.query;
				let output = '';
				outer: for (const [path, text] of files) {
					const lines = text.split(/\\r?\\n/);
					for (let i = 0; i < lines.length; i++) {
						const line = lines[i];
						if (!(regex ? regex.test(line) : (args.ignoreCase ? line.toLowerCase() : line).includes(query))) continue;
						output += (args.filesOnly ? path : path + ':' + (i+1) + ':' + line.slice(0, 1000) + (line.length > 1000 ? ' [line truncated]' : '')) + '\\n';
						if (output.length > cap) break outer;
						if (args.filesOnly) break;
					}
				}
				parentPort.postMessage({ output });
			} catch { parentPort.postMessage({ error: true }); }`;
		signal.throwIfAborted();
		const worker = new Worker(source, { eval: true, workerData: { files, args, cap: OUTPUT }, resourceLimits: { maxOldGenerationSizeMb: 64 } });
		const stop = () => { void worker.terminate(); no(new Error("Search canceled or exceeded its time limit.")); };
		signal.addEventListener("abort", stop, { once: true });
		if (signal.aborted) stop();
		worker.once("exit", () => { signal.removeEventListener("abort", stop); no(new Error("Search worker exited.")); });
		worker.once("error", () => no(new Error("Search failed.")));
		worker.once("message", result => result.error ? no(new Error("Invalid search pattern.")) : yes(trim(result.output || "No matches.")));
	});
}

export async function executeWorkspaceTool(cwd: string, name: string, arguments_: unknown, cancel?: AbortSignal): Promise<string> {
	const tool = workspaceTools.find(tool => tool.name === name);
	if (!tool || !Value.Check(tool.parameters, arguments_)) throw new Error("Invalid workspace tool arguments.");
	const args = arguments_ as Record<string, unknown>;
	const signal = cancel ? AbortSignal.any([cancel, AbortSignal.timeout(DEADLINE)]) : AbortSignal.timeout(DEADLINE);
	const root = await realpath(cwd);
	const requested = normalize(args.path as string | undefined);
	if (denied(requested)) throw new Error("Path is excluded from advisor access.");
	const worktree = await checkGit(root, signal);
	if (!(await withoutIgnored(root, [requested], worktree, signal)).length) throw new Error("Path is excluded from advisor access.");
	if (name === "read_file") {
		const text = await readText(root, requested, signal);
		if (text === undefined) throw new Error("File unavailable, too large, or not safe text.");
		const start = (args.startLine as number | undefined) ?? 1;
		const end = args.endLine as number | undefined;
		if (end !== undefined && end < start) throw new Error("End line precedes start line.");
		return trim(text.split("\n").slice(start - 1, end).join("\n"));
	}
	if (name === "list_directory" || name === "search_text") {
		const stat = await safeStat(root, requested);
		if (!stat || (name === "list_directory" && !stat.isDirectory())) throw new Error("Requested workspace path is unavailable.");
		const { paths, truncated } = stat.isFile() ? { paths: [requested], truncated: false } : await namesIn(root, requested, name === "search_text", signal);
		const eligible = (await withoutIgnored(root, paths, worktree, signal)).sort();
		const note = truncated ? "\n[Workspace scan truncated]" : "";
		if (name === "list_directory") return trim((eligible.join("\n") || "No eligible entries.") + note);
		const files: [string, string][] = [];
		let bytes = 0;
		let limited = false;
		for (const path of eligible) {
			signal.throwIfAborted();
			if (typeof args.glob === "string" && !matchesGlob(path, args.glob)) continue;
			const text = await readText(root, path, signal).catch(error => {
				if (error instanceof TypeError) return undefined; // non-UTF-8 text
				throw error;
			});
			if (text === undefined) { limited = true; continue; }
			if ((bytes += text.length) > 2_000_000) { limited = true; break; }
			files.push([path, text]);
		}
		return await search(files, args, signal) + note + (limited ? "\n[Some files skipped due to size or type limits]" : "");
	}
	if (!worktree) throw new Error("Not a Git workspace.");
	const top = await realpath((await git(root, ["rev-parse", "--show-toplevel"], signal)).trimEnd());
	const prefix = relative(top, root).split(sep).join("/");
	if (prefix === ".." || prefix.startsWith("../") || isAbsolute(prefix)) throw new Error("Cannot scope Git to the workspace.");
	const status = (await git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=all", "--renames"], signal)).split("\0");
	const items: { state: string; paths: string[] }[] = [];
	const local = (path: string) => {
		if (prefix && !path.startsWith(`${prefix}/`)) return undefined;
		const name = prefix ? path.slice(prefix.length + 1) : path;
		if (name.includes("\ufffd")) return undefined;
		try { return denied(name) ? undefined : normalize(name); } catch { return undefined; }
	};
	for (let i = 0; i < status.length && status[i]; i++) {
		const state = status[i].slice(0, 2);
		const paths = [local(status[i].slice(3))];
		if (/[RC]/.test(state)) paths.push(local(status[++i] ?? ""));
		if (paths.every((path): path is string => path !== undefined && path !== ".")) items.push({ state, paths });
	}
	const reviewed = new Set(await withoutIgnored(root, [...new Set(items.flatMap(item => item.paths))], worktree, signal));
	for (const name of reviewed) {
		// Deleted paths have no final file to inspect; reject symlink ancestors and symlink entries.
		let current = root;
		for (const part of name.split("/")) {
			current = join(current, part);
			const stat = await lstat(current).catch(error => { if (error.code === "ENOENT") return undefined; throw error; });
			if (!stat) break;
			if (!stat.isDirectory() && !stat.isFile()) { reviewed.delete(name); break; }
		}
	}
	const allowed = items.filter(item => item.paths.every(name => reviewed.has(name)));
	if (name === "git_status") return trim(allowed.map(({ state, paths }) => `${state} ${paths.slice().reverse().join(" -> ")}`).join("\n") || "No eligible changes.");
	const staged = args.staged === true;
	const selected = [...new Set(allowed.filter(item => item.state !== "??" && item.state[staged ? 0 : 1] !== " " && item.paths.some(name => requested === "." || name === requested || name.startsWith(`${requested}/`))).flatMap(item => item.paths))];
	if (!selected.length) return "No eligible changes.";
	// Prefilter exact paths and avoid reading old symlink targets or Git links as diff content.
	const options = ["--literal-pathspecs", "diff", ...(staged ? ["--cached"] : []), "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--no-renames", "--no-color"];
	const raw = (await git(root, [...options, "--raw", "-z", "--relative", "--", ...selected], signal)).split("\0");
	const safe: string[] = [];
	for (let i = 0; i + 1 < raw.length; i += 2) {
		if (/^:(?:100[67][0-7]{2}|000000) (?:100[67][0-7]{2}|000000) /.test(raw[i]) && selected.includes(raw[i + 1])) safe.push(raw[i + 1]);
	}
	return safe.length ? trim(await git(root, [...options, "--relative", "--", ...safe], signal) || "No eligible changes.") : "No eligible changes.";
}
