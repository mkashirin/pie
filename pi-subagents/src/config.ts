import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { type Api, getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai";
import { type ExtensionContext, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AGY_PROVIDER, agyModel, agyThinking, findAgy } from "./agy.ts";

export const AGENT_GROUPS = ["researcher", "worker", "validator", "master"] as const;
export type AgentGroup = typeof AGENT_GROUPS[number];
export type Profile = AgentGroup;
export type ReportKind = "inspection" | "research" | "review" | "fact-check";
export interface RolePolicy {
    profile: Profile;
    reportKind?: ReportKind;
}

/** Older profile names retain their report and permission contracts on load. */
export function normalizeRole(value: unknown, reportKind?: unknown): RolePolicy | undefined {
    switch (value) {
        case "scout":
        case "researcher": {
            const kind = reportKind === undefined
                ? (value === "scout" ? "inspection" : "research")
                : reportKind;
            if (kind === "inspection" || (value === "researcher" && kind === "research")) {
                return { profile: "researcher", reportKind: kind };
            }
            return;
        }
        case "reviewer":
        case "research-validator":
        case "validator": {
            const kind = reportKind === undefined
                ? (value === "research-validator" ? "fact-check" : "review")
                : reportKind;
            if (
                (kind === "review" && value !== "research-validator")
                || (kind === "fact-check" && value !== "reviewer")
            ) return { profile: "validator", reportKind: kind };
            return;
        }
        case "worker":
            return reportKind === undefined ? { profile: "worker" } : undefined;
        case "orchestrator":
        case "master":
            return reportKind === undefined ? { profile: "master" } : undefined;
    }
}

export function groupedAgents(config: Configuration) {
    const definitions = [...config.definitions.values()];
    const order = [
        "scout",
        "researcher",
        "worker",
        "gardener",
        "designer",
        "reviewer",
        "research-validator",
        "master",
    ];
    const rank = (name: string) => order.includes(name) ? order.indexOf(name) : order.length;
    return AGENT_GROUPS.map((group) => ({
        group,
        agents: definitions.filter((agent) => agent.profile === group).sort((a, b) =>
            rank(a.name) - rank(b.name)
        ),
    }));
}

export function canonicalAgentName(name: string): string {
    return name === "orchestrator" ? "master" : name;
}

/** Normalize both saved preferences and restored branches, preferring an explicit master entry. */
export function migrateAgentNames<T extends Settings>(settings: T): T {
    if (!settings.agents || !Object.hasOwn(settings.agents, "orchestrator")) return settings;
    const { orchestrator, ...agents } = settings.agents;
    return { ...settings, agents: { ...agents, master: agents.master ?? orchestrator } };
}
export const CLASSES = ["read", "write", "execute", "delegate", "control", "unknown"] as const;
export type Capability = typeof CLASSES[number];
export const LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export interface Assignment {
    model?: string;
    thinking?: ThinkingLevel;
    allowTools?: string[];
    denyTools?: string[];
}
export interface Settings {
    default?: Assignment;
    agents?: Record<string, Assignment>;
    classifications?: Record<string, Capability>;
    maxTasks?: number;
    concurrency?: number;
    maxTurns?: number;
    timeoutMs?: number;
}
export interface Definition extends Assignment, RolePolicy {
    name: string;
    description: string;
    prompt: string;
    core: string;
    source: string;
    maxTools?: readonly string[];
}
export interface Configuration {
    definitions: Map<string, Definition>;
    providerIssues: Map<string, string>;
    user: Settings;
    project: Settings;
}
export interface SessionSettings extends Settings {}
export const DEFAULT_LIMITS = { maxTasks: 8, concurrency: 4, maxTurns: 24, timeoutMs: 600_000 };
export const bundledDir = fileURLToPath(new URL("../agents/", import.meta.url));
const NAME = /^[a-z][a-z0-9-]*$/;
export const ROLE_NAME = /^[a-z][a-z0-9-]{0,63}$/;
const QUALIFIED_NAME = /^([a-z][a-z0-9-]{0,63}):[a-z][a-z0-9-]{0,63}$/;

function object(value: unknown, label: string): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`${label}: expected object`);
    }
    return value as Record<string, unknown>;
}

