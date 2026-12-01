import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type {
    ExtensionAPI,
    ExtensionCommandContext,
    ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
    agentUnavailable,
    type Assignment,
    assignmentFor,
    canonicalAgentName,
    type Capability,
    CLASSES,
    type Configuration,
    field,
    groupedAgents,
    LEVELS,
    resolveAssignment,
    saveSettings,
    type SessionSettings,
    toolList,
    validateSettings,
} from "./config.ts";
import { policyDecision, specialistToolDenial } from "./policy.ts";
import { INFO_MESSAGE, type ModeState } from "./state.ts";

export const HELP =
    `/subagents settings|on|off|status|list|models|reload\n/subagents model <agent|default> <provider/model-id|reset> [--save]\n/subagents thinking <agent|default> <level|reset> [--save]\n/subagents tools <agent> [allow <tool,...>|deny <tool,...>|inherit] [--save]\n/subagents classify <tool> <read|write|execute|delegate|control|unknown|reset> [--save]`;
export interface CommandHost {
    pi: ExtensionAPI;
    config: () => Configuration;
    setConfig: (config: Configuration) => void;
    mode: () => ModeState;
    persist: () => void;
    refresh: () => void;
    clearConsent: () => void;
    reload: (ctx: ExtensionContext) => Promise<void>;
    busy: () => boolean;
    apply: (ctx: ExtensionContext, restoring?: boolean, signal?: AbortSignal) => Promise<void>;
}

function role(settings: SessionSettings, name: string): Assignment {
    if (name === "default") return settings.default ??= {};
    return (settings.agents ??= {})[name] ??= {};
}

function message(host: CommandHost, text: string) {
    host.pi.sendMessage({ customType: INFO_MESSAGE, content: text, display: true }, {
        triggerTurn: false,
    });
}

export type SettingChange =
    | { kind: "model"; name: string; value?: string }
    | { kind: "thinking"; name: string; value?: ThinkingLevel }
    | { kind: "tools"; name: string; list?: { key: "allowTools" | "denyTools"; names: string[] } }
    | { kind: "classify"; name: string; value?: Capability };

function requireIdle(host: CommandHost, ctx: ExtensionContext, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!ctx.isIdle() || host.busy()) {
        throw new Error("Execution settings can change only while idle");
    }
}

