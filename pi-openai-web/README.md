# Pi OpenAI Web

Search the web or read a specific public page from Pi. The two tools do different jobs:

| Tool            | Returns                                                              |
| --------------- | -------------------------------------------------------------------- |
| `openai_search` | OpenAI Responses search synthesis with citations and action metadata |
| `web_action`    | Extracted page text: open a URL or find a literal string             |

## Start using it

[Install the bundle](../README.md#install) and run `/openai-web status`. For search, sign in with
`/login openai` or select an account in [OpenAI Multi](../pi-openai-multi/README.md). Use an
eligible `openai` or `openai-multi` Responses model. Public-page reads need no login.

> Search for the latest upstream support policy, then open the official page and cite the relevant
> lines.

Use **live** freshness for recent information and **cached** for stable topics. Search citations
aren't a substitute for opening the source when the exact wording matters. Page reads don't render
JavaScript or operate a browser.

[Settings](docs/reference.md#configuration) · [Tool and evidence reference](docs/reference.md)
