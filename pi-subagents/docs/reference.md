# Subagents reference

This is the execution and maintenance contract for [pi-subagents](../README.md). The foreground
coordinates specialists; the extension validates configuration, enforces policies, schedules
bounded work and tracks results. It is not a workflow engine or filesystem sandbox.

## Execution paths

- [index.ts](../index.ts) registers commands, lifecycle/policy/evidence hooks and `subagents_run`.
  Orchestration changes the foreground prompt and tool loadout, not the delegation mechanism.
- [config.ts](../src/config.ts) merges definitions/settings and resolves assignments.
  [settings-menu.ts](../src/settings-menu.ts) defines the pi-kit screens and uses the same settings
  validation and persistence as the text commands in [commands.ts](../src/commands.ts).
- [runtime.ts](../src/runtime.ts) validates all tasks, assignments, input IDs and ownership paths
  and worker acceptance criteria before starting work. It creates a fresh public Pi `Agent` per
  task, with tool bridges and a child-local `agent_report`. Model turns use the session registry by
  default or the opted-in [Antigravity CLI backend](#antigravity-cli).
- [scheduler.ts](../src/scheduler.ts) admits exclusive and shared jobs in FIFO order across calls.
  Children share the host workspace.
- [policy.ts](../src/policy.ts) applies role ceilings, allow/deny and consent. Async-local
  agent/run identity follows direct and nested/wrapper calls; authorized bridges use
  `ctx.executeTool()` so argument validation and every parent permission hook retain their veto.
- [state.ts](../src/state.ts) tracks settled runs, evidence IDs, revisions and quality gaps;
  [search-packet.ts](../src/search-packet.ts) validates captured web packets. Mode, runs and
  evidence restore from the active session branch. Pi persists full run reports/evidence once, in
  the tool-result message details, not a second custom entry. Legacy version-1 run entries remain
  readable. Child transcripts are not persisted.
- [ui.ts](../src/ui.ts), [presentation.ts](../src/presentation.ts) and
  [activity.ts](../src/activity.ts) own fleet state, agent cards and activity previews. Generic UI
  infrastructure belongs to the [pi-kit framework](../../docs/pi-kit.md); domain presentation and
  runtime behavior remain here. Non-TUI execution creates no fleet widget or UI heartbeat.

A child can execute multiple tool calls concurrently only when **every inherited tool** is
classified as read. Write, execute and unknown-capability loadouts stay sequential. Children cannot
delegate, activate tools, reload extensions or change session settings. Cancellation, provider
errors, turn limits and timeouts stop runs without automatic restarts. After the child settles, its
provider session resources are released without closing the parent or other children. No chains,
background jobs, worktrees, commits, automatic installations, rollback or separate child artifacts
are provided.

Repeated role assignments resolve/authenticate once per batch, and tool registry metadata is
snapshotted once. Project context files load at each child's **actual start**, so queued children
see instructions changed by earlier work. Explicit input reports are the batch's supplied context,
not an implicit shared fleet transcript.

## Commands and persistence

`/subagents` (or `/subagents settings`) opens the settings menu in the terminal and in RPC clients
that support dialogs. Pick shared defaults or an agent to change its model or thinking level. Use
an agent's **Tool policy** to edit its allow and deny lists, or **Tool classifications** to
classify a tool. Model, agent, and tool lists are searchable in the terminal.

Picking a value stages it. Choose **This session only** or **Save as user default** to apply it, or
go back to discard it. An empty allow list permits no tools; **Reset both lists** removes the
overrides at the selected scope. The menu can also toggle orchestration for the session. Without
dialogs, `/subagents` prints the same text as `/subagents status`.

```text
/subagents settings | on | off | status | list | models | reload
/subagents model <agent|default> <provider/model-id|reset> [--save]
/subagents thinking <agent|default> <level|reset> [--save]
/subagents tools <agent>
/subagents tools <agent> allow <tool,...> [--save]
/subagents tools <agent> deny <tool,...> [--save]
/subagents tools <agent> inherit [--save]
/subagents classify <tool> <read|write|execute|delegate|control|unknown|reset> [--save]
```

Execution-setting changes require an idle session. Enabling orchestration selects its assigned
model/thinking; disabling restores the prior selection unless manually changed. `/model` and
`/thinking` while enabled become session-local `master` assignments.

`allow` replaces the optional allow subset; `deny` replaces the deny subset; `inherit` clears both
at the edited scope. Deny wins. Commands never activate unavailable tools. Session changes persist
on the active branch. `--save` atomically writes canonical user settings, removes the corresponding
session override, and does **not** override higher-precedence project settings. `reset --save`
removes a saved field. Reload rereads definitions/settings, retains session overrides, clears
consent, and keeps the last valid configuration if parsing fails.

### Antigravity CLI

On macOS or Linux, install and sign in to [Antigravity CLI](https://antigravity.google/docs/cli/).
Make sure `agy` is on Pi's `PATH` and run `agy models` to see the exact model IDs available to your
account. In a trusted Pi workspace, assign one to an individual specialist:

```text
/subagents model scout agy/gemini-4-neon-high
```

This assignment is session-local unless you add `--save`. Use `/subagents models` to inspect it and
`/subagents model scout reset` to remove it at the same scope. `agy/…` is not a Pi chat provider:
neither `/model`, `master`, nor shared defaults can use it. Choose the effort via the model ID from
`agy models`, not `/subagents thinking`. The CLI checks model and account availability on the first
turn; failures do not fall back to another model.

[The adapter](../src/agy.ts) starts one `agy` process per model turn in a fresh temporary directory
with a generated custom agent whose only native tool is `finish`. It sends the Pi instructions,
authorized tool schemas and text transcript on stdin. The structured response can request one Pi
tool, but only Pi validates and executes it through the same scheduler, policy, `writePaths`, and
report path as other specialists. An unexpected native action rejects the turn. No credentials are
copied from Pi and the CLI uses its own sign-in. This is not OS isolation: use a trusted CLI and
CLI configuration. Antigravity receives the supplied prompt and tool text and can keep its own
conversation history. Only use it with data you are authorized to send there.

This path is text-only; it can inspect figure source but cannot see rendered images. `agy` reports
token counts but does not supply charges to Pi. CLI startup and transcript replay also add latency
relative to a native chat model.

## Delegation tool

`subagents_run` accepts only `tasks`, a nonempty array bounded by `maxTasks`. Each task has:

| Field      | Type                | Contract                                                         |
| ---------- | ------------------- | ---------------------------------------------------------------- |
| agent      | string              | Required, nonempty named specialist; never `master`.             |
| task       | string              | Required, nonempty task.                                         |
| context    | string              | Optional explicit task context.                                  |
| inputs     | string[]            | Settled run/evidence IDs on the current session branch.          |
| tools      | string[]            | Exact bridge allowlist; no duplicates or unavailable tools.      |
| writePaths | string[]            | Optional workspace-relative files/directories to scope mutation. |
| acceptance | { id, assertion }[] | Required for all worker profiles; forbidden for other tasks.     |

Unknown fields are rejected. Each worker gets 1–16 nonblank observable assertions (at most 1024
characters each, 50 KiB serialized per contract). IDs are unique within the task, start with an
ASCII letter or digit, and use letters, digits, dots, underscores or hyphens (at most 64
characters). The durable key is the pair of run ID and criterion ID. Invalid setup starts no child.

Within one foreground workflow, an equivalent queued, running or still-current completed dispatch
rejects the **whole new batch** before any child starts. Across calls the error identifies the
existing run. Identity includes the role, model/thinking, task and context text, ordered input IDs
(repetitions removed), effective tools, owned paths and acceptance criteria. This is not semantic
matching or a result cache: give independent reviews distinct questions. For a deliberate recheck
after an external change, describe the change or link the previous run. A recorded mutation makes
older completed work eligible again; unsuccessful runs, new prompts and restored branches are not
blocked by completed dispatches from earlier workflows.

A complete handoff uses later calls, not sibling results. First issue the contract and dispatch:

```json
{
    "tasks": [{
        "agent": "worker",
        "task": "Fix queued cancellation",
        "writePaths": ["src/scheduler.ts", "tests/runtime.test.mjs"],
        "acceptance": [
            { "id": "never-start", "assertion": "Cancelling a queued job returns a cancelled result without starting its child." },
            { "id": "next-runs", "assertion": "Cancelling a queued job does not prevent the next eligible job from running." }
        ]
    }]
}
```

Once settled, send its actual ID (substituted for `run-W` below) to two read-only reviewers:

```json
{
    "tasks": [
        { "agent": "reviewer", "task": "Inspect never-start: trace the queued abort path.", "inputs": ["run-W"] },
        { "agent": "reviewer", "task": "Inspect next-runs: check barrier removal and the regression test.", "inputs": ["run-W"] }
    ]
}
```

If inspection leaves `next-runs` insufficient, request an exclusive executable recheck:

```json
{
    "tasks": [{
        "agent": "reviewer",
        "task": "Run the focused cancellation test and independently recheck next-runs.",
        "inputs": ["run-W", "run-NEGATIVE-REVIEW"],
        "tools": ["read", "bash"]
    }]
}
```

Synthesize verified outcomes, unresolved criteria and limitations. Do not assume a sibling has
succeeded or use its ID in the same batch. For research, pass settled research/evidence IDs to
`research-validator`. An exact `tools` list can narrow defaults or opt into already-callable
deferred/codemode tools; it never activates tools. Model-only orchestration tools are not
child-callable.

### Results, prompt projections and performance

Results retain input order, including partial successes. Each carries ID, agent/profile,
model/thinking/normalization, task/input/scope/acceptance fields, status/reason, report, evidence,
usage/turns/duration, truncation/report size, mutation/revision tracking and tool activity.
Statuses are `queued`, `running`, `complete`, `incomplete`, `failed`, `cancelled`; batch `partial`
records failed/incomplete/cancelled members. Model usage is counted once; Pi accounts for
nested-tool usage separately.

Keep these three representations distinct:

1. **Final/ledger records:** actual retrieved text and structured evidence plus complete reports.
   Parent-visible report text is capped at 50 KiB per task; complete final reports/evidence remain
   in result `details` / `structuredContent`. Child transcripts are not persisted.
2. **Later-child input:** [prompt-inputs.ts](../src/prompt-inputs.ts) removes runtime telemetry,
   summarizes tool activity, deduplicates evidence and omits duplicate structured provider details.
   Evidence text is capped at 12 KiB/item and 32 KiB/task; serialized inputs at 64 KiB/child, with
   an explicit truncation marker. All selected contracts come first, intact; if they cannot fit
   with the marker, preflight rejects the call and asks to split targets. Prior task/reason text is
   capped at 4 KiB each. The current `task` and explicit `context` are not covered by these input
   caps. Full originals remain parent-visible.
3. **Live progress:** evidence metadata only—ID, owner, tool, retrieval time, error and inspection
   kind—not retrieved text or provider packets. Settled progress rows are deeply frozen and reused;
   treat all progress snapshots as read-only. Headless calls without an update consumer skip
   progress snapshots entirely.

Final structured results are detached and JSON-normalized. Large evidence batches use a
string-preserving serialization fast path; other batches/exotic values use native JSON. This
optimization does not replace full final evidence with the live projection. Tests in
[performance.test.mjs](../tests/performance.test.mjs) and [json.test.mjs](../tests/json.test.mjs)
cover payload isolation, snapshot reuse, headless behavior and serialization.

## Roles, tools and authorization

| Group      | Agent                | Intended work                               | Known capability ceiling  |
| ---------- | -------------------- | ------------------------------------------- | ------------------------- |
| Researcher | `scout`              | Locate code and map constraints             | read/search               |
| Researcher | `researcher`         | Gather and ground claims in sources         | read/search               |
| Worker     | `worker`             | Scoped implementation and verification      | read/search/write/execute |
| Worker     | `gardener`           | Optional behavior-preserving cleanup        | read/search/write/execute |
| Worker     | `designer`           | Implement UI or extract a design system     | read/search/write/execute |
| Validator  | `reviewer`           | Independent inspection and checks, no fixes | read/search/execute       |
| Validator  | `research-validator` | Independently fact-check claims             | read/search               |
| Master     | `master`             | Foreground conversation and synthesis       | read/search/delegate      |

The profile is the group shown in the settings menu, agent list, and run metadata. Dispatch still
uses agent names. `scout` and `researcher` share the `researcher` profile; `worker`, `gardener` and
`designer` share `worker`; `reviewer` and `research-validator` share `validator`. Only `master` can
use the foreground profile. The separate report kind keeps reconnaissance, research, code review,
and fact-checking rules distinct.

Workers inherit permitted active direct parent tools; other specialists inherit only such tools
classified as read. A validator doing code review may explicitly request a permitted execute tool
in `task.tools` and runs exclusively if it does. Fact-checking validators cannot execute commands.
Delegation/control is always blocked in children. Allow/deny and the role ceiling apply to both
inheritance and explicit selection.

Known Pi and Lens readers, read-only LSP operations and OpenAI search/page tools are reads. Known
edit/shell/control/delegation primitives cannot be reclassified as reads. Argument-dependent LSP
actions are checked per call. Otherwise explicit classifications override metadata; a
`readOnlyHint: true` annotation is a read classification, not a security guarantee. Non-workers
cannot use unknown tools: an explicit request fails setup with guidance to classify a trusted
reader. Workers can seek approval for unknowns, displaying agent, tool and arguments. Decisions are
serialized and cached per agent/tool/schema/metadata; policy changes, reload and tree navigation
clear consent. Without a dialog-capable TUI/RPC, unknown calls are denied.

The authorized slot and explicitly selected execute tools follow the child identity through
`ctx.executeTool` and cooperating wrappers. Runtime policy is checked again with actual arguments
and current classifications. Neither a reclassified reader nor a nested call can grant a shared job
shell or write access. An exclusive reviewer cannot call an execute tool that was not authorized in
its loadout, or use edit, delegation or control.

When orchestration is on, disallowed declarations are hidden but tools remain callable for
authorized children. There is no direct invocation of inherited implementations, extension reload
in children, Plan allowlist change or permission bypass. Plan Mode may deny `subagents_run`; use
Plan's own configuration if choosing to allow delegation. User-entered Pi and `!` commands are
outside this model-tool policy.

**These are trust policies, not an OS sandbox.** Unknown approval/read-only metadata do not prove
absence of side effects. Reviewer shell access is unrestricted: tests/builds can write artifacts or
execute project code. Instructions prohibit intentional source fixes, not all filesystem writes.
Use OS/container isolation for stronger boundaries.

### Queue, mutation scope and limits

Defaults: 8 tasks/batch, 4 shared children, 24 model turns and 600000 ms/task. The schedule is one
FIFO queue per runtime, including simultaneous calls. Fully preflighted batches enter in task
order, by admission rather than call start time. Workers are exclusive even if unscoped or
read-only. Scouts, researchers, research validators and default reviewers share slots up to the
cap; a reviewer with explicit execute access is exclusive. When an exclusive job reaches the head,
active readers drain before it starts and later readers wait. A turn lasts through child cleanup.

`writePaths` scopes mutation, not admission. Overlapping scopes are allowed across serial workers.
Globs and escapes (including via symlinks) are rejected. Scoped edit/write, single-file LSP fixes
and explicit AST replacements must stay within canonical paths. Built-in `edit` and `write` also
require a literal relative or absolute path that Pi won't rewrite. Don't use a leading `@`, home
shortcuts (`~` or `~/`, also `~\` on Windows), `file://` URLs, Unicode spaces that Pi converts to
regular spaces, or Windows shell drive paths such as `/mnt/c/...`. To address a literal file named
`@notes.md`, use `./@notes.md`.

Broad LSP mutation cannot guarantee affected paths and is denied for scoped workers. Shell and
unfamiliar extension side effects cannot be comprehensively constrained. The queue isolates
cooperating children only; it does not freeze Git or lock out the foreground, other Pi processes or
external edits.

## Delegating to Designer

Use `designer` for a scoped UI change that should follow the project's `DESIGN.md`, or explicitly
ask it to extract a [Google Labs DESIGN.md](https://github.com/google-labs-code/design.md) from
existing components and styles. Supply the relevant paths as context; scope writes to the files
that actually need to change. For example:

```json
{
    "tasks": [{
        "agent": "designer",
        "task": "Show an error when the signup email is invalid.",
        "context": "Use DESIGN.md and the form controls in src/components/forms/.",
        "writePaths": ["src/signup/EmailField.tsx"],
        "acceptance": [{
            "id": "invalid-email",
            "assertion": "An invalid email shows an error using the existing form control and semantic error token."
        }]
    }]
}
```

For implementation, an absent or ambiguous design file calls for foreground direction. A missing
token or component calls for a proposal, not a substitute. Return the decision to Designer before
dependent edits. These are prompt instructions, not runtime checks. Review the settled run against
its criteria as with any Worker. External html.to.design review is optional; a successful import
alone is not evidence that anyone inspected the result.

## Gardener and context requests

Bundled `gardener` is a **worker-profile** specialist for scoped behavior-preserving cleanup and
refactoring. Its default high reasoning precedes shared default assignments; explicit per-agent
assignments can override it (`/subagents thinking gardener medium`). Worker ownership/mutation
accounting, tool ceilings and mandatory core instructions still apply.

The foreground may run Gardener after relevant workers settle when useful/requested; it is **not
automatic after every worker**. Standalone cleanup/refactoring requests need no preceding worker.
Supply `acceptance`, worker/scout/conventions report IDs via `inputs`, relevant `context`, and
optional `writePaths`. Gardener also inspects representative current code and configuration for
naming, style, architecture, error handling and verification conventions. It must not invent a
style, make speculative rewrites or expand scope.

If conventions cannot be established safely, stop **before editing** and finish with an incomplete
report containing optional `contextRequests`. All required report fields still apply; this fragment
illustrates only the optional field:

```json
{
    "contextRequests": [
        {
            "agent": "scout",
            "task": "Inspect src/api conventions, boundaries and check commands with supporting paths",
            "reason": "Project conventions are missing from the supplied context"
        }
    ]
}
```

This is a request to the foreground, **not recursive delegation** or an automatic background job:

1. The foreground runs a scoped scout when appropriate. Its report distinguishes documented rules
   from observed conventions, cites paths/examples and discloses unknowns/conflicts.
2. Start a fresh Gardener with the original task, acceptance and writePaths, plus request, scout
   and relevant worker run IDs in `inputs`.
3. If context remains unavailable, seek user guidance or disclose the limitation; do not blindly
   rerun unchanged requests.
4. Independently check applicable worker and Gardener criteria, supplying both relevant IDs.

Existing reporters need not supply `contextRequests`. When present it is a nonempty array of scout
requests with nonempty `task`/`reason`. The gap remains visible until a later completed run of the
**same agent** links the request run ID via `inputs` and requests no more context. A scout report
alone or an unrelated run does not mark cleanup complete. Requests never grant tools, bypass parent
permission hooks or increase the one-continuation reminder limit.

## Agent report and quality checks

Every child finishes through local `agent_report`; missing/invalid reports mean incomplete work.
The closed schema in [state.ts](../src/state.ts) requires all these fields (empty arrays are valid
where inapplicable):

| Field           | Shape / meaning                                                                   |
| --------------- | --------------------------------------------------------------------------------- |
| summary         | Nonempty string.                                                                  |
| changeStatus    | `changed`, `none`, or `unknown`; do not claim none with unclear side effects.     |
| changes         | String array of actual changes.                                                   |
| verification    | String array of checks actually performed and results.                            |
| findings        | Objects: severity `blocking`/`warning`/`info`, nonempty text.                     |
| limitations     | String array of incomplete work, uncertainty and risks.                           |
| claims          | Objects: nonempty claim, evidence ID array, URL array, date, uncertainty.         |
| checks          | Objects: target input ID, criterion if contracted, verdict, reason, evidence IDs. |
| contextRequests | Optional nonempty array as above; makes the run incomplete.                       |

Claim/check evidence IDs must refer to supplied or newly captured evidence; check targets must be
settled and supplied in `inputs`. Reviewers must use an issued `criterion` for checks on contracted
workers and omit it for legacy or report-ID checks. Duplicate target/criterion pairs are rejected.
Use `pass`, `blocked` or `insufficient` and describe what was inspected and how. A completed review
needs linked checks, described verification and a successful read/execute call. Research validators
use `supported`, `contradicted` or `insufficient-evidence` and need their own successful search.
These are findings, not mechanically proven facts.

Every criterion of a completed worker (even a no-op) needs fresh independent coverage. Failed,
incomplete or cancelled workers with observed or uncertain effects still need review; an unstarted
cancellation does not. A review doesn't retroactively complete interrupted work. Freshness is per
target revision: later mutation to that run stales its review, not reviews of unrelated runs.
Workers' own checks and scout reports cannot cover criteria.

An independent pass and an unresolved negative on a criterion are disputed, regardless of
insertion, completion or restore order. To resolve a negative, complete a fresh independent recheck
that passes the same criterion and supplies both the target and negative report IDs in `inputs`. If
the report also contains a blocking finding, explicitly pass a run-level check on the report ID.
Mixed negative, stale, incomplete, or non-independent reports do not provide a successful
resolution. Existing pre-contract worker runs keep run-level review rules; no criteria are inferred
or session files rewritten.

Researcher outputs and direct foreground web packets need independent linked validation, separate
from code criteria. Later independent grounded support can supersede same-target research limits;
blocking findings also need a successful check against the blocking report's run ID.

When orchestration is on, at most one automatic continuation per user workflow requests missing
coverage or unresolved findings. Remaining gaps produce a visible warning, not an automatic repair
loop or a correctness guarantee. Aborted or failed foreground turns don't trigger reminders.

### Research evidence

Web tools retain installed schemas, citations, freshness, partial failures and authentication.
`openai_search` uses Pi's configured OpenAI auth even when a child uses another provider.
`web_action` is explicit credential-free public HTTP open/find: not native search, a browser,
login, screenshots or rendered JavaScript. There is no automatic fallback or native-action failure
detection. A citation is not proof or full-page inspection; unavailable access and weak evidence
must remain visible. Missing tools are nonfatal for coding but prevent completed research claims.

Captured packets have stable evidence IDs and actual retrieved text/details, timestamps and
`search` versus `page-action` inspection kind. Search completion requires a structurally valid
**entire version-1 packet**, at least one successful query, nonempty completed answer and completed
native search action. Malformed nested fields invalidate the whole packet. Partial results can
count, but failures/cancellations remain disclosed. Page actions never count as search. Direct
foreground web calls also produce packets. Researchers need material claims; validators receive
original evidence through `inputs` (subject to prompt projection) and must conduct their own
successful search. A `supported` verdict requires actual evidence references. See the
[web reference](../../pi-openai-web/docs/reference.md) for retrieval proof and bounds.

## Settings and definitions

Use `<agent-dir>/pi-subagents.json` or the trusted project's `<cwd>/.pi/pi-subagents.json`. There
is no ancestor search. Each scope reads the previous `pi-openai-subagents.json` only if the new
file is absent. The first `--save` writes the new user file and leaves the old file untouched.
Invalid new settings fail rather than falling back.

The foreground agent is now named `master`. Existing `orchestrator` settings, session overrides and
Markdown definitions are read as `master`. If both assignment keys exist in one scope, `master`
wins. Define only one of the two names per definitions directory. Old command arguments still work;
new saves use `master`. Neither name can be dispatched as a child.

```json
{
    "default": { "model": "openai/<installed-model-id>", "thinking": "high" },
    "agents": {
        "scout": { "model": "openai/<installed-model-id>" },
        "reviewer": { "denyTools": ["mystery-tool"] }
    },
    "classifications": { "my-inspector": "read" },
    "maxTasks": 8,
    "concurrency": 4,
    "maxTurns": 24,
    "timeoutMs": 600000
}
```

All fields are optional; invalid/unknown fields fail clearly. Model references are fully qualified,
split only at the first slash. An unassigned role inherits Pi's active physical chat model from any
provider. With no active physical model, select one or assign a model explicitly. Subagents stream
through Pi's registry rather than its foreground virtual-model router. Models and their
authentication are validated before a batch starts; there is no provider fallback. Initial thinking
is high. Unsupported inherited levels normalize; explicit unsupported overrides fail.

Per-field precedence: session agent → trusted project agent → user agent → effective Markdown
definition → session shared default → project shared default → user shared default → active model
(for model selection) or initial default. `/subagents models` and `/subagents tools` show
provenance. Provider roles use qualified `namespace:name` assignment keys and an additional hard
[provider tool maximum](role-providers.md#assignments-and-dispatch).

### Markdown agent definitions

Subagents and [Sci](../../pi-sci/agents/) use the same format: YAML frontmatter with `name`,
`description`, `profile`, and an optional `reportKind`, followed by a nonblank Markdown prompt.
Keep instructions in the body, not in a frontmatter field.

Subagents' local definitions use bare names and merge by name: bundled [agents/](../agents) →
`<agent-dir>/pi-subagents/agents/*.md` → trusted `<cwd>/.pi/pi-subagents/agents/*.md`. In each
scope, `pi-openai-subagents/agents/` is read only if the new `agents/` directory is absent. Copy or
move legacy definitions before introducing a new directory for the same scope. Duplicate names in a
directory, unknown fields and invalid profiles are rejected. Custom names require an explicit
profile; built-in names keep their profiles, report kinds, and core instructions. Local files can
supply `model`, `thinking`, `allowTools`, and `denyTools` as assignment defaults. A packaged
[provider definition](role-providers.md#discovery) instead declares its required hard `maxTools`
list; local assignments can narrow that limit but cannot replace it.

`designer` is a built-in bare name. An existing user or trusted-project `designer` with `profile:
worker` supplements the bundled Designer core. If your custom Designer uses another profile, rename
the role and update its assignments and dispatches; the loader rejects the profile change.

For `researcher`, `reportKind` defaults to `research` (requires an owned search and claims); use
`inspection` for reconnaissance. For `validator`, it defaults to `review` (linked verification);
use `fact-check` for independent source validation. `worker` and `master` have no `reportKind`.
Previously saved profiles `scout`, `reviewer`, and `research-validator` are read as their new
profile and original report kind without rewriting files or sessions.

```markdown
---
name: api-scout
description: Inspect public API compatibility
profile: researcher
reportKind: inspection
model: openai/<installed-model-id>
thinking: medium
allowTools: [read, grep, module_report, read_symbol]
denyTools: []
---

Inspect public interfaces and identify compatibility risks. Be concise.
```

## Live presentation

Interactive TUI calls show a fleet widget above the editor even with orchestration off or no update
consumer. Concurrent calls merge; duplicate agent names remain separate. Up to 8 runs are visible,
active first, plus call/run/overflow counts: at most 9 physical lines. Rows contain only plain
agent name, themed status and elapsed seconds—no model/profile/tool/action/path/task/snippet, focus
numbers or decorative icons. Settled rows may stay while another call runs; the widget clears after
the last call settles/cancels.

Chat AgentCards show agent/status, role/model and elapsed/turns. Their current tool action uses the
shared pi-kit preview: Codemode-style status glyphs alongside a native-style title, target and
stage label. Long fields wrap by ANSI-aware terminal width in both expansion modes. Edit previews
extract at most two old and two new +/- lines; wrapping adds rows, not more extracted content.
Succeeded/failed activities use status colors; pending/running/blocked retain labels. Tool-reported
success is not diff verification. Expanded Markdown reports remain intact. At width 0 cards are
empty; at width 1 a two-column grapheme may be clipped because it cannot fit.

Fallback rows use `Status`. Shell commands and tool names are bold; paths and requested read
windows use native colors (e.g. `read src/example.ts:20-29`; no range when omitted). Bounded
edit/write snippets have muted `...` framing, one separator above and no trailing child blank row.
Shell output, wrapper scripts and unknown tool arguments are not extracted into previews. Pi owns
tool-shell margin, bottom padding and backgrounds; cards add no background. The fleet widget is
full-width without left margin, independent of `outputPad`; custom info/warning messages honor
`outputPad` 0/1, including `/settings` changes. Sanitization and margins affect presentation only,
not model-facing content, reports or structured results.

One lazy shared one-second heartbeat refreshes fleet and live tool-result tracking, including quiet
model waits. Text, turn and usage updates coalesce at about 100 ms; nested tool output does not
republish fleet snapshots. Run and activity-stage transitions are immediate. Elapsed time starts at
actual job start, excludes queuing and freezes at settlement; start clocks are ephemeral.
Reload/session changes/shutdown/cancellation/errors clean up ownership and subscriptions.
RPC/print/JSON create no widget/UI timer; event-driven partial snapshots still measure actual
elapsed time.

## Troubleshooting and verification

- Missing model/auth: inspect `/subagents models`, sign in/select the intended account, and use a
  fully qualified installed model. There is no silent provider fallback.
- Tool missing/denied: inspect `/subagents tools <agent>`, parent callable tools, classifications,
  role ceilings and parent/Plan vetoes. `--save` cannot override a project field.
- Incomplete run: inspect status/reason, report, limits and pending context requests before
  retrying potentially mutating work. Supply settled IDs when requesting independent
  review/validation.
- Missing evidence in progress or a later child: inspect full final details and truncation
  metadata; live snapshots and bounded prompt projections are intentionally not full evidence
  stores.

See [workspace development](../../docs/development.md) for shared tooling. With existing root
setup, run `npm run check` from this package, or `npm run format:check`, `npm run typecheck` and
`npm test` separately. Format Markdown at 99 columns with pinned dprint; do not broadly format
other workers' files or run shared builds without coordination.

Tests use isolated temporary homes/users, restored environment variables, fake authenticated
registries/streams, the real public `Agent` loop and installed-Pi SDK smoke tests. SDK loading
checks canonical registration once. Model networking and Jiti filesystem caching are disabled;
fixtures use no real credentials/paid APIs. Web-contract fixtures call sibling packet producers
without retrieval; checks need the workspace/root tooling rather than only a managed Pi
installation. Coverage includes config/branches, nested policies/consent/vetoes,
scheduling/symlinks, reports and web evidence, quality reminders, Gardener/context handoffs,
cancellation/limits/usage, payload projections/serialization, narrow/Unicode/theme rendering, fleet
overflow/layout and clock cleanup. Installed-host layout fixtures cover 80×24 and 100×24 with
four/eight edit workers and representative status/editor/footer content; quiet waits and staggered
queued starts exercise elapsed time.

Manual smoke checks after `/reload` (live research/confirmation checks are not offline fixtures):

1. Enable, converse, steer, assign two role models, then disable and check restoration.
2. Dispatch a worker with criteria. After it settles, run parallel read-only reviews linked to its
   ID, then explicitly request an executable recheck linked to any negative report.
3. Try standalone Gardener and missing-conventions request → scout → fresh retry with linked IDs.
4. Research and independently validate actual evidence, including partial/failing retrieval.
5. Approve/cancel an unknown worker tool; confirm Plan Mode still vetoes delegation/tools.
6. Inspect narrow/fullscreen layout, resize/theme/output padding and teardown on cancellation or
   session replacement; check quiet-wait clocks and queue-excluded elapsed time.
