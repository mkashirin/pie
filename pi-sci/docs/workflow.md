# Research workflow

The **paper session** coordinates the study and checks evidence. Its foreground dispatches each
relevant specialist; no child dispatches another. Use a **separate coding master session** for
execution. Confirm which study and revision to resume if unclear. Read the
[transfer protocol](transfer.md) before freezing a contract or moving a packet; read
[draft and quality](quality.md) before commissioning prose or figures. The
[verification guide](verification.md) provides a small end-to-end exercise.

The workflow does not grant tool access or change permissions, settings, accounts, or sessions. It
is not an execution sandbox. Use `subagents_run` only if already callable under the current policy;
if unavailable, stop that stage or return proposed work, not simulated independent reviews. No
direct foreground shell or writes when policy forbids them. The human runs the packet commands in
Pi; the foreground does not acquire shell. Keep study state, optional working drafts and optional
saved reports local to the project, never the extension installation or user-global settings. Get
consent before sharing unpublished material externally. Do not execute transferred code; execute
only approved code in a trusted, suitably isolated workspace.

## Using `/sci`

The selection follows the current branch; `/sci close` pauses that branch without deleting files. A
session's paper or coding role is fixed by its Sci selection history across all branches. Moving
with `/tree` or pausing does not make a paper session eligible for coding. Mixed selection history
from older versions is blocked. Bring the receipt into a separate trusted coding workspace and
session: Sci rejects receipts under `research-loop/` or for a study already present in the current
workspace's paper store. These checks do not prove who transported the receipt or replace human
review of its inputs.

Review the contract source and copy the full canonical SHA-256 from `/sci inspect <contract.json>`.
The menu displays the digest in groups for reading, but registration requires the full ungrouped
digest as input. The text route takes that same digest with `--expected`. If the reviewed contents
change, inspect and approve again; registration with the earlier digest is rejected.

Only an explicit stage choice in an idle TUI or persistent RPC session submits a foreground model
request. A request still starting is busy; wait for Pi to settle before retrying. Changing branch
or shutting down cancels pending Sci actions, and a pending stage is checked again for branch,
trust, and active `subagents_run` before it starts. Sci does not queue or automatically relaunch
stages after errors. Address any startup error first, then check `/sci status` and decide whether
to commission again.

