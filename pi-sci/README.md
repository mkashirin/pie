# pi-sci

An opt-in Pi extension for coordinating a paper, reviewing experiment evidence, and handing work
between separate paper and coding sessions. Sci supplies the draft specialists; Subagents enforces
permissions and runs the work.

Load
[the opt-in local package and one Subagents runtime](../docs/installation.md#opt-in-research-workflow).
The bundle does not register Sci by default.

Run `/sci` for the TUI or RPC dialog menu, or `/sci help` for all text commands. File arguments are
project-relative.

- Paper: `/sci init <study>` or `/sci attach <study>`, then `/sci status`. Review the contract and
  copy the digest from `/sci inspect <contract.json>`; freeze it with `/sci register
  <contract.json> --expected <sha256>` or paste the full digest in the menu. `/sci export
  [revision]` locates the frozen envelope; `/sci import <bundle-directory>` and `/sci quality`
  check returned work. Use `/sci quality --report <new-report.json>` for review digests and
  metrics.
- Coding: in a separate trusted session and workspace, use `/sci coding <receipt.json>` and `/sci
  handoff` to attach and inspect the carried receipt. `/sci close` pauses the selection on either
  side without changing the session's role.
- `/sci research`, `/sci draft`, and `/sci execute` explicitly commission foreground model work in
  the appropriate session using the existing Subagents tool. Draft specialists can optionally use
  [Gemini models through Antigravity CLI](docs/workflow.md#gemini-through-antigravity-cli).

Pi loads Sci's TypeScript directly; there is no build or standalone command-line app. Packet and
quality commands run locally without invoking a model.

[Workflow](docs/workflow.md) · [Transfer](docs/transfer.md) · [Draft and quality](docs/quality.md)
· [Verification](docs/verification.md)
