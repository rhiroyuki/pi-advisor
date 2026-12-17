# Working on pi-advisor

## Project layout

- `extensions/advisor.ts` is the Pi extension entry point. It owns `/advisor`, thread lifecycle, initial request construction, caching, and TUI rendering.
- `lib/round.ts` runs the bounded reviewer loop, `lib/workspace.ts` owns workspace permissions and tools, and `lib/history.ts` reads branch history.
- `tests/advisor-request.test.mjs` tests the extension with a mock Pi host and model registry; `tests/workspace.test.mjs` exercises workspace boundaries and tool behavior.
- `README.md` documents user-facing behavior. Keep examples provider-neutral and update them when commands or defaults change.

## Advisor behavior to preserve

- Encourage proactive consultation before major changes or substantial implementations when advice could materially improve the plan. Requests and substantive reviews also qualify, but routine work does not. Enforce the configured per-user-message round cap including failed provider attempts. Never retry automatically or resume a lost live thread.
- Transcript mode quotes compaction-aware branch evidence, omitting main-agent thinking, signatures, and the pending call. Briefing mode does not attach the transcript. Hold the context mode and initial prefix stable for follow-ups.
- Executor tools are reference text only. Advisor tools are separately opt-in, bounded, read-only, and workspace-scoped. Do not expose a generic command runner or route advisor tool calls through Pi's executor.
- Keep up to eight request previews in memory, cleared on session or branch changes. Persist compact round metadata in the Pi session, not assembled requests, private reviewer messages, or raw nested tool results. Ordinary main-agent tool arguments and returned advice are already persisted by Pi.
- Request short caching by default. Keep the advisor’s session ID separate from the executor’s, preserve the stable transcript prefix, and release only the advisor’s resources on reset. Respect `/advisor cache off`. Report measured cache reads separately from estimated cost.

## Validation

Use a Node.js version with native TypeScript support (tested with Node 25). With the peer dependencies from `package.json` available, run from the repository root:

```sh
node --test
git diff --check
```

If there is no local `node_modules`, you can temporarily use an installed Pi release’s dependencies. Set `PI_NODE_MODULES` to that release’s absolute `node_modules` path, then run on Linux:

```sh
(
  set -eu
  test -d "${PI_NODE_MODULES:?}/@earendil-works/pi-coding-agent"
  ln -sT "$PI_NODE_MODULES" node_modules
  trap 'unlink node_modules' EXIT
  node --test
  git diff --check
)
```

Keep tests offline. Do not make paid test calls, change global Pi configuration, or modify the local `.pi/` directory without explicit approval. For manual TUI checks, reload the extension with `/reload`; viewing a request does not contact the provider.