export async function command(
    host: CommandHost,
    args: string,
    ctx: ExtensionCommandContext,
    signal?: AbortSignal,
) {
    const tokens = args.trim().split(/\s+/).filter(Boolean);
    const save = tokens.includes("--save");
    const p = tokens.filter((x) => x !== "--save");
    const [verb = "status", name, value, extra] = p;
    const config = host.config();
    const mode = host.mode();

    const requireAgent = (agent: string | undefined, allowDefault = false) => {
        const canonical = canonicalAgentName(agent ?? "");
        if (!config.definitions.has(canonical) && !(allowDefault && canonical === "default")) {
            throw new Error(agentUnavailable(config, canonical));
        }
        return canonical;
    };

    const mutating = ["on", "off", "reload", "model", "thinking", "classify"].includes(verb)
        || (verb === "tools" && value !== undefined);
    if (mutating) requireIdle(host, ctx, signal);
    if (verb === "status" || (verb === "settings" && p.length === 1 && !save)) {
        message(
            host,
            `Orchestration ${
                mode.enabled ? "on" : "off"
            }. Specialists use isolated contexts and shared parent tools/workspace.\n${HELP}`,
        );
        return;
    }
    if (verb === "list") {
        message(
            host,
            [
                ...groupedAgents(config).map(({ group, agents }) =>
                    [
                        `${group}:`,
                        ...agents.map((d) =>
                            `  ${d.name} [${d.profile}] - ${d.description}\n    ${d.source}`
                        ),
                    ].join("\n")
                ),
                ...config.providerIssues.values(),
            ].join("\n\n"),
        );
        return;
    }
    if (verb === "models") {
        const lines: string[] = [];
        for (const d of config.definitions.values()) {
            const a = assignmentFor(config, mode.settings, d.name, ctx.model);
            try {
                const r = await resolveAssignment(config, mode.settings, d.name, ctx);
                lines.push(
                    `${d.name}: ${r.ref} (${r.modelSource}), thinking ${r.thinking} (${r.thinkingSource})${
                        r.normalization ? `; ${r.normalization}` : ""
                    }`,
                );
            } catch (error) {
                lines.push(
                    `${d.name}: ${
                        a.ref ?? "no model"
                    } (${a.modelSource}), thinking ${a.thinking} - ${String(error)}`,
                );
            }
        }
        message(host, lines.join("\n"));
        return;
    }
    if (verb === "tools" && value === undefined) {
        const agent = requireAgent(name);
        const d = config.definitions.get(agent)!;
        const active = new Set(host.pi.getActiveTools());
        const lines = host.pi.getAllTools().map((t) => {
            const available = ["codemode", "deferred"].includes(t.exposure)
                || (t.exposure === "direct" && active.has(t.name))
                || (agent === "master" && t.exposure === "model-only" && active.has(t.name));
            const child = d.profile !== "master";
            const { capability, reason } = policyDecision(config, mode.settings, d, t, child);
            const denial = child
                ? specialistToolDenial(d.profile, capability, t.name, true)
                : undefined;
            const access = !available ? "not callable" : reason ?? denial ?? (
                d.profile === "reviewer" && capability === "execute"
                    ? "explicit task.tools only (exclusive review)"
                    : child && t.exposure !== "direct"
                    ? "explicit task.tools only"
                    : "allowed"
            );
            return `${t.name}: ${capability} - ${access}${
                access !== "not callable" && !reason && !denial && capability === "unknown"
                    ? " (approval required)"
                    : ""
            }`;
        });
        message(
            host,
            `${agent} (${d.profile}): ${
                d.profile === "master" ? "foreground policy" : d.profile === "worker"
                    ? "inherits permitted active direct tools; always runs exclusively"
                    : "inherits permitted active direct read tools only"
            }.\nAllow: ${JSON.stringify(field(config, mode.settings, d, "allowTools"))}\nDeny: ${
                JSON.stringify(field(config, mode.settings, d, "denyTools"))
            }\n${lines.join("\n")}`,
        );
        return;
    }
    if (verb === "reload") {
        await host.reload(ctx);
        message(
            host,
            "Agent definitions/settings reloaded; session overrides retained, consent cleared.",
        );
        return;
    }
    if (verb === "on") {
        if (mode.enabled) {
            message(host, "Orchestration already on");
            return;
        }
        await resolveAssignment(config, mode.settings, "master", ctx);
        requireIdle(host, ctx, signal);
        if (!host.pi.getActiveTools().includes("subagents_run")) {
            throw new Error(
                "subagents_run is inactive; activate it through your Pi loadout before enabling orchestration",
            );
        }
        const previous = ctx.model
            ? {
                model: `${ctx.model.provider}/${ctx.model.id}`,
                thinking: host.pi.getThinkingLevel(),
            }
            : undefined;
        await host.apply(ctx, false, signal);
        signal?.throwIfAborted();
        mode.previous = previous;
        mode.enabled = true;
        mode.manualModel = false;
        mode.manualThinking = false;
        host.persist();
        host.refresh();
        message(
            host,
            "Orchestration on. Converse and steer normally; specialist delegation is available.",
        );
        return;
    }
    if (verb === "off") {
        if (!mode.enabled) {
            message(host, "Orchestration already off");
            return;
        }
        await host.apply(ctx, true, signal);
        signal?.throwIfAborted();
        mode.enabled = false;
        mode.previous = undefined;
        mode.applied = undefined;
        host.persist();
        host.refresh();
        message(
            host,
            "Orchestration off; previous model/thinking restored where not manually changed.",
        );
        return;
    }
    let change: SettingChange;
    if (verb === "model" || verb === "thinking") {
        if (!value || extra) throw new Error(HELP);
        const agent = requireAgent(name, true);
        if (verb === "model") {
            change = { kind: "model", name: agent, value: value === "reset" ? undefined : value };
        } else {
            if (value !== "reset" && !LEVELS.includes(value as ThinkingLevel)) {
                throw new Error(`Thinking levels: ${LEVELS.join(", ")}`);
            }
            change = {
                kind: "thinking",
                name: agent,
                value: value === "reset" ? undefined : value as ThinkingLevel,
            };
        }
    } else if (verb === "tools") {
        const agent = requireAgent(name);
        if (value === "inherit" && !extra) change = { kind: "tools", name: agent };
        else if ((value === "allow" || value === "deny") && extra && p.length === 4) {
            change = {
                kind: "tools",
                name: agent,
                list: {
                    key: value === "allow" ? "allowTools" : "denyTools",
                    names: toolList(extra, "tools"),
                },
            };
        } else throw new Error(HELP);
    } else if (verb === "classify") {
        if (!name || extra || (value !== "reset" && !CLASSES.includes(value as Capability))) {
            throw new Error(HELP);
        }
        change = {
            kind: "classify",
            name,
            value: value === "reset" ? undefined : value as Capability,
        };
    } else throw new Error(HELP);
    await updateSettings(host, ctx, change, save, signal);
    message(
        host,
        `${save ? "User default saved" : "Session override updated"}; use /subagents ${
            verb === "classify" || verb === "tools"
                ? `tools ${name === "default" ? "master" : change.name}`
                : "models"
        } to inspect effective precedence.`,
    );
}

