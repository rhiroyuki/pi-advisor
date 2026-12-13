# pi-advisor

Bring the **advisor pattern** from popular agentic coding harnesses to Pi: a
stronger reviewer model that the working agent consults mid-task through a
parameterless `advisor` tool.

## Install in Pi

With the [Pi CLI](https://pi.dev/) installed, run **one** of these commands
in your terminal. No separate `npm install` or build step is needed.

**From npm** (latest release):

```bash
pi install npm:@rhiroyuki/pi-advisor
```

Keep the `@rhiroyuki/` scope. The unscoped `pi-advisor` package is a different
extension.

**From GitHub** (latest source):

```bash
pi install git:github.com/rhiroyuki/pi-advisor
```

Pi installs packages for your user account by default. To install only for the
current project, append `--local` to the install command. To try the extension
for one session without adding it to your Pi settings, run:

```bash
pi -e git:github.com/rhiroyuki/pi-advisor
```

### Enable the advisor

1. Start `pi`, or run `/reload` inside an existing Pi session.
2. Type `/advisor` in Pi, select **Model**, and choose a reviewer you already
   have access to, ideally stronger than your main model.
3. Check the footer for `advisor: <provider/model>`. This confirms the advisor
   is enabled without making a paid consultation.

To disable consultations without uninstalling the extension, run `/advisor off`.

**Privacy:** Each consultation sends all or part of the current branch’s
conversation to the selected advisor provider, which may differ from your main
model’s provider.
This can include source code, command output, images, and active tool
descriptions. Secrets in that content are not automatically redacted. Choose a
provider you trust with this data, or use `/advisor off` to disable consultations.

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
  to consult the advisor.

## How this package replicates it (client-side)

Pi has no server-side advisor, so the package implements the same behavior
with a custom tool:

| Reference harnesses | pi-advisor |
|---|---|
| `--advisor <model>` flag | `pi --advisor <model>` flag (registered via `pi.registerFlag`) |
| `/advisor` command | `/advisor [model|off|show|cache]` with an interactive settings menu |
| Advisor stored in settings | `~/.pi/agent/advisor.json` (global default) + branch settings that restore with the session |
| `advisor` tool attached to requests | Registered parameterless `advisor` tool, active only when a model is configured |
| API forwards full conversation | Tool forwards the compaction-aware current branch, subject to the configured context limit |
| Capability-rank pairing check | Warns when advisor == current main model (Pi has no rank catalog) |
| `# Advisor Tool` system prompt block | Selective review guidance appended in `before_agent_start` while the tool is active |
| Advisor result blocks in transcript | Advice returned as tool result with nested usage accounting and a custom TUI renderer |

The conversation is quoted as a transcript so the advisor reads it as evidence
rather than continuing the working agent’s conversation. The in-flight
`advisor` call is omitted. After the transcript, the advisor sees a sorted
list of the working agent’s active tools with brief descriptions, excluding
`advisor` itself. It can suggest a tool the agent overlooked, but it cannot
call one. Replies containing tool calls are rejected rather than executed or
presented as advice.

## Usage

After installation, start Pi with `pi --advisor provider/model-id` (substitute
an available model), or choose one during a session:

- `/advisor` — open the settings menu (TUI), or
- `/advisor provider/model-id` — set directly, or
- `/advisor off` — disable.

The footer shows `advisor: <provider/model>` while enabled. The agent is
instructed to consult proactively, without waiting for you to ask, before a
major change or substantial implementation when a second opinion could improve
the plan or catch a costly mistake. For example, it can consult before choosing
an architecture or starting a hard-to-reverse migration. It can also consult on
request or for a substantive review of completed work. Routine work and
completion checks don’t warrant a proactive call.

The extension enforces **one advisor request per user message**, including
failed attempts. To request a follow-up, send a new message. Viewing a
previous request doesn’t contact the model or use this allowance.

Advisor results show token usage when available, for example:
`90,179 in · 85,120 cached (94.4%) · 120 out · $0.0793 catalog estimate`.
**In** includes cache reads and writes. The percentage is the share of input
read from cache, not the percentage saved on the bill. Catalog estimates may
not reflect your actual charges or subscription usage. These figures appear
in the TUI, not in the advice sent to the working agent.

In Pi’s fullscreen TUI, click **[View request]** in the advisor tool block to
inspect that call. Without a mouse, use `/advisor show` to open the most recent
request. Scroll with the arrow keys, Page Up/Down, or the mouse wheel, and press
Escape to close.

The viewer shows the system prompt and conversation Pi passed to the advisor,
not the provider’s raw API payload. Thinking and provider signatures are not
forwarded; image data is sent as an attachment and shown as a placeholder. The
last eight requests are kept in memory only. Switching sessions or branches,
or reloading Pi, clears them.

## Context limit and thinking

Open `/advisor` to see the current settings. Choose **Context limit** or
**Thinking** to change one; press Escape to leave it unchanged.

- **Context limit** — enter a positive whole number for an estimated input
  token budget, or `full` to send the full compaction-aware transcript (the
  default). The budget includes the advisor prompt, tool descriptions, and
  images. When the transcript is too large, the advisor keeps the latest user
  task and prioritizes recent messages that fit. If the task and prompt alone
  won't fit, no provider request is made. Token counts are approximate; this
  setting does not change the model's context window or cap its output.
- **Thinking** — choose the provider default or an effort level supported by
  the selected advisor model. **Off** appears only when Pi reports support for
  it. Unsupported effort selections reset when you change models. This setting
  does not change the main model's thinking level.

These settings become the global defaults for new sessions. A saved configuration
on the current branch takes precedence when resuming or switching branches.

## Prompt caching

**Short caching is on by default for all advisor providers.** Pi reuses a
separate advisor session ID on the current branch. The footer shows the
requested mode, not a guarantee that the provider will cache the prompt.

- `/advisor cache` — check the current setting without contacting the advisor.
- `/advisor cache off` — stop reusing the ID and requesting prompt caching.
  Providers may still cache automatically.
- `/advisor cache short` — re-enable the default with a fresh ID after opting out.

Changing or disabling the advisor, navigating the session tree, switching
sessions, or reloading Pi resets the override and discards the previous ID.
These controls don’t clear the provider’s cache or change the main model’s
settings or the one-call limit. A context limit can reduce cache reuse when
older messages are omitted.

Cache support, retention times, and pricing vary by provider and model.
Repeated consultations can benefit from a shared prompt prefix, but cache
write fees can make one-off calls more expensive. Check the cached percentage
and cost on normal tasks rather than making extra calls to warm the cache.

## Notes

- The advisor call is a plain completion. The tool list is reference text,
  not callable definitions. It includes no parameter schemas or source paths.
  Use **[View request]** to inspect the list sent with a consultation.
- The advisor model must be available through `ctx.modelRegistry.getAvailable()`.
- Model ids match `provider/modelId`, a bare model id, or a case-insensitive
  substring — the same "alias or full ID" spirit as the harness flag.
- Best results when the advisor is a genuinely stronger model than the main
  one (e.g. main model = a small local model, advisor = a frontier model).