import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
    defineMenu,
    inlineText,
    type MenuScreen,
    modelChoiceItems,
    runMenu,
} from "@pi-extensions/pi-kit";
import { command, type CommandHost, type SettingChange, updateSettings } from "./commands.ts";
import {
    type AgentGroup,
    assignmentFor,
    type Capability,
    CLASSES,
    classifications,
    field,
    groupedAgents,
    isPhysical,
    LEVELS,
    splitModel,
    supportedThinking,
} from "./config.ts";
import { classify, hardClass } from "./policy.ts";

type ToolList = "allowTools" | "denyTools";
const listLabel = { allowTools: "Allow list", denyTools: "Deny list" };
const groupLabel: Record<AgentGroup, string> = {
    researcher: "Researcher",
    worker: "Worker",
    validator: "Validator",
    master: "Master",
};

export function showSettingsMenu(
    host: CommandHost,
    ctx: ExtensionCommandContext,
    owner: AbortSignal,
) {
    let target = "default";
    let group: AgentGroup = "researcher";
    let toolName = "";
    let toolList: ToolList = "allowTools";
    let selected = new Set<string>();
    let pending: { change: SettingChange; label: string } | undefined;
    let applying = false;
    const config = host.config;
    const session = () => host.mode().settings;
    const agent = () => config().definitions.get(target)!;
    const targetLabel = () => target === "default" ? "Shared defaults" : target;
    const overrides = () => classifications(config(), session());
    const toolClass = (name: string) =>
        classify(host.pi.getAllTools().find((tool) => tool.name === name) ?? { name }, overrides());
    const toolItems = (configured: string[]) => {
        const registered = new Map(host.pi.getAllTools().map((tool) => [tool.name, tool]));
        const classes = overrides();
        return [...new Set([...registered.keys(), ...configured])].sort().map((name) => ({
            id: name,
            label: name,
            description: classify(registered.get(name) ?? { name }, classes),
        }));
    };
    const effective = () => {
        const c = config();
        const s = session();
        if (target !== "default") {
            const a = assignmentFor(c, s, target, ctx.model);
            return {
                model: a.ref ? `${a.ref} (${a.modelSource})` : "No model assigned",
                thinking: `${a.thinking} (${a.thinkingSource})`,
                ref: a.ref,
                level: a.thinking,
            };
        }
        const ref = s.default?.model ?? c.project.default?.model ?? c.user.default?.model;
        const level = s.default?.thinking ?? c.project.default?.thinking
            ?? c.user.default?.thinking;
        return {
            model: ref ?? "Active chat model",
            thinking: level ?? "high (initial)",
            ref,
            level,
        };
    };
    const stage = (change: SettingChange) => {
        const { kind, name } = change;
        const label = kind === "tools"
            ? change.list
                ? `${listLabel[change.list.key]}: ${change.list.names.join(", ") || "none"}`
                : "Reset both tool lists"
            : `${{ model: "Model", thinking: "Thinking", classify: "Classification" }[kind]}: ${
                change.value ?? "Reset override"
            }`;
        pending = {
            change,
            label: `${
                name === "default" && kind !== "classify" ? "Shared defaults" : name
            } · ${label}`,
        };
        return { kind: "navigate" as const, to: "scope" };
    };
    const openList = (key: ToolList) => {
        toolList = key;
        selected = new Set(field(config(), session(), agent(), key).value);
        return { kind: "navigate" as const, to: "toolList" };
    };
    const attempt = async (signal: AbortSignal, apply: () => Promise<void>) => {
        if (signal.aborted) return false;
        // Back can leave a screen while its confirmed change is still being validated.
        if (applying) {
            ctx.ui.notify("Another settings change is still in progress", "warning");
            return false;
        }
        applying = true;
        try {
            await apply();
            return !signal.aborted;
        } catch (error) {
            if (!signal.aborted) ctx.ui.notify(inlineText(String(error)), "error");
            return false;
        } finally {
            applying = false;
        }
    };

    const menu = defineMenu({
        start: "main",
        screens: {
            main: () => ({
                kind: "actions",
                title: "Subagents settings",
                items: [
                    { id: "default", label: "Shared defaults", action: "target" },
                    { id: "agents", label: "Agent settings", to: "groups" },
                    { id: "classify", label: "Tool classifications", to: "classifications" },
                ],
                actions: [
                    {
                        id: "orchestration",
                        label: host.mode().enabled
                            ? "Disable orchestration"
                            : "Enable orchestration",
                        action: "orchestration",
                    },
                ],
            }),
            groups: () => ({
                kind: "actions",
                title: "Agent settings · Groups",
                items: groupedAgents(config()).map(({ group, agents }) => ({
                    id: group,
                    label: groupLabel[group],
                    description: group === "master"
                        ? "Foreground agent"
                        : agents.map((agent) => agent.name).join(", "),
                    action: "group",
                })),
            }),
            agents: () => ({
                kind: "choice",
                title: `Agent settings · ${groupLabel[group]}`,
                action: "target",
                enableSearch: true,
                items: (groupedAgents(config()).find((entry) =>
                    entry.group === group
                )?.agents ?? [])
                    .map((agent) => ({
                        id: agent.name,
                        label: agent.name,
                        description: agent.description,
                        searchText: agent.profile,
                    })),
            }),
            assignment: () => {
                const current = effective();
                return {
                    kind: "actions",
                    title: targetLabel(),
                    lines: [`Model: ${current.model}`, `Thinking: ${current.thinking}`],
                    items: [
                        { id: "model", label: "Model", to: "models" },
                        { id: "thinking", label: "Thinking level", to: "thinking" },
                        ...(target === "default"
                            ? []
                            : [{ id: "tools", label: "Tool policy", to: "tools" }]),
                    ],
                };
            },
            models: () => {
                const current = effective();
                const models = ctx.modelRegistry.getAvailable().filter(isPhysical);
                return {
                    kind: "choice",
                    title: `${targetLabel()} · Model`,
                    lines: models.length
                        ? [current.model]
                        : [current.model, "No chat models available. Check /login or /model."],
                    enableSearch: true,
                    action: "model",
                    currentItemId: current.ref ?? "reset",
                    items: [
                        { id: "reset", label: "Reset model override" },
                        ...modelChoiceItems(models),
                    ],
                };
            },
            thinking: () => {
                const current = effective();
                const model = target !== "default" && current.ref
                    ? ctx.modelRegistry.find(...splitModel(current.ref))
                    : undefined;
                return {
                    kind: "choice",
                    title: `${targetLabel()} · Thinking level`,
                    lines: [current.thinking],
                    action: "thinking",
                    currentItemId: current.level ?? "reset",
                    items: [
                        { id: "reset", label: "Reset thinking override" },
                        ...(model ? supportedThinking(model) : LEVELS).map((id) => ({
                            id,
                            label: id,
                        })),
                    ],
                };
            },
            tools: () => ({
                kind: "actions",
                title: `${target} · Tool policy`,
                lines: (["allowTools", "denyTools"] as const).map((key) => {
                    const list = field(config(), session(), agent(), key);
                    return `${listLabel[key]}: ${
                        list.value
                            ? `${list.value.join(", ") || "none"} (${list.source})`
                            : "not set"
                    }`;
                }),
                items: [
                    { id: "allow", label: "Edit allow list", action: "allow" },
                    { id: "deny", label: "Edit deny list", action: "deny" },
                    { id: "inherit", label: "Reset both lists", action: "inherit" },
                ],
            }),
            toolList: (): MenuScreen => ({
                kind: "multiSelect",
                title: `${target} · ${listLabel[toolList]}`,
                lines: [
                    toolList === "allowTools"
                        ? "Only checked tools are eligible; an empty list allows none."
                        : "Checked tools are denied.",
                ],
                enableSearch: true,
                action: "tool",
                items: toolItems(field(config(), session(), agent(), toolList).value ?? []).map(
                    (item) => ({
                        ...item,
                        id: `tool:${item.id}`,
                        selected: selected.has(item.id),
                    }),
                ),
                actions: [{
                    id: "apply",
                    label: `Confirm selection (${selected.size})`,
                    action: "list",
                }],
            }),
            classifications: () => ({
                kind: "choice",
                title: "Tool classifications",
                lines: ["Only tools with configurable classifications are listed."],
                enableSearch: true,
                action: "toolName",
                items: toolItems(Object.keys(overrides())).filter(({ id }) =>
                    !hardClass(id) && id !== "lsp_navigation"
                ),
            }),
            capability: () => ({
                kind: "choice",
                title: `${toolName} · Classification`,
                lines: [`Current: ${toolClass(toolName)}`],
                action: "classify",
                currentItemId: toolClass(toolName),
                items: [
                    { id: "reset", label: "Reset classification override" },
                    ...CLASSES.map((id) => ({ id, label: id })),
                ],
            }),
            scope: () => ({
                kind: "choice",
                title: "Apply change",
                lines: [pending!.label],
                action: "commit",
                items: [
                    { id: "session", label: "This session only" },
                    {
                        id: "user",
                        label: "Save as user default",
                        description: "Project settings still take precedence",
                    },
                ],
            }),
        },
        actions: {
            async orchestration({ signal }) {
                const verb = host.mode().enabled ? "off" : "on";
                const ok = await attempt(signal, () => command(host, verb, ctx, signal));
                return { kind: ok ? "stay" : "rejected" };
            },
            group({ itemId }) {
                group = itemId as AgentGroup;
                if (group === "master") {
                    target = "master";
                    return { kind: "navigate", to: "assignment" };
                }
                return { kind: "navigate", to: "agents" };
            },
            target({ itemId }) {
                target = itemId!;
                return { kind: "navigate", to: "assignment" };
            },
            model: ({ itemId }) =>
                stage({
                    kind: "model",
                    name: target,
                    value: itemId === "reset" ? undefined : itemId,
                }),
            thinking: ({ itemId }) =>
                stage({
                    kind: "thinking",
                    name: target,
                    value: itemId === "reset" ? undefined : itemId as typeof LEVELS[number],
                }),
            allow: () => openList("allowTools"),
            deny: () => openList("denyTools"),
            inherit: () => stage({ kind: "tools", name: target }),
            tool({ itemId, selected: checked }) {
                const name = itemId!.slice("tool:".length);
                if (checked) selected.add(name);
                else selected.delete(name);
                return { kind: "stay" };
            },
            list: () =>
                stage({
                    kind: "tools",
                    name: target,
                    list: { key: toolList, names: [...selected].sort() },
                }),
            toolName({ itemId }) {
                toolName = itemId!;
                return { kind: "navigate", to: "capability" };
            },
            classify: ({ itemId }) =>
                stage({
                    kind: "classify",
                    name: toolName,
                    value: itemId === "reset" ? undefined : itemId as Capability,
                }),
            async commit({ itemId, signal }) {
                const save = itemId === "user";
                const { change } = pending!;
                const ok = await attempt(
                    signal,
                    () => updateSettings(host, ctx, change, save, signal),
                );
                if (!ok) return { kind: "rejected" };
                ctx.ui.notify(save ? "Saved user default" : "Updated this session", "info");
                return { kind: "back" };
            },
        },
    });
    return runMenu(ctx, menu, { signal: owner, getState: session });
}
