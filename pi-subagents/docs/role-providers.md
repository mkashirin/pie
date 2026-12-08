# Subagents role-provider wire protocol (v1)

A trusted Pi extension can declare specialist roles without importing Subagents or sharing a
package instance. Use the two `pi.events` channels below. They carry declarations and read-only
status, not dispatch or authorization. The extension provider itself runs with Pi's normal code
trust; validation is not a sandbox for extensions.

## Discovery

Subscribe in the extension factory to `pi-subagents:role-providers:discover`. Subagents emits `{
version: 1, respond(declaration) }` after factories have loaded: at `session_start`, on branch
rebuild, and on a successful `/subagents reload` of settings. Respond **synchronously during
emit**, once per namespace; return values and responses after `await` are ignored. Both Pi 1.5.0
and 1.7.0 enter event-bus listeners synchronously. Pi clears subscriptions on runtime replacement;
providers are collected anew, not persisted in the session or registered by module imports.

```ts
pi.events.on("pi-subagents:role-providers:discover", (data) => {
    const request = data as { version: number; respond: (declaration: unknown) => void };
    if (request.version !== 1) return;
    request.respond({
        version: 1,
        namespace: "my-package",
        roles: [{
            name: "inspector",
            description: "Inspect the requested local record",
            profile: "validator",
            prompt: "Check the cited lines and report findings with exact locations.",
            maxTools: ["read"],
        }],
    });
});
```

The declaration and each role are plain records. `namespace` (provider ID) and each short local
`name` match `[a-z][a-z0-9-]{0,63}`; use a stable, distinct namespace. The full role ID is
`namespace:name`, case-sensitive. `roles` is a nonempty array with unique local names.
`description` and `prompt` are nonblank strings. Use `researcher`, `worker`, or `validator` for
`profile`. The optional `reportKind` selects `research` (default) or `inspection` for researchers,
and `review` (default) or `fact-check` for validators. Workers omit it. The runtime supplies the
matching bundled instructions. Older v1 declarations using role-specific profile names are still
accepted by the updated runtime. `maxTools` is a required array of distinct, nonempty tool names
with no whitespace; `[]` allows no parent tools. Both arrays contain only dense values. No
additional policy, settings, code, callbacks, or transport fields are accepted.

Providers such as Sci can load these fields from the shared
[Markdown agent format](reference.md#markdown-agent-definitions): put `maxTools` in the frontmatter
and send the Markdown body as `prompt`. Local assignment fields such as `model` and `allowTools` do
not belong in a provider declaration.

Subagents validates and copies each response at the point it is made. An invalid or incompatible
declaration rejects its entire namespace. Two declarations claiming the same namespace reject that
namespace, even if one is invalid; there is no load-order winner. Other namespaces and bare roles
remain usable. A declaration with no identifiable namespace produces a diagnostic but claims no
namespace. `/subagents list` shows admitted role IDs and rejected-provider diagnostics. Repair the
provider and use Pi `/reload` to replace the host runtime; `/subagents reload` can re-read settings
and rediscover already-loaded providers but cannot load new extensions.

## Status

Emit `pi-subagents:role-providers:status` with `{ version: 1, namespace?, respond(status) }`. The
optional namespace follows the declaration grammar. Collect only responses received before emit
returns; copy any data used later. Each participating Subagents runtime responds once, even if not
yet ready. The v1 response is:

```ts
type Status =
    | { version: 1; runtime: "unavailable"; reason: string }
    | {
        version: 1;
        runtime: "ready";
        provider?: { namespace: string; roleIds: string[]; reason?: string };
    };
```

A ready runtime includes `provider` only when queried with a namespace. No admitted roles means
`roleIds: []`; a rejection includes `reason`. Zero replies means no compatible status responder,
not approval. Reject incompatible responses and treat multiple responses as a runtime conflict. Do
not cache readiness: query just before acting and require the expected namespace and full role IDs.
Ready means the declarations are admitted, not that models, tools, or the project are available or
authorized.

Two updated Subagents runtimes detect each other through these status responders and both refuse
activation and dispatch, even if Pi chooses one registration. Existing branch entries are not
changed. Legacy runtimes do not negotiate; heed Pi's tool conflict diagnostics, and never combine
old/new or bundled/standalone copies. See
[local loading](../../docs/installation.md#opt-in-research-workflow).

## Assignments and dispatch

Use full provider IDs in `subagents_run` and `/subagents` role arguments. They are also valid in
session, user and trusted-project `agents` assignments.
[Field precedence](reference.md#settings-and-definitions) is unchanged; user and project Markdown
definitions remain bare-only. An assignment never defines a provider role. The effective allow/deny
fields only narrow the provider maximum, which also intersects the usual profile limits, callable
parent tools, host tool policy and mutation scopes. `agent_report` is still built into each child.
Provider roles use the same acceptance and linked review rules as other roles of their profile. No
direct dispatch API is provided.
