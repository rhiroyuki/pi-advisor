# Working on pi-advisor

## Project layout

- `extensions/advisor.ts` is the Pi extension entry point. It owns `/advisor`, the tool, request construction, caching, and TUI rendering.
- `tests/advisor-request.test.mjs` exercises the extension with a mock Pi host and model registry. Add regression tests here when changing behavior.
- `README.md` documents user-facing behavior. Keep examples provider-neutral and update them when commands or defaults change.

## Advisor behavior to preserve

- Encourage proactive consultation before major changes or substantial implementations when advice could materially improve the plan. No explicit request is needed; requests and substantive reviews also qualify, but routine work does not. Enforce at most one provider attempt per user message, including failures and concurrent calls. Never retry automatically.
- Send the current branch’s compaction-aware transcript as quoted evidence. Omit private thinking, signatures, and the pending advisor call. Active executor tools are reference text only; never expose callable tools or execute an advisor’s tool requests.
- Keep request previews in memory only, limited to eight and cleared on session or branch changes. Do not put preview data in tool results, session history, or HTML exports.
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