function keys(value: Record<string, unknown>, allowed: string[], label: string) {
    for (const key of Object.keys(value)) {
        if (!allowed.includes(key)) throw new Error(`${label}: unknown field ${key}`);
    }
}

export function splitModel(ref: string): [string, string] {
    const slash = ref.indexOf("/");
    if (slash < 1 || slash === ref.length - 1 || /\s/.test(ref)) {
        throw new Error("Model must be provider/model-id");
    }
    return [ref.slice(0, slash), ref.slice(slash + 1)];
}

export function toolList(value: unknown, label: string): string[] {
    const list = typeof value === "string"
        ? value.split(",").map((x) => x.trim()).filter(Boolean)
        : value;
    if (
        !Array.isArray(list) || list.some((x) => typeof x !== "string" || !x.trim() || /\s/.test(x))
    ) {
        throw new Error(`${label}: expected tool names`);
    }
    return [...new Set(list as string[])];
}

export function assignment(value: unknown, label: string): Assignment {
    const v = object(value, label);
    keys(v, ["model", "thinking", "allowTools", "denyTools"], label);
    const result: Assignment = {};
    if (v.model !== undefined) {
        if (typeof v.model !== "string") throw new Error(`${label}.model: expected string`);
        const [provider, id] = splitModel(v.model);
        if (provider === AGY_PROVIDER) agyModel(id);
        result.model = v.model;
    }
    if (v.thinking !== undefined) {
        if (!LEVELS.includes(v.thinking as ThinkingLevel)) {
            throw new Error(`${label}.thinking: invalid level`);
        }
        result.thinking = v.thinking as ThinkingLevel;
    }
    for (const key of ["allowTools", "denyTools"] as const) {
        if (v[key] !== undefined) result[key] = toolList(v[key], `${label}.${key}`);
    }
    return result;
}

export function validateSettings(value: unknown, label = "settings"): Settings {
    const v = object(value, label);
    keys(v, ["default", "agents", "classifications", ...Object.keys(DEFAULT_LIMITS)], label);
    const result: Settings = {};
    if (v.default !== undefined) result.default = assignment(v.default, `${label}.default`);
    if (v.agents !== undefined) {
        result.agents = {};
        for (const [name, entry] of Object.entries(object(v.agents, `${label}.agents`))) {
            if (!NAME.test(name) && !QUALIFIED_NAME.test(name)) {
                throw new Error(`${label}: invalid agent name ${name}`);
            }
            result.agents[name] = assignment(entry, `${label}.agents.${name}`);
        }
    }
    if (v.classifications !== undefined) {
        result.classifications = {};
        for (
            const [name, entry] of Object.entries(
                object(v.classifications, `${label}.classifications`),
            )
        ) {
            if (!name || !CLASSES.includes(entry as Capability)) {
                throw new Error(`${label}: invalid classification ${name}`);
            }
            result.classifications[name] = entry as Capability;
        }
    }
    for (const key of Object.keys(DEFAULT_LIMITS) as (keyof typeof DEFAULT_LIMITS)[]) {
        if (v[key] !== undefined) {
            if (!Number.isSafeInteger(v[key]) || (v[key] as number) < 1) {
                throw new Error(`${label}.${key}: expected positive integer`);
            }
            result[key] = v[key] as number;
        }
    }
    return migrateAgentNames(result);
}

const PACKAGE = "pi-subagents";
const LEGACY_PACKAGE = "pi-openai-subagents";
export const CONFIG_FILE = `${PACKAGE}.json`;