/** Apply a single confirmed edit through the same validation and precedence for menu and CLI. */
export async function updateSettings(
    host: CommandHost,
    ctx: ExtensionContext,
    change: SettingChange,
    save: boolean,
    signal?: AbortSignal,
) {
    requireIdle(host, ctx, signal);
    const config = host.config();
    const mode = host.mode();
    const { kind, name } = change;
    if (
        kind !== "classify" && !config.definitions.has(name)
        && (kind === "tools" || name !== "default")
    ) {
        throw new Error(agentUnavailable(config, name));
    }
    const candidate = structuredClone(save ? config.user : mode.settings);
    const session = structuredClone(mode.settings);
    if (kind === "model" || kind === "thinking") {
        const { value } = change;
        if (value === undefined) delete role(candidate, name)[kind];
        else Object.assign(role(candidate, name), { [kind]: value });

        // Validate the requested value even when a higher-precedence assignment masks it.
        const validation = structuredClone(mode.settings);
        delete role(validation, name)[kind];
        const targets = name === "default" ? config.definitions.keys() : [name];
        const candidateConfig = save ? { ...config, user: candidate } : config;
        for (const target of targets) {
            signal?.throwIfAborted();
            if (value !== undefined) Object.assign(role(validation, target), { [kind]: value });
            await resolveAssignment(
                candidateConfig,
                value === undefined && !save ? candidate : validation,
                target,
                ctx,
                kind === "thinking" && value !== undefined,
            );
        }
        if (save) delete role(session, name)[kind];
    } else if (kind === "tools") {
        const target = role(candidate, name);
        if (change.list) {
            target[change.list.key] = change.list.names;
            if (save) delete role(session, name)[change.list.key];
        } else {
            delete target.allowTools;
            delete target.denyTools;
            if (save) {
                delete role(session, name).allowTools;
                delete role(session, name).denyTools;
            }
        }
    } else {
        if (change.value === undefined) delete candidate.classifications?.[name];
        else (candidate.classifications ??= {})[name] = change.value;
        if (save) delete session.classifications?.[name];
    }
    validateSettings(candidate);
    requireIdle(host, ctx, signal);
    if (save) {
        await saveSettings(getAgentDir(), candidate, () => requireIdle(host, ctx, signal));
        signal?.throwIfAborted();
        host.setConfig({ ...config, user: candidate });
        mode.settings = session;
    } else mode.settings = candidate;
    host.clearConsent();
    if (
        mode.enabled && (kind === "model" || kind === "thinking")
        && (name === "master" || name === "default")
    ) {
        await host.apply(ctx, false, signal);
    }
    signal?.throwIfAborted();
    host.persist();
    host.refresh();
}
