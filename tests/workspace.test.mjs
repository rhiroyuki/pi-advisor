import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { executeWorkspaceTool } from "../lib/workspace.ts";

async function fixture(t) {
	const base = await mkdtemp(join(tmpdir(), "advisor-workspace-"));
	t.after(() => rm(base, { recursive: true, force: true }));
	const root = join(base, "repo");
	await mkdir(root);
	const git = (...args) => execFileSync("git", ["-C", root, "-c", "user.name=Unit Test", "-c", "user.email=test@example.com", ...args]);
	git("init", "-q");
	const write = (file, data) => writeFile(join(root, file), data);
	return { base, root, git, write, run: (name, args) => executeWorkspaceTool(root, name, args) };
}

test("search supports literal, regex, directory, glob, and files-only modes", async t => {
	const { root, write, run } = await fixture(t);
	await mkdir(join(root, "src"));
	await write("src/a.txt", "other\nNe.Edle\nneedle\n");
	await write("src/b.md", "Ne.Edle\n");
	await write("outside.txt", "Ne.Edle\n");
	assert.match(await run("search_text", { query: "ne.edle", ignoreCase: true, path: "src", glob: "**/*.txt" }), /^src\/a\.txt:2:Ne\.Edle\n$/);
	assert.equal(await run("search_text", { query: "^Ne.Edle$", regex: true, path: "src", filesOnly: true }), "src/a.txt\nsrc/b.md\n");
	assert.match(await run("read_file", { path: "src/a.txt", startLine: 2, endLine: 2 }), /^Ne\.Edle$/);
	await assert.rejects(run("search_text", { query: "[", regex: true }), /Invalid search/);
});

test("workspace operations exclude ignored tracked files, secrets, internal paths, and symlinks", async t => {
	const { base, root, git, write, run } = await fixture(t);
	await write("allowed.txt", "old visible\n");
	await write("ignored.txt", "old ignored\n");
	await write(".env", "old secret\n");
	git("add", "--", "allowed.txt", "ignored.txt", ".env");
	git("commit", "-qm", "baseline");
	await write(".gitignore", "ignored.txt\n");
	await write("allowed.txt", "new needle visible\n");
	await write("ignored.txt", "needle ignored\n");
	await write(".env", "needle secret\n");
	await write("untracked.txt", "needle untracked\n");
	const excludes = join(base, "excludes");
	await writeFile(excludes, "also-ignored.txt\n");
	git("config", "core.excludesFile", excludes);
	await write("also-ignored.txt", "needle ignored by configured excludes\n");
	await writeFile(join(base, "outside.txt"), "needle outside\n");
	await symlink(join(base, "outside.txt"), join(root, "link.txt"));
	for (const path of ["ignored.txt", "also-ignored.txt", ".env", ".git/config", "link.txt", "../outside.txt"]) await assert.rejects(run("read_file", { path }));
	for (const [tool, args] of [["list_directory", {}], ["search_text", { query: "needle" }], ["git_status", {}], ["git_diff", {}]]) {
		const result = await run(tool, args);
		assert.match(result, /allowed.txt/);
		assert.doesNotMatch(result, /ignored.txt|\.env|link.txt|outside.txt|needle (?:secret|ignored|outside)/);
	}
	assert.match(await run("search_text", { query: "needle" }), /untracked.txt/);
	git("mv", "allowed.txt", ".env.local");
	assert.doesNotMatch(await run("git_status", {}), /allowed.txt|\.env/);
	assert.doesNotMatch(await run("git_diff", { staged: true }), /allowed.txt|\.env|old visible/);
});

test("Git helpers cannot run through status or diff", async t => {
	const { base, git, write, run } = await fixture(t);
	const sideEffect = join(base, "helper-ran");
	await write("a.txt", "old\n");
	git("add", "a.txt");
	git("commit", "-qm", "baseline");
	await write("a.txt", "new\n");
	git("config", "diff.external", `touch ${sideEffect}`);
	git("config", "core.fsmonitor", `touch ${sideEffect}`);
	assert.match(await run("git_diff", {}), /\+new/);
	git("config", "--unset", "core.fsmonitor");
	await write(".gitattributes", "*.txt filter=unsafe\n");
	git("config", "filter.unsafe.clean", `touch ${sideEffect}`);
	await assert.rejects(run("git_status", {}), /cannot safely evaluate/);
	await assert.rejects(run("git_diff", {}), /cannot safely evaluate/);
	await assert.rejects(stat(sideEffect), { code: "ENOENT" });
});

test("Git tools scope results to the current subdirectory", async t => {
	const { root, git, write } = await fixture(t);
	await mkdir(join(root, "inner"));
	await write("outer.txt", "old outer\n");
	await write("inner/allowed.txt", "old inner\n");
	git("add", ".");
	git("commit", "-qm", "baseline");
	await write("outer.txt", "new outer\n");
	await write("inner/allowed.txt", "new inner\n");
	for (const name of ["git_status", "git_diff"]) {
		const result = await executeWorkspaceTool(join(root, "inner"), name, {});
		assert.match(result, /allowed.txt/);
		assert.doesNotMatch(result, /outer/);
	}
});
