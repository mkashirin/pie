# Pi extensions

Six extensions for [Pi](https://pi.dev/), loaded directly from TypeScript.

| Extension                                 | Start here           | What it adds                                                    |
| ----------------------------------------- | -------------------- | --------------------------------------------------------------- |
| [Helix Editor](pi-helix-editor/README.md) | `/helix-editor`      | Modal editing, multiple selections, and registers in the prompt |
| [Subagents](pi-subagents/README.md)       | `/subagents`         | Specialist delegation and independent review                    |
| [OpenAI Multi](pi-openai-multi/README.md) | `/openai-accounts`   | Explicit selection among ChatGPT accounts                       |
| [OpenAI Web](pi-openai-web/README.md)     | `/openai-web status` | Web search and public-page text extraction                      |
| [Lang Serv](pi-lang-serv/README.md)       | `/lang-serv status`  | Language-server diagnostics and single-file fix previews        |
| [Plan](pi-plan/README.md)                 | `/plan`              | Interactive planning and implementation handoff                 |

## Install

With Pi, Node.js **22.19+**, npm, and Git:

```sh
git clone https://github.com/mkashirin/pie.git ~/.pi/agent/extensions/pie
cd ~/.pi/agent/extensions/pie
./install.sh
```

Start Pi or run `/reload`. This checkout is auto-discovered; don't register a second copy. See
[installation and updates](docs/installation.md) for custom agent directories, other installation
methods, and loading the [bundled skills](docs/installation.md#using-skills).

**Upgrading?** Update explicit `--extension` paths to `pi-helix-editor/`, `pi-subagents/`, and
`pi-lang-serv/`. Rename any existing Lang Serv configuration to `pi-lang-serv.json` before
reloading. Use `/helix-editor` for editor help and `/lang-serv status` for language-server setup.

## Develop

Run `./install.sh --dev` and `npm run check` from the bundle root. See the
[development guide](docs/development.md), [agent guide](AGENTS.md), and the
[shared pi-kit workspace](docs/pi-kit.md).

[MIT license](LICENSE) · [Third-party editor notices](pi-helix-editor/THIRD_PARTY_NOTICES.md)