/** Only an absent path permits fallback; invalid canonical configuration must surface. */
async function readOptional<T>(read: () => Promise<T>): Promise<T | undefined> {
    try {
        return await read();
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
}

async function scopedSettings(dir: string): Promise<Settings> {
    for (const name of [CONFIG_FILE, `${LEGACY_PACKAGE}.json`]) {
        const path = join(dir, name);
        const text = await readOptional(() => readFile(path, "utf8"));
        if (text !== undefined) return validateSettings(JSON.parse(text), path);
    }
    return {};
}

async function definitions(
    dir: string,
    bundled: Map<string, Definition>,
    legacyDir?: string,
): Promise<Definition[]> {
    let entries = await readOptional(() => readdir(dir));
    if (!entries && legacyDir) {
        dir = legacyDir;
        entries = await readOptional(() => readdir(dir));
    }
    const result: Definition[] = [];
    const seen = new Set<string>();
    for (const entry of (entries ?? []).filter((name) => name.endsWith(".md")).sort()) {
        const path = join(dir, entry);
        const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(
            await readFile(path, "utf8"),
        );
        const v = object(frontmatter, path);
        keys(
            v,
            [
                "name",
                "description",
                "profile",
                "reportKind",
                "model",
                "thinking",
                "allowTools",
                "denyTools",
            ],
            path,
        );
        if (
            typeof v.name !== "string" || !NAME.test(v.name) || typeof v.description !== "string"
            || !v.description.trim() || !body.trim()
        ) throw new Error(`${path}: name, description and instructions are required`);
        const name = canonicalAgentName(v.name);
        if (seen.has(name)) throw new Error(`${dir}: duplicate agent ${name}`);
        seen.add(name);
        const base = bundled.get(name);
        const declaredProfile = v.profile ?? base?.profile;
        const inheritedKind = declaredProfile === base?.profile ? base?.reportKind : undefined;
        const role = normalizeRole(
            declaredProfile,
            Object.hasOwn(v, "reportKind") ? v.reportKind : inheritedKind,
        );
        if (
            !role
            || (base && (base.profile !== role.profile || base.reportKind !== role.reportKind))
            || (role.profile === "master" && name !== "master")
        ) {
            throw new Error(`${path}: invalid or changed base profile/report kind`);
        }
        const fields = Object.fromEntries(
            Object.entries(v).filter(([key]) =>
                ["model", "thinking", "allowTools", "denyTools"].includes(key)
            ),
        );
        result.push({
            ...assignment(fields, path),
            name,
            description: v.description,
            ...role,
            prompt: body.trim(),
            core: base?.core ?? "",
            source: path,
        });
    }
    return result;
}

export async function loadConfiguration(
    agentDir: string,
    cwd: string,
    trusted: boolean,
): Promise<Configuration> {
    const map = new Map<string, Definition>();
    for (const d of await definitions(bundledDir, map)) map.set(d.name, { ...d, core: d.prompt });
    const bundled = new Map(map);
    const dirs = [agentDir, ...(trusted ? [join(cwd, ".pi")] : [])];
    for (const dir of dirs) {
        for (
            const d of await definitions(
                join(dir, PACKAGE, "agents"),
                bundled,
                join(dir, LEGACY_PACKAGE, "agents"),
            )
        ) map.set(d.name, d);
    }
    const user = await scopedSettings(agentDir);
    const project = trusted ? await scopedSettings(join(cwd, ".pi")) : {};
    return { definitions: map, providerIssues: new Map(), user, project };
}

export async function saveSettings(
    agentDir: string,
    settings: Settings,
    beforePublish?: () => void,
): Promise<void> {
    const validated = validateSettings(settings);
    await mkdir(agentDir, { recursive: true });
    const path = join(agentDir, CONFIG_FILE);
    const tmp = `${path}.${randomUUID()}.tmp`;
    try {
        await writeFile(tmp, `${JSON.stringify(validated, null, 2)}\n`, { mode: 0o600 });
        beforePublish?.();
        await rename(tmp, path);
    } catch (error) {
        await rm(tmp, { force: true }).catch(() => {});
        throw error;
    }
}

export function field<K extends keyof Assignment>(
    config: Configuration,
    session: SessionSettings,
    d: Definition,
    key: K,
): { value: Assignment[K]; source: string } {
    const layers: [Assignment | undefined, string][] = [
        [session.agents?.[d.name], "session agent"],
        [config.project.agents?.[d.name], "project agent"],
        [config.user.agents?.[d.name], "user agent"],
        [d, d.source],
        [session.default, "session default"],
        [config.project.default, "project default"],
        [config.user.default, "user default"],
    ];
    for (const [value, source] of layers) {
        if (value?.[key] !== undefined) return { value: value[key], source };
    }
    return { value: undefined, source: "initial default" };
}

export function limits(config: Configuration) {
    return { ...DEFAULT_LIMITS, ...pickLimits(config.user), ...pickLimits(config.project) };
}

function pickLimits(settings: Settings) {
    return Object.fromEntries(
        Object.keys(DEFAULT_LIMITS).filter((k) => settings[k as keyof Settings] !== undefined).map(
            (k) => [k, settings[k as keyof Settings]],
        ),
    ) as Partial<typeof DEFAULT_LIMITS>;
}

export function classifications(config: Configuration, session: SessionSettings) {
    return {
        ...config.user.classifications,
        ...config.project.classifications,
        ...session.classifications,
    };
}

/** Children stream directly through the registry, not through Pi's virtual-model router. */
export function isPhysical(model: Model<Api>): boolean {
    return model.api !== "pi-virtual";
}

export function agentUnavailable(config: Configuration, name: string) {
    const namespace = QUALIFIED_NAME.exec(name)?.[1];
    if (!namespace) return `Unknown agent ${name}; use /subagents list`;
    return config.providerIssues.get(namespace)
        ?? `Unknown agent ${name}; check /subagents list and load a compatible ${namespace} provider, then /reload`;
}

export function assignmentFor(
    config: Configuration,
    session: SessionSettings,
    name: string,
    parent?: Model<Api>,
) {
    const d = config.definitions.get(name);
    if (!d) throw new Error(agentUnavailable(config, name));
    const m = field(config, session, d, "model");
    const t = field(config, session, d, "thinking");
    const active = parent && isPhysical(parent) ? `${parent.provider}/${parent.id}` : undefined;
    const ref = m.value ?? active;
    const cliThinking = m.value?.startsWith(`${AGY_PROVIDER}/`) ? agyThinking(m.value) : undefined;
    return {
        definition: d,
        ref,
        modelSource: m.value ? m.source : active ? "active model" : "unassigned",
        thinking: cliThinking ?? t.value ?? "high",
        thinkingSource: cliThinking ? "agy model ID" : t.source,
    };
}

export async function resolveAssignment(
    config: Configuration,
    session: SessionSettings,
    name: string,
    ctx: ExtensionContext,
    strictThinking = false,
) {
    const selected = assignmentFor(config, session, name, ctx.model);
    const { ref } = selected;
    if (!ref) {
        throw new Error(
            `No active physical chat model. Select one with /model or set /subagents model ${name} provider/model-id.`,
        );
    }
    const [provider, id] = splitModel(ref);
    if (provider === AGY_PROVIDER && selected.modelSource !== "active model") {
        if (selected.definition.profile === "master" || selected.modelSource.endsWith(" default")) {
            throw new Error("Assign agy models to individual specialists, not master or default.");
        }
        if (strictThinking) {
            throw new Error("For agy, select the desired effort using the exact model ID.");
        }
        if (!ctx.isProjectTrusted()) {
            throw new Error("agy delegation requires a trusted Pi workspace.");
        }
        return {
            ...selected,
            ref,
            model: agyModel(id),
            agyExecutable: await findAgy(),
            normalization: undefined,
        };
    }
    const model = ctx.modelRegistry.find(provider, id);
    if (!model || !isPhysical(model)) {
        throw new Error(
            `Physical chat model ${ref} is unavailable. Choose one with /subagents model ${name} provider/model-id.`,
        );
    }
    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    if (!auth.ok) {
        const guidance = provider === "openai-multi"
            ? "Use /openai-accounts to manage OpenAI accounts."
            : `Use /login ${provider}.`;
        throw new Error(`Model ${selected.ref}: ${auth.error}. ${guidance}`);
    }
    const supported = supportedThinking(model);
    const requested = selected.thinking;
    const thinking = supported.includes(requested)
        ? requested
        : supported.filter((x) => LEVELS.indexOf(x) <= LEVELS.indexOf(requested)).at(-1)
            ?? supported[0];
    if (strictThinking && thinking !== requested) {
        throw new Error(
            `${selected.ref} does not support ${requested}; supported: ${supported.join(", ")}`,
        );
    }
    return {
        ...selected,
        ref,
        model,
        thinking,
        agyExecutable: undefined,
        normalization: thinking !== requested
            ? `${requested} > ${thinking} for ${selected.ref}`
            : undefined,
    };
}

export function supportedThinking(model: Model<Api>): ThinkingLevel[] {
    return getSupportedThinkingLevels(model);
}
