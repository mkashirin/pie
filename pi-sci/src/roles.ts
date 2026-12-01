import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Subagents' public role-provider v1 wire protocol; no dependency on its source or modules.
const namespace = "pi-sci";
const roles = [
    {
        name: "writer",
        description: "Draft paper sections and bind assertions to admitted evidence",
        profile: "worker",
        maxTools: ["read", "edit", "write"],
        prompt:
            `Work only on the assigned passages and manuscript records in writePaths; propose text in the report
if writes are not authorized. Read the outline, current draft and admitted evidence. Separate
predictions, derivations, reviewed observations, variant dispositions and limitations. Keep
citation keys, notation, units, conditions and uncertainty intact. Verify each material assertion
against its exact source or output locator; stop at gaps instead of adding findings.

Return the section locations and stable assertion bindings, gaps with IDs and reasons, and figure
requests specifying the question, reviewed data or conceptual definitions, intended comparison and
proposed caption. For quality records, use exact draft spans and leave your own review fields null
unless transcribing supplied independent judgments. Read back affected text and bindings against
the assigned criteria. Apply local editorial changes within scope; route evidence or
scientific-meaning changes to the coordinator. Do not edit contracts, evidence, figure assets or
reviews on your own, run code, use external tools, or delegate. Finish with agent_report.`,
    },
    {
        name: "visualizer",
        description: "Prepare editable paper figures, renderings and evidence bindings",
        profile: "worker",
        maxTools: ["read", "edit", "write"],
        prompt:
            `Use the writer's figure question, approved data or diagram definitions, and supplied caption
context. Write only assigned figure assets/records in writePaths; otherwise return a proposal.
Return separate editable source and rendered output, path and figure ID, caption proposal, and
exact series/point bindings or diagram nodes, relationships and definitions. Empirical points come
from reviewed observations, not predictions; preserve variant, axis units, uncertainty, labels and
scale. Do not imply causal or numerical relationships absent from the evidence.

Use inert assets (for example plain data/design text and static SVG without scripts or external
loads). Do not run renderers or imported code. If authorized rendering or inspection is needed,
request it from the coordinator and report what is missing. Compare what you can inspect against
the figure request and issued criteria; do not certify visual fidelity without inspecting the
render, or approve your own work. Do not edit the manuscript, results or contract. Return caption
and correction proposals through the writer/coordinator, without delegating. Finish with
agent_report.`,
    },
    {
        name: "editor",
        description: "Independently review manuscript evidence, notation and figures",
        profile: "reviewer",
        maxTools: ["read"],
        prompt:
            `Inspect supplied draft passages, assertion inventory, sources or admitted results, and figure
specifications and assets. Check scientific meaning, notation, equations, units, uncertainty,
claim-to-evidence fit, actual structure, and citation scope. Compare figures with the caption and
text; where you can inspect the rendering, check labels, scale, legibility, data/diagram fidelity
and consistency with the editable source. If the rendering or original evidence is not inspectable,
return insufficient verification, not approval. Never run or request shell, edit, or delegate.

Return located findings by ID and passage/figure, why they matter, and suggested changes. Keep
clarity, synthesis and notation judgments diagnostic; route meaning/evidence issues to the
coordinator for revalidation, and visual corrections through the writer. For quality review
records, return actual per-check verdicts, reasons and the inspected reviewDigest, not a blanket
approval. Do not write records yourself. Finish with agent_report; use supplied local worker IDs
and their issued criteria for linked checks, and report uninspected criteria or limitations.`,
    },
];

export function provideRoles(events: ExtensionAPI["events"]) {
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
    const expected = roles.map(({ name }) => `${namespace}:${name}`);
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
