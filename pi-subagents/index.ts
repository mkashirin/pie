import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import {
    defineTool,
    type ExtensionAPI,
    type ExtensionContext,
    type ExtensionToolContext,
    getAgentDir,
    type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { sanitizeDisplayText, ThemedText, ToolPreview } from "@pi-extensions/pi-kit";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { safeCallback } from "./src/callbacks.ts";
import { command, type CommandHost } from "./src/commands.ts";
import { normalizeJson } from "./src/json.ts";
import {
    classifications,
    type Configuration,
    groupedAgents,
    loadConfiguration,
    resolveAssignment,
    splitModel,
} from "./src/config.ts";
import {
    classify,
    Consent,
    type Identity,
    identity,
    policyDecision,
    specialistToolDenial,
} from "./src/policy.ts";
import { AgentCards } from "./src/presentation.ts";
import { collect, discoverProviders, STATUS, statusQuery } from "./src/role-providers.ts";
import {
    checkMutationPaths,
    isCallable,
    RunSchema,
    Runtime,
    type RuntimeHost,
} from "./src/runtime.ts";
import {
    addUsage,
    capText,
    emptyUsage,
    EVIDENCE_ENTRY,
    INFO_MESSAGE,
    initialState,
    Ledger,
    type LiveBatch,
    reportText,
    restore,
    STATE_ENTRY,
    WARNING_MESSAGE,
    webPacket,
} from "./src/state.ts";

import { showSettingsMenu } from "./src/settings-menu.ts";
import { compactText, FleetUI } from "./src/ui.ts";

function specialistDescriptions(config: Configuration): string {
    return groupedAgents(config).filter(({ group }) => group !== "master").map((
        { group, agents },
    ) => [`${group}:`, ...agents.map((d) => `- ${d.name} [${d.profile}]: ${d.description}`)].join(
        "\n",
    )).join("\n");
}

export default function Subagents(pi: ExtensionAPI) {
    let config: Configuration | undefined;
    const configurationUnavailable =
        "Agent configuration is unavailable; correct diagnostics then /subagents reload";
    let runtimeConflict: string | undefined;
    let stopped = false;
    let mode = initialState();
    let ledger = new Ledger();
    const internalSelection = new AsyncLocalStorage<boolean>();
    const consent = new Consent();
    const webIds = new Map<string, string>();
    const executionArgs = new Map<string, unknown>();
    let settingsMenu: AbortController | undefined;

    const closeSettingsMenu = () => {
        settingsMenu?.abort();
        settingsMenu = undefined;
    };

    const requireConfig = () => {
        if (!config) throw new Error(runtimeConflict ?? configurationUnavailable);
        return config;
    };
    const orchestrationEnabled = () => config !== undefined && mode.enabled;

    // Every negotiated runtime responds, including before startup and when unusable. A probe
    // at startup sees both factories even if Pi selects one of their command/tool registrations.
    pi.events.on(STATUS, (data) => {
        const query = statusQuery(data);
        if (!query) return;
        if (!config) {
            query.respond({
                version: 1,
                runtime: "unavailable",
                reason: stopped
                    ? "Subagents runtime shut down"
                    : runtimeConflict ?? configurationUnavailable,
            });
        } else {
            const { namespace } = query;
            const provider = namespace === undefined ? undefined : {
                namespace,
                roleIds: [...config.definitions.keys()].filter((name) =>
                    name.startsWith(`${namespace}:`)
                ),
                reason: config.providerIssues.get(namespace),
            };
            query.respond({ version: 1, runtime: "ready", ...(provider && { provider }) });
        }
    });

    const persist = () => pi.appendEntry(STATE_ENTRY, structuredClone(mode));

    const refresh = () => pi.setActiveTools(pi.getActiveTools()); // rebuild declarations, never activate unavailable tools

    const indicator = (ctx: ExtensionContext) => {
        if (ctx.mode === "tui") {
            ctx.ui.setStatus(
                "pi-subagents",
                orchestrationEnabled() ? "subagents: master" : undefined,
            );
        }
    };

    const foreground = (): Identity => ({
        agent: "master",
        runId: ledger.workflow,
        definition: requireConfig().definitions.get("master")!,
        writePaths: [],
    });

    const authorize = async (
        who: Identity,
        tool: ToolInfo,
        args: unknown,
        ctx: ExtensionContext,
        signal?: AbortSignal,
    ) => {
        if (signal?.aborted) return "Agent execution cancelled";
        const child = who.authorization !== undefined;
        const available = isCallable(tool, (name) => pi.getActiveTools().includes(name))
            || (!child && tool.exposure === "model-only"
                && pi.getActiveTools().includes(tool.name));
        if (!available) {
            return `${tool.name} is not callable/active in the parent session; this extension never activates tools`;
        }
        const d = requireConfig().definitions.get(who.agent);
        if (!d) return `Agent ${who.agent} is no longer defined`;
        const decision = policyDecision(requireConfig(), mode.settings, d, tool, child, args);
        if (decision.reason) return decision.reason;
        if (who.authorization) {
            const reason = specialistToolDenial(
                who.definition.profile,
                decision.capability,
                tool.name,
                who.authorization.slot === "exclusive"
                    && who.authorization.executeTools.has(tool.name),
            );
            if (reason) return reason;
        }
        if (
            decision.capability === "unknown"
            && !await consent.approve(who.agent, tool, args, ctx, signal)
        ) {
            return `${tool.name}: unknown side effects were not approved for ${who.agent}. Use /subagents classify ${tool.name} <capability> in trusted configuration, or interactive/RPC approval.`;
        }
        if (signal?.aborted) return "Agent execution cancelled";
        if (decision.capability === "write") {
            try {
                await checkMutationPaths(who, tool.name, args, ctx.cwd);
            } catch (error) {
                return String(error);
            }
        }
        return undefined;
    };

    const host: RuntimeHost = {
        pi,
        config: requireConfig,
        settings: () => mode.settings,
        ledger: () => ledger,
        authorize: (who, tool, args, ctx, signal) => authorize(who, tool, args, ctx, signal),
    };
    const runtime = new Runtime(host);
    const fleet = new FleetUI();

    const reload = async (ctx: ExtensionContext) => {
        closeSettingsMenu();
        fleet.reset();
        let responders = 0;
        collect(pi.events, STATUS, () => responders++);
        if (responders !== 1) {
            runtimeConflict =
                `Subagents runtime conflict (${responders} status responders); load exactly one updated Subagents runtime and use Pi /reload`;
            config = undefined;
            mode.enabled = false; // Do not persist a change to the restored branch.
            indicator(ctx);
            throw new Error(runtimeConflict);
        }
        const candidate = await loadConfiguration(getAgentDir(), ctx.cwd, ctx.isProjectTrusted());
        if (stopped) return;
        discoverProviders(pi.events, candidate);
        // Commit only fully parsed/validated configuration. A failed settings read retains the previous configuration.
        config = candidate;
        runtimeConflict = undefined;
        consent.clear();
        refresh();
        indicator(ctx);
    };

    const apply = async (ctx: ExtensionContext, restoring = false, signal?: AbortSignal) =>
        internalSelection.run(true, async () => {
            signal?.throwIfAborted();
            if (restoring) {
                if (!mode.previous) return;
                const restoreThinking = !mode.manualThinking
                    && pi.getThinkingLevel() === mode.applied?.thinking;
                if (
                    !mode.manualModel
                    && mode.applied?.model
                        === (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined)
                ) {
                    const [provider, id] = splitModel(mode.previous.model);
                    const model = ctx.modelRegistry.find(provider, id);
                    if (!model || !await pi.setModel(model)) {
                        throw new Error(
                            `Cannot restore ${mode.previous.model}; choose a model manually before disabling`,
                        );
                    }
                }
                signal?.throwIfAborted();
                if (restoreThinking) pi.setThinkingLevel(mode.previous.thinking as ThinkingLevel);
            } else {
                const assignment = await resolveAssignment(
                    requireConfig(),
                    mode.settings,
                    "master",
                    ctx,
                );
                signal?.throwIfAborted();
                if (!await pi.setModel(assignment.model)) {
                    throw new Error(
                        `Cannot select ${assignment.ref}; use /login ${assignment.model.provider}`,
                    );
                }
                signal?.throwIfAborted();
                pi.setThinkingLevel(assignment.thinking);
                mode.applied = { model: assignment.ref, thinking: pi.getThinkingLevel() };
                if (assignment.normalization && ctx.hasUI) {
                    ctx.ui.notify(assignment.normalization, "info");
                }
            }
            indicator(ctx);
        });

    const rebuild = async (ctx: ExtensionContext) => {
        fleet.reset();
        runtime.stop();
        consent.clear();
        webIds.clear();
        executionArgs.clear();
        const restored = restore(ctx.sessionManager.getBranch());
        mode = restored.mode;
        ledger = restored.ledger;
        await reload(ctx);
        indicator(ctx);
    };

    pi.on("session_start", async (_event, ctx) => {
        try {
            await rebuild(ctx);
        } catch (error) {
            ctx.ui.notify(`pi-subagents: ${String(error)}`, "error");
        }
    });
    pi.on("session_tree", async (_event, ctx) => {
        await rebuild(ctx);
    });
    pi.on("session_shutdown", () => {
        stopped = true;
        config = undefined;
        closeSettingsMenu();
        fleet.reset();
        runtime.stop();
        consent.clear();
        webIds.clear();
        executionArgs.clear();
    });
    pi.on("model_select", (event, ctx) => {
        if (!orchestrationEnabled() || internalSelection.getStore() || event.source === "restore") {
            return;
        }
        const entry = ((mode.settings.agents ??= {}).master ??= {});
        entry.model = `${event.model.provider}/${event.model.id}`;
        mode.manualModel = true;
        persist();
        indicator(ctx);
    });
    pi.on("thinking_level_select", (event) => {
        if (!orchestrationEnabled() || internalSelection.getStore()) return;
        ((mode.settings.agents ??= {}).master ??= {}).thinking = event.level;
        mode.manualThinking = true;
        persist();
    });
    pi.registerCommand("subagents", {
        description: "Subagents settings: orchestration, models and tool policies",
        handler: async (args, ctx) => {
            const verb = args.trim();
            try {
                if (runtimeConflict) throw new Error(runtimeConflict);
                if (verb === "reload" && !config) {
                    if (!ctx.isIdle() || runtime.busy) {
                        throw new Error("Reload requires an idle session");
                    }
                    await reload(ctx);
                    return;
                }
                const commandHost: CommandHost = {
                    pi,
                    config: requireConfig,
                    setConfig: (next) => {
                        config = next;
                    },
                    mode: () => mode,
                    persist,
                    refresh: () => {
                        refresh();
                        indicator(ctx);
                    },
                    clearConsent: () => consent.clear(),
                    reload,
                    busy: () => runtime.busy,
                    apply,
                };
                if (
                    (!verb || verb === "settings") && ctx.hasUI && ["tui", "rpc"].includes(ctx.mode)
                ) {
                    requireConfig();
                    if (settingsMenu) return;
                    const owner = settingsMenu = new AbortController();
                    try {
                        await showSettingsMenu(commandHost, ctx, owner.signal);
                    } finally {
                        if (settingsMenu === owner) closeSettingsMenu();
                    }
                } else await command(commandHost, args, ctx);
            } catch (error) {
                pi.sendMessage({
                    customType: INFO_MESSAGE,
                    content: `Subagents: ${String(error)}`,
                    display: true,
                }, { triggerTurn: false });
            }
        },
    });
    pi.on("before_agent_start", (event) => {
        ledger.newWorkflow();
        if (!orchestrationEnabled()) return;
        const d = requireConfig().definitions.get("master")!;
        event.systemPromptOptions.sections.subagents = `${
            [...new Set([d.core, d.prompt])].join("\n")
        }\n\nAvailable specialist definitions:\n${
            specialistDescriptions(requireConfig())
        }\n\nKeep normal conversation and user steering. The extension enforces tool policies, not a scripted workflow. Use returned run/evidence IDs in inputs for relevant review and validation.`;
    });
    pi.on("tool_call", async (event, ctx) => {
        const child = identity.getStore();
        // Unlike a parse failure, duplicate detection deliberately clears mode.enabled.
        if (!child && mode.enabled && !config) {
            return { block: true, reason: configurationUnavailable };
        }
        const who = child ?? (orchestrationEnabled() ? foreground() : undefined);
        if (!who) return;
        runtime.activity(who.runId, event.toolCallId, event.toolName, event.input, "pending");
        const info = pi.getAllTools().find((t) => t.name === event.toolName);
        if (!info) {
            runtime.activity(who.runId, event.toolCallId, event.toolName, event.input, "blocked");
            return { block: true, reason: `Unknown tool ${event.toolName}` };
        }
        const reason = await authorize(who, info, event.input, ctx, who.signal ?? ctx.signal);
        if (reason) {
            runtime.activity(who.runId, event.toolCallId, event.toolName, event.input, "blocked");
            return { block: true, reason };
        }
    });
    pi.on("tool_result", (event) => {
        if (!["openai_search", "web_action"].includes(event.toolName)) return;
        const who = identity.getStore();
        if (!who && !orchestrationEnabled()) return;
        const id = `evidence-${randomUUID()}`;
        webIds.set(event.toolCallId, id);
        return {
            content: [...event.content, {
                type: "text" as const,
                text:
                    `Evidence packet ID: ${id}. Retrieval is not proof or full-page inspection; preserve limitations.`,
            }],
            ...(event.structuredContent === undefined
                ? {}
                : { structuredContent: event.structuredContent }),
        };
    });
    pi.on("tool_execution_start", (event) => {
        const who = identity.getStore();
        if (who) {
            executionArgs.set(event.toolCallId, event.args);
            runtime.activity(who.runId, event.toolCallId, event.toolName, event.args, "running");
        }
    });
    pi.on("tool_execution_end", (event) => {
        const executed = executionArgs.has(event.toolCallId);
        const args = executionArgs.get(event.toolCallId);
        executionArgs.delete(event.toolCallId);
        const who = identity.getStore();
        const run = who ? ledger.runs.get(who.runId) : undefined;
        if (who) {
            runtime.activity(
                who.runId,
                event.toolCallId,
                event.toolName,
                args,
                event.isError ? (executed ? "failed" : "blocked") : "succeeded",
            );
        }
        if (who && run && config) {
            const info = pi.getAllTools().find((t) => t.name === event.toolName);
            const capability = info
                ? classify(info, classifications(config, mode.settings), args)
                : "unknown";
            run.toolActivity.push({ tool: event.toolName, capability, isError: event.isError });
            if (run.profile === "worker") {
                if (capability === "write" && (executed || !event.isError)) ledger.mutation(run);
                if (executed && (capability === "execute" || capability === "unknown")) {
                    run.uncertainShell = true;
                    ledger.mutation(run);
                }
            }
        }
        if (
            !["openai_search", "web_action"].includes(event.toolName)
            || (!who && !orchestrationEnabled())
        ) return;
        const packet = webPacket(
            who?.runId ?? ledger.workflow,
            event.toolName,
            event.result,
            event.isError,
        );
        packet.id = webIds.get(event.toolCallId) ?? packet.id;
        webIds.delete(event.toolCallId);
        ledger.evidence.set(packet.id, packet);
        if (run) run.evidence.push(packet);
        else pi.appendEntry(EVIDENCE_ENTRY, packet);
    });
    pi.on("agent_before_settle", (event) => {
        if (!orchestrationEnabled() || event.outcome !== "completed") return;
        const gaps = ledger.gaps();
        if (!gaps.length) return;
        const content = `Agent quality checks remain unresolved:\n${
            gaps.map((x) => `- ${x}`).join("\n")
        }\n${
            ledger.reminderUsed
                ? "No further automatic continuation will be requested. Do not claim clean review or grounded certainty; disclose these limitations."
                : "Perform relevant run-linked review/independent validation, repair, qualify, or explain the limitation. This is the only automatic reminder for this user workflow."
        }`;
        const continued = !ledger.reminderUsed;
        ledger.reminderUsed = true;
        return {
            entries: [{
                type: "custom_message" as const,
                customType: WARNING_MESSAGE,
                content,
                display: true,
                details: { gaps },
            }],
            continue: continued,
        };
    });
    const tool = defineTool({
        name: "subagents_run",
        label: "Subagents",
        exposure: "model-only",
        description:
            "Run isolated specialists in a bounded FIFO queue. Each worker-profile task (including Gardener) requires acceptance: 1–16 {id, assertion} criteria stating observable outcomes before work starts. Workers run exclusively, with optional writePaths mutation scope. Other roles inherit only active direct read tools and may run together; reviewers must explicitly request permitted execute tools in task.tools to run checks exclusively. task.tools is an exact replacement and can include callable deferred/codemode tools. After a worker settles, pass its run ID in inputs for reviewers to check issued criteria; link both the target and negative report IDs for a recheck. Sequence dependencies in later calls, not sibling tasks. Gardener is optional; coordinate any contextRequests with a scout and a fresh linked retry, or disclose the limitation. No recursion, background work or tool activation.",
        promptSnippet:
            "subagents_run: delegate scoped specialist tasks with isolated model contexts.",
        parameters: RunSchema,
        outputSchema: Type.Object({ results: Type.Array(Type.Any()), partial: Type.Boolean() }),
        prepareLoadout(loadout) {
            if (!config) return;
            const descriptions: Record<string, string> = {};
            if (!mode.enabled) {
                const original = loadout.registered.find((t) =>
                    t.name === "subagents_run"
                )?.description
                    ?? "Delegate specialist tasks.";
                descriptions.subagents_run = `${original}\nAvailable specialists:\n${
                    specialistDescriptions(config)
                }`;
                return { descriptions };
            }
            const d = config.definitions.get("master")!;
            const hiddenDeclarations: string[] = [];
            const registered = new Map(pi.getAllTools().map((tool) => [tool.name, tool]));
            for (const t of loadout.declared) {
                const info = registered.get(t.name);
                if (!info) continue;
                const decision = policyDecision(config, mode.settings, d, info, false);
                if (decision.reason) hiddenDeclarations.push(t.name);
                else if (decision.capability === "unknown") {
                    descriptions[t.name] =
                        `${t.description} Explicit user approval is required because side effects are unknown.`;
                }
            }
            return { hiddenDeclarations, descriptions };
        },
        async execute(id, args, signal, onUpdate, ctx: ExtensionToolContext) {
            requireConfig();
            const lease = fleet.begin(id, ctx);

            const cancel = () => lease.finish("cancelled");

            const publish = safeCallback("subagents_run partial onUpdate", onUpdate);
            signal?.addEventListener("abort", cancel, { once: true });
            try {
                if (signal?.aborted) cancel();
                const batch = await runtime.run(
                    args.tasks,
                    ctx,
                    signal,
                    onUpdate || (ctx.mode === "tui" && ctx.hasUI)
                        ? (partial) => {
                            lease.update(partial);
                            publish({
                                content: [{
                                    type: "text",
                                    text: partial.results.map((r) =>
                                        `${r.agent} ${r.status} ${r.model} ${r.lastActivity ?? ""}`
                                    ).join("\n"),
                                }],
                                details: partial,
                            });
                        }
                        : undefined,
                    lease.subscribeHeartbeat,
                );
                const usage = emptyUsage();
                batch.results.forEach((r) => addUsage(usage, r.usage));
                try {
                    return {
                        content: batch.results.map((r) => ({
                            type: "text" as const,
                            text: capText(reportText(r)).text,
                        })),
                        details: batch,
                        // Native JSON is faster for small/object-heavy results. The custom path
                        // pays off when it can avoid encoding sizable retrieval strings.
                        structuredContent: batch.results.some((r) =>
                                r.evidence.some((e) => e.text.length >= 4096)
                            )
                            ? normalizeJson(batch)
                            : JSON.parse(JSON.stringify(batch)),
                        usage,
                        isError: batch.results.every((r) => r.status !== "complete"),
                    };
                } catch (error) {
                    throw new Error(`Agent result serialization failed: ${String(error)}`);
                }
            } finally {
                signal?.removeEventListener("abort", cancel);
                lease.finish();
            }
        },
        renderCall(args, theme) {
            const tasks = Array.isArray(args?.tasks) ? args.tasks : [];
            const displayLimit = 8;
            const agents = tasks.slice(0, displayLimit).flatMap((task) =>
                typeof task?.agent === "string" ? [compactText(task.agent.slice(0, 80))] : []
            );
            return new ToolPreview({
                title: "subagents_run",
                target: agents.filter(Boolean).join(", ") || "...",
                detail: tasks.length > displayLimit
                    ? `+${tasks.length - displayLimit} more`
                    : undefined,
            }, theme);
        },
        renderResult(result, { expanded }, theme) {
            const batch = result.details as LiveBatch | undefined;
            if (!Array.isArray(batch?.results)) {
                return new ThemedText(() =>
                    compactText(
                        result.content.filter((p) => p.type === "text").map((p) => p.text).join(
                            "\n",
                        ),
                    )
                );
            }
            return new AgentCards(batch.results, theme, expanded);
        },
    });
    pi.registerTool(tool);
    for (
        const type of [
            INFO_MESSAGE,
            WARNING_MESSAGE,
            // Preserve rendering of notices stored by earlier versions.
            "pi-openai-subagents-info",
            "pi-openai-subagents-warning",
        ]
    ) {
        pi.registerMessageRenderer(
            type,
            (message, options) =>
                new ThemedText(
                    () =>
                        sanitizeDisplayText(
                            typeof message.content === "string"
                                ? message.content
                                : JSON.stringify(message.content),
                            { multiline: true, tabs: "space", controls: "space" },
                        ),
                    { outputPad: options?.outputPad ?? 1 },
                ),
        );
    }
}