`/sci draft` also requires a fresh status from one compatible Subagents runtime confirming
`pi-sci:writer`, `pi-sci:visualizer`, and `pi-sci:editor`. Their definitions live in
[agents/](../agents/) and use the same
[Markdown format as Subagents](../../pi-subagents/docs/reference.md#markdown-agent-definitions).
The writer and visualizer use `worker`; the editor uses `validator` with `maxTools: [read]`. If
missing, check `/subagents list`, the
[local loading instructions](../../docs/installation.md#opt-in-research-workflow), and Pi's load
diagnostics before retrying. Research and coding execution use generic Subagents roles.

## Specialist assignments

There are no bare aliases for Sci roles. To keep a previous per-agent model, thinking, or tool
assignment, edit the `agents` key in the relevant user or trusted-project `pi-subagents.json` (for
example, move `agents.writer` to `agents["pi-sci:writer"]`); similarly qualify `visualizer` and
`editor`. Keep a bare assignment if it belongs to a separate local Markdown definition. Run
`/subagents reload` after editing assignment files. Use Pi `/reload` after editing the packaged Sci
role definitions. Reapply session choices explicitly with `/subagents model|thinking|tools
pi-sci:writer …` (using one verb and the appropriate role); add `--save` only to save a user
default. Check effective settings with `/subagents models` and `/subagents tools pi-sci:writer`.

Nothing rewrites settings, Markdown definitions, or old session entries on load. Bare assignments
without matching definitions remain unused; recorded reports keep their original names and run IDs.
Sci supplies its packaged role definitions through Subagents' provider protocol; project Markdown
cannot provide or replace qualified roles. Draft records, packets, and other study files still live
in their own workspaces.

### Gemini through Antigravity CLI

With Sci and Subagents loaded, run `agy models` in your shell. In the paper session, assign the
models you want to use for `/sci draft`. For example, if your account lists these IDs:

```text
/subagents model pi-sci:writer agy/gemini-4-neon-high
/subagents model pi-sci:visualizer agy/gemini-4-neon-high
/subagents model pi-sci:editor agy/gemini-4-neon-high
```

The commands leave the foreground and generic research/coding roles unchanged. You can mix Pi and
`agy` models per role. The
[Antigravity CLI backend](../../pi-subagents/docs/reference.md#antigravity-cli) is text-only: use a
vision-capable Pi model or a human for checks that require seeing rendered figures. Confirm the
paper material may be sent to Antigravity before dispatching.

## Study stages

1. **Agree scope and stops.** Ask the human for the question, project, allowed data and tools,
   scenario scope, outputs, and revision/compute budget. Start with one research→validation round
   and at most one targeted revision→validation round unless the human agrees otherwise. Set an
   editorial revision limit (default one targeted pass). Stop sooner on missing permissions,
   access, unsupported premises or decisions needing judgment. Don't retry until a hypothesis comes
   out positive.
2. **Research the question and pre-register.** Give `researcher` the question and proposed
   three-section outline. Request a source/claim ledger (claim ID, source version and passage
   locator, retrieval evidence, scope, limitations), framework, and draft v1 experiment contract.
   Check the chain general problem → formal statement → mathematical framework → worked example →
   applied scenario and variants. Require defined symbols, checked assumptions, expected outcomes,
   comparators, units, observable measures and what would count against each hypothesis. Use a
   tolerance, proof obligation or statistical test as appropriate. After the research settles, send
   the actual local run/evidence IDs to `research-validator`: check claims against original
   sources, seek counterevidence and return claim-specific verdicts. For a revision, give the
   researcher the settled findings, then give the validator the new research and relevant prior
   IDs. Reuse the bundled
   [`researcher` skill's evidence workflow](../../skills/researcher/references/evidence.md) for
   literature; both specialists require their own successful `openai_search`. If search is
   unavailable or not permitted, mark affected claims unvalidated. Search cannot verify a local
   experiment.
3. **Freeze and hand off.** Present the contract, unresolved claims and resource limits to the
   human; wait for explicit approval of the exact revision and authorization to execute before
   register/export. The human carries the `{contract, digest}` receipt and approved input bytes to
   the other session. There, the coding master issues a scoped `worker` task with observable
   acceptance criteria, then passes its settled local run ID and criteria to an independent
   `reviewer`. Repeat worker→reviewer after repairs within the agreed budget. The human returns the
   reviewed result bundle to the paper session for import. Never put a run/evidence ID from the
   other session in `inputs`. Inspect review findings and deviations; a rejected/stale packet or
   interrupted run supplies diagnostics, not measurements. Reapprove and register a linked
   exploratory revision for post-outcome changes; don't overwrite the prediction.
4. **Admit, write and review.** Release only validated literature claims, independently checked
   derivations, and imported observations with exact provenance. Preserve contradictions and null
   results; distinguish expectations, results and failed/not-tested dispositions. Give
   `pi-sci:writer` a section outline, admitted evidence, exact scope and gaps. **Introduction:**
   problem, prior work, gap and hypotheses. **Materials and methods:** motivation, formal and
   mathematical formulation, worked example and evaluation protocol. **Results:** applied scenario,
   side-by-side variants, observed versus expected, uncertainty and limits. Bind material
   assertions, equations and figures to stable IDs. Do not add venue sections unless requested.
5. **Route feedback.** Once the writer settles, `pi-sci:editor` reviews its text/notation,
   equations, references and evidence bindings. Send figure requests from the writer to
   `pi-sci:visualizer`; after it settles send both outputs to `pi-sci:editor`. The editor checks
   data, prose, caption and rendering; local corrections go editor→writer→visualizer where
   applicable. Evidence gaps or scientific-meaning changes go through the coordinator back to
   research/validation; execution or provenance defects go back through the human to the coding
   master. Don't let a writer or editor invent a missing observation or launder an unsupported
   claim. Recheck affected passages, reviews and assets, including the whole-draft inventory where
   needed.
6. **Return a decision, not a score.** Surface outstanding decisions, unresolved checks, run
   limits, actual evidence/revision and optional draft/figure paths. Use `draft-available` for an
   unreviewed draft, `blocked/partial` when review or workflow cannot finish, and
   `ready-for-human-review` only when required checks and human workflow gates are satisfied. Show
   why and where to resume after any stop. The quality status is a packet check, not scientific or
   publication approval. Give the human the audit report and an exact sentence/figure → hypothesis
   → reviewed output trace to inspect before approving anything further.

## Handoff map

These are the fourteen logical edges across eight nodes, not direct agent-to-agent calls:

| Edge                              | Deliverable                                                                                                                                             |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Human ↔ coordinator               | Question, constraints and freeze approval → workflow; decisions, blockers, draft and audit → human.                                                     |
| Coordinator ↔ researcher          | Question and outline → research; literature map, framework, predictions and contract → coordinator.                                                     |
| Researcher ↔ research-validator   | Located claims and evidence → validation; independent verdicts or counterevidence → research revision.                                                  |
| Coordinator ↔ coding master/stack | Human-carried frozen contract and inputs → coding; reviewed artifacts, results and deviations → paper.                                                  |
| Coordinator ↔ writer              | Outline and admitted evidence → writing; sections, bindings and gaps → coordinator.                                                                     |
| Writer ↔ editor                   | Prose, equations and references → review; located findings and proposed edits → writer.                                                                 |
| Writer → visualizer → editor      | Question, evidence and intended caption → figure; editable source, render, bindings and caption → editor. Corrections use editor → writer → visualizer. |

Use later `subagents_run` calls with settled same-branch IDs; never assume a sibling result. For
`pi-sci:writer` and `pi-sci:visualizer` supply `acceptance: [{id, assertion}, …]` and explicit
project-relative `writePaths` for authorized outputs; narrow `tools` to already-callable `read`,
`edit` and/or `write` as needed. For `pi-sci:editor` supply `tools: ["read"]`, input run IDs,
relevant files and criteria to inspect, not a new `acceptance` or a write scope. In propose-only
work keep reads only. All specialists finish with the existing `agent_report`; domain contracts,
packets and manuscript records are separate from that closed schema. See
[Subagents task and report contracts](../../pi-subagents/docs/reference.md#delegation-tool) for
exact mechanics.
