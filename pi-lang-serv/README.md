# Pi Lang Serv

Run language-server diagnostics from Pi or preview a source action before applying it.

## Configure a server

[Install the bundle](../README.md#install), then install a language server separately. For example,
with `typescript-language-server` on your PATH, put this in your agent directory's
`pi-lang-serv.json`:

```json
{
  "servers": {
    "typescript": {
      "command": ["typescript-language-server", "--stdio"],
      "extensions": [".ts", ".tsx", ".js", ".jsx"],
      "skipDirectories": ["node_modules", ".git"]
    }
  }
}
```

Run `/lang-serv status` to check configuration and executable availability without starting
servers.

## Use it

| Tool              | Use                                                         |
| ----------------- | ----------------------------------------------------------- |
| `lsp_diagnostics` | Collect findings from the matching servers                  |
| `lsp_fix`         | Preview a single-file action; apply only with `write: true` |

> Check `src/example.ts` and preview organize-imports. Don't write yet.

An incomplete diagnostics run isn't a clean bill of health. After applying a fix, inspect the diff
and run the project's usual compiler and tests.

[Server configuration](docs/reference.md#configuration) ·
[Tool reference](docs/reference.md#tool-contracts)
