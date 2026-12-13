# pi-advisor

Bring the **advisor pattern** from popular agentic coding harnesses to Pi: a
stronger reviewer model that the working agent consults mid-task through a
parameterless `advisor` tool.

## The advisor pattern

Harnesses that ship this feature work roughly like this:

- **Selection** — a `--advisor <model>` CLI flag and an `/advisor` slash
  command store the advisor model as a setting.
- **Pairing check** — model capability tiers gate the choice: the advisor
  should be at least as capable as the base model, otherwise the harness
  skips or warns about it.
- **Execution** — when enabled, the session gets an `advisor` tool that
  takes **no parameters**. In harnesses with server-side support, the API
  forwards the *entire conversation* to the advisor model and returns its
  advice as the tool result.
- **Prompt injection** — while the tool is available, an `# Advisor Tool`
  instructions block is appended to the system prompt telling the model when
  to consult the advisor (before substantive work, when stuck, before
  declaring done, to reconcile conflicting evidence).

## How this package replicates it (client-side)

Pi has no server-side advisor, so the package implements the same behavior
with a custom tool:

| Reference harnesses | pi-advisor |
|---|---|
| `--advisor <model>` flag | `pi --advisor <model>` flag (registered via `pi.registerFlag`) |
| `/advisor` command | `/advisor [model|off]` with an interactive model picker |
| Advisor stored in settings | `~/.pi/agent/advisor.json` (global default) + per-session entry (resumed sessions keep their advisor) |
| `advisor` tool attached to requests | Registered parameterless `advisor` tool, active only when a model is configured |
| API forwards full conversation | Tool forwards the compaction-aware current-branch conversation via `ctx.modelRegistry.complete()` |
| Capability-rank pairing check | Warns when advisor == current main model (Pi has no rank catalog) |
| `# Advisor Tool` system prompt block | Same instructions appended in `before_agent_start` while the tool is active |
| Advisor result blocks in transcript | Advice returned as tool result with nested usage accounting and a custom TUI renderer |

One Pi-specific wrinkle handled: the in-flight `advisor` tool call is stripped
from the forwarded history, because Pi synthesizes a "No result provided"
error result for dangling tool calls and the advisor would otherwise see its
own pending call.

## Usage

```bash
# try it for one session
pi -e ./pi-advisor --advisor openai/gpt-5.2

# or install persistently
pi install ./pi-advisor          # or npm:/git: sources
pi install ./pi-advisor --local  # project scope
```

Then in a session:

- `/advisor` — open the model picker (TUI), or
- `/advisor provider/model-id` — set directly, or
- `/advisor off` — disable.

The footer shows `advisor: <provider/model>` while enabled. The agent can now
call `advisor()` at any point; advice comes back as the tool result.

## Notes

- The advisor call sends the conversation as a plain completion (no tools),
  so the advisor model should be one your Pi has auth for in
  `ctx.modelRegistry.getAvailable()`.
- Model ids match `provider/modelId`, a bare model id, or a case-insensitive
  substring — the same "alias or full ID" spirit as the harness flag.
- Best results when the advisor is a genuinely stronger model than the main
  one (e.g. main model = a small local model, advisor = a frontier model).