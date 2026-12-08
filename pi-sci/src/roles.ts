import { type ExtensionAPI, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Subagents' public role-provider v1 wire protocol; no dependency on its source or modules.
const namespace = "pi-sci";
const draftRoles = ["writer", "visualizer", "editor"];
const agentsDir = fileURLToPath(new URL("../agents/", import.meta.url));

export function provideRoles(events: ExtensionAPI["events"]) {
    const roles = readdirSync(agentsDir).filter((entry) => entry.endsWith(".md")).sort().map(
        (entry) => {
            const path = join(agentsDir, entry);
            const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(
                readFileSync(path, "utf8"),
            );
            if (Object.hasOwn(frontmatter, "prompt")) {
                throw new Error(`${path}: put the prompt in the Markdown body, not frontmatter`);
            }
            return { ...frontmatter, prompt: body.trim() };
        },
    );
    events.on("pi-subagents:role-providers:discover", (data) => {
        const query = data as { version?: unknown; respond?: unknown } | null;
        if (query?.version !== 1 || typeof query.respond !== "function") return;
        query.respond(structuredClone({ version: 1, namespace, roles }));
    });
}

type Status = {
    version?: unknown;
    runtime?: unknown;
    reason?: unknown;
    provider?: { namespace?: unknown; roleIds?: unknown; reason?: unknown };
};

export function requireDraftRoles(events: ExtensionAPI["events"]) {
    let open = true;
    const responses: (Status | undefined)[] = [];
    try {
        events.emit(
            "pi-subagents:role-providers:status",
            Object.freeze({
                version: 1,
                namespace,
                respond(value: unknown) {
                    if (!open) return;
                    try {
                        responses.push(structuredClone(value) as Status);
                    } catch {
                        responses.push(undefined);
                    }
                },
            }),
        );
    } finally {
        open = false;
    }
    if (responses.length > 1) {
        throw new Error(
            "Blocked: conflicting Subagents runtimes; load exactly one updated copy and use Pi /reload",
        );
    }
    if (!responses.length) {
        throw new Error(
            "Blocked: no Subagents role-provider status; load one v1-compatible Subagents runtime and use Pi /reload",
        );
    }
    const status = responses[0];
    if (status?.version !== 1 || (status.runtime !== "ready" && status.runtime !== "unavailable")) {
        throw new Error(
            "Blocked: incompatible Subagents role-provider status; use a v1-compatible runtime and Pi /reload",
        );
    }
    if (status.runtime === "unavailable") {
        throw new Error(
            `Blocked: Subagents runtime unavailable. ${
                typeof status.reason === "string"
                    ? status.reason
                    : "Check Pi diagnostics and /subagents reload."
            }`,
        );
    }
    const provider = status.provider;
    if (provider?.namespace === namespace && typeof provider.reason === "string") {
        throw new Error(`Blocked: ${provider.reason}`);
    }
    const expected = draftRoles.map((name) => `${namespace}:${name}`);
    const roleIds = provider?.roleIds;
    if (
        provider?.namespace !== namespace || provider.reason !== undefined
        || !Array.isArray(roleIds)
        || ![...roleIds].every((id) =>
            typeof id === "string" && /^pi-sci:[a-z][a-z0-9-]{0,63}$/.test(id)
        )
        || new Set(roleIds).size !== roleIds.length || !expected.every((id) => roleIds.includes(id))
    ) {
        throw new Error(
            `Blocked: ${namespace} provider unavailable; require ${
                expected.join(", ")
            }. Check /subagents list, load Sci and Subagents from the same updated checkout, then use Pi /reload.`,
        );
    }
}
