# Pi Subagents

Delegate to specialists without leaving your Pi session. Each gets a fresh conversation and works
in the current project. The foreground chooses who runs and what to do with the results.

## Get started

[Install the bundle](../README.md#install), then start Pi or run `/reload`.

```text
/subagents
```

Open **Agent settings** and choose a group, or use **Shared defaults** to pick a model or thinking
level. Edit tool lists per agent, or set classifications from the main menu. Choose **This session
only** or **Save as user default** for each edit.

Unassigned specialists inherit Pi's active chat model. Research roles also need the tools from
[OpenAI Web](../pi-openai-web/README.md); their model can use another provider. Delegation works
with orchestration off. Use `/subagents status` for text help and current status.

## Choose an agent

| Group          | Agents                           | What they do                                          |
| -------------- | -------------------------------- | ----------------------------------------------------- |
| **Researcher** | `scout`, `researcher`            | Explore code or gather evidence                       |
| **Worker**     | `worker`, `gardener`, `designer` | Implement, clean up, or work on the design system     |
| **Validator**  | `reviewer`, `research-validator` | Independently check code or research claims           |
| **Master**     | `master`                         | Coordinate from the foreground; not a delegated agent |

> Ask a scout to map cancellation, assign a worker a fix with observable acceptance criteria, then
> have a reviewer check those criteria.

Each new worker task needs acceptance criteria. Workers and executable reviews run one at a time;
read-only reviews and discovery can run together. Pass settled run IDs in `inputs` to link later
tasks.

[Commands and workflows](docs/reference.md) ·
[Settings and definitions](docs/reference.md#settings-and-definitions) ·
[Role-provider protocol](docs/role-providers.md)
