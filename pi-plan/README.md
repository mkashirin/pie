# Pi Plan

Explore a project, answer focused questions, then review a plan before deciding whether to
implement it, save it, or export it.

## Start planning

[Install the bundle](../README.md#install), then run `/plan` for the menu or start with a request:

```text
/plan Explain the current design and propose a migration
```

Use `/plan settings` for planning defaults, implementation defaults, and file and shortcut
preferences. Choose the planning tools before starting if you need a different tool policy. In
questionnaires, use arrows and Enter or press an option number. **Other** accepts a custom answer.

## From plan to implementation

| Command               | Action                                                       |
| --------------------- | ------------------------------------------------------------ |
| `/plan tools`         | Choose the tools for the next planning workflow              |
| `/plan show`          | View the completed, saved, or active plan                    |
| `/plan implement`     | Start implementation of the current or saved plan            |
| `/plan save`          | Keep a plan for later                                        |
| `/plan export [path]` | Export to Markdown; defaults to `PLAN.md`                    |
| `/plan settings`      | Set model and thinking preferences and the optional shortcut |
| `/plan exit`          | Leave the active workflow                                    |

An ordinary request to “make a plan” doesn't activate Plan Mode.

[Workflow and settings reference](docs/reference.md) · [Development](../docs/development.md)
