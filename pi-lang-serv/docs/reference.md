# Pi Lang Serv configuration and execution reference

[Quick start](../README.md) · [Bundle development](../../docs/development.md)

## Configuration

[`src/config.ts`](../src/config.ts) loads `.pi/pi-lang-serv.json` from a trusted project if it
exists. Otherwise it checks `pi-lang-serv.json` in the agent directory. No other filenames are
read.

**First existing configuration wins, even if invalid or unreadable.** An invalid project
configuration does not fall back to the agent configuration.

Accepted shapes are a bare server map or `{ "servers": { ... }, "timeout": 20000 }`. Each server
requires a nonempty argv `command` (first element executable) and nonempty `extensions` list.
Optional fields:

| Field                    | Contract                                                                     |
| ------------------------ | ---------------------------------------------------------------------------- |
| `env`                    | String map passed to command resolution/execution. Never commit credentials. |
| `initialization`         | Object of server initialization options.                                     |
| `skipDirectories`        | Nonblank directory names, not paths; no separators, `.` or `..`.             |
| `diagnosticsSettleMs`    | Positive finite milliseconds for settling diagnostics.                       |
| `pushDiagnosticsGraceMs` | Positive finite milliseconds for push diagnostics.                           |
| `pullDiagnosticsGraceMs` | Positive finite milliseconds for pull diagnostics.                           |

Global `timeout` defaults to **20000 ms**; explicit timeout and all timing fields must be positive
finite numbers. Unknown fields and malformed values fail closed. Extension matching is
case-sensitive, adding a leading dot if absent. Example timing overrides:

```json
{
  "servers": {
    "typescript": {
      "command": ["typescript-language-server", "--stdio"],
      "extensions": [".ts", ".tsx", ".js", ".jsx"],
      "skipDirectories": ["node_modules", ".git"],
      "diagnosticsSettleMs": 250,
      "pushDiagnosticsGraceMs": 1000,
      "pullDiagnosticsGraceMs": 1000
    }
  },
  "timeout": 20000
}
```

[`src/command.ts`](../src/command.ts) resolves executables against PATH or configured relative
paths without shell evaluation. Windows command shims use cross-spawn. Install missing executables
yourself or change the configured command. `/lang-serv [status]` reports configuration and
availability without starting servers; it does not prove that a server will initialize
successfully.

Project configuration can execute arbitrary local programs. Trust it only after inspection. Servers
run with local permissions, may inspect project files, and can launch their own subprocesses. No
automatic server download, personal settings migration, or config rewriting is performed.

## Tool contracts

[`index.ts`](../index.ts) registers the tools and status renderer;
[`src/runtime.ts`](../src/runtime.ts) coordinates session lifetime, configuration, file routing,
clients, and results. [`src/client.ts`](../src/client.ts) owns protocol startup, diagnostics, and
shutdown; [`src/files.ts`](../src/files.ts) owns file selection.

- **`lsp_diagnostics`** accepts optional `root`, `paths`, `server` (one name or a nonempty array),
  and `limit` (integer **1–1000**). Routes by configured extension and uses all matching servers by
  default. String selections must be nonblank.
- **`lsp_fix`** requires nonblank `path`; optional `root`, one `server`, `kind`, and `write`.
  Default `kind` is `source.fixAll`; `source.organizeImports` is useful where supported. Default
  `write: false` previews. Select a single server when multiple match. `write: true` requests only
  safe application to the requested document, not arbitrary server commands or external edits.

### Results and completeness

[`src/results.ts`](../src/results.ts) defines the version-1 output packet and tool schemas. It
includes `tool`, `status`, request ID/timestamps/root, `routes`, `warnings`, numeric `summary`,
optional root `error` (`kind`, `message`), optional `fix`, `truncation`, and optional `artifacts`
(and `artifactError` if artifact creation fails). The same bounded packet appears in `details` and
`structuredContent`, with a declared output schema.

Status is `running`, `success`, `partial`, `failure`, or `cancelled`. Partial/failure/cancellation
set `isError`. Diagnostic findings are successful collection; incomplete routes are not a clean
workspace. A quiet server alone does not prove collection completeness. Read route/file `complete`,
errors, warnings, and truncation metadata rather than only counting findings.

### Safe fixes

[`src/fixes.ts`](../src/fixes.ts) rejects conflicting, stale, cross-file, resource, or unsupported
edits instead of partially applying an action. Server commands are not substitutes for text edits.
Preserve UTF-16 positions, BOMs, line endings, file identity/version checks, and atomic single-file
application when changing this code. No multi-file transaction or arbitrary workspace refactoring
is promised.

Transcript call previews show the requested target and distinguish preview from a write request;
the result reports whether a write actually happened. Server messages, diagnostic text, and code
actions are untrusted. Display rendering strips terminal controls and bidi overrides; sanitization
does not make a server trustworthy. Review diffs, rerun diagnostics, and run authoritative
compiler/tests after writes. A cancellation or failure can coexist with completed writes: inspect
`fix.written` and related metadata plus the file itself. Server success is not a semantic
correctness guarantee.

### Bounds and private artifacts

Model text is capped at **50 KiB / 2000 lines**, including the omission notice; structured output
is capped at **256 KiB**. On truncation, full reports (including previews) are retained in a
private OS temporary directory named `pi-lang-serv-*`, with files mode **0600**. Paths are local;
no artifact upload occurs. Reports may contain sensitive source code. Delete them when no longer
needed; OS cleanup determines retention, not durable session storage.

Bulky diagnostic/preview bodies are omitted before completeness, write, and error metadata.
Pathologically oversized metadata is bounded in the returned view, retaining small outcome records
and a model-facing artifact path. Truncation preserves original status, including success after a
committed write. Missing artifact/error information must not be interpreted as a complete
untruncated report.

## Development and rollout

After `./install.sh --dev` at the bundle root, run there:

```sh
npm run check:lsp
npm run smoke:bundle
```

The normal child gate runs formatting, TypeScript, and `node --test tests/*.test.mjs`. Offline
fixtures cover configuration/command resolution, files, client/runtime integration, safe fixes,
results bounds, and presentation. No paid model or real language server is needed for fixtures.

The [bundle startup checks](../../docs/development.md#what-checks-cover) exercise Pi discovery
separately from Lang Serv behavior. Test real configured servers and terminal rendering separately.

### Cutover and rollback

Point explicit registrations and package filters to `pi-lang-serv/index.ts`. Remove other LSP
provider registrations so only one provider loads. If your existing configuration uses a different
filename, rename it to `pi-lang-serv.json` in the same directory without changing its contents.
Reload Pi and run `/lang-serv status` to confirm the selected file. Check diagnostics on a small
project before enabling writes.

To roll back, disable the bundle's `pi-lang-serv/index.ts` entrypoint, restore your previous LSP
provider registration, and rename the configuration back if the old provider requires it. Reload
Pi. Do not load both providers. Configuration is neither migrated nor deleted automatically.

## Licensing

Local release **0.1.0**, MIT ([LICENSE](../LICENSE)).

Pinned runtime dependencies: `vscode-jsonrpc` **8.2.0**, `vscode-languageserver-protocol`
**3.17.5** (MIT, Microsoft), and `cross-spawn` **7.0.6** (MIT). Transitive
`vscode-languageserver-types` is MIT. Retain dependency license notices when redistributing
installed dependencies. Pi/TypeBox remain host peers, not bundled copies. Servers have independent
licenses and installation requirements.
