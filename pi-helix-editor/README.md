# Pi Helix Editor

Helix-style modal editing in Pi's **main prompt**: multiple selections, text objects, registers,
regex search, and macros. Pickers, dialogs, and the external editor are unchanged.

## Start editing

[Install the bundle](../README.md#install), then start Pi or run `/reload`. The prompt opens in
insert mode. Press `Escape` for normal mode; `/helix-editor` shows editor help.

| Key                     | Action                                                        |
| ----------------------- | ------------------------------------------------------------- |
| `h j k l`               | Move in normal mode                                           |
| `v`                     | Toggle selection extension                                    |
| `i`, `I`, `A`           | Insert, insert at first non-whitespace, or append at line end |
| `x`                     | Select the current line; repeat to extend downward            |
| `d c y p P`             | Delete, change, yank, or paste                                |
| `/`, `n`, `N`           | Search by regex; jump to the next or previous match           |
| `Shift+Enter`, `Ctrl+J` | Insert a newline in insert mode                               |
| `Tab`                   | Request path completion                                       |

Ordinary yank and paste use editor registers. Explicit `+` and `*` use the
[system clipboard or primary selection](docs/reference.md#clipboard).

[Editing reference](docs/reference.md) · [Binding inventory](reference/runtime-coverage.json) ·
[Third-party notices](THIRD_PARTY_NOTICES.md)
