import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Configuration, type Definition, normalizeRole, ROLE_NAME } from "./config.ts";

// The public wire shapes and channel names are specified in docs/role-providers.md.
const DISCOVER = "pi-subagents:role-providers:discover";
export const STATUS = "pi-subagents:role-providers:status";
const VERSION = 1;

export function collect(
    events: ExtensionAPI["events"],
    channel: string,
    receive: (value: unknown) => void,
) {
    let respond: typeof receive | undefined = receive;
    try {
        events.emit(
            channel,
            Object.freeze({ version: VERSION, respond: (value: unknown) => respond?.(value) }),
        );
    } finally {
        respond = undefined;
    }
}

export function statusQuery(data: unknown) {
    const request = data as { version?: unknown; namespace?: unknown; respond?: unknown } | null;
    if (request?.version !== VERSION || typeof request.respond !== "function") return;
    const { namespace, respond } = request;
    if (namespace !== undefined && !isRoleName(namespace)) return;
    return { namespace, respond: respond as (value: unknown) => void };
}

function isRoleName(value: unknown): value is string {
    return typeof value === "string" && ROLE_NAME.test(value);
}

function dataField(value: unknown, key: string): unknown {
    return value !== null && typeof value === "object"
        ? Object.getOwnPropertyDescriptor(value, key)?.value
        : undefined;
}

function hasFields(value: unknown, fields: string[]) {
    if (value === null || typeof value !== "object") return false;
    const prototype = Object.getPrototypeOf(value);
    return (prototype === Object.prototype || prototype === null)
        && Reflect.ownKeys(value).length === fields.length
        && fields.every((key) => {
            const descriptor = Object.getOwnPropertyDescriptor(value, key);
            return descriptor?.enumerable && Object.hasOwn(descriptor, "value");
        });
}

function dataList(value: unknown): unknown[] | undefined {
    if (!Array.isArray(value) || Reflect.ownKeys(value).length !== value.length + 1) return;
    const result: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
        const item = dataField(value, String(i));
        if (item === undefined) return;
        result.push(item);
    }
    return result;
}

function definitions(value: unknown, namespace: string): Definition[] {
    if (!hasFields(value, ["version", "namespace", "roles"])) {
        throw new Error("invalid declaration fields");
    }
    if (dataField(value, "version") !== VERSION) {
        throw new Error("incompatible wire version (need v1)");
    }
    const roles = dataList(dataField(value, "roles"));
    if (!roles?.length) throw new Error("roles must be a nonempty array");
    const seen = new Set<string>();
    return roles.map((role) => {
        const fields = ["name", "description", "profile", "prompt", "maxTools"];
        if (!hasFields(role, fields) && !hasFields(role, [...fields, "reportKind"])) {
            throw new Error(
                "invalid role fields; expected name, description, profile, prompt, maxTools and optional reportKind",
            );
        }
        const name = dataField(role, "name");
        const description = dataField(role, "description");
        const profile = dataField(role, "profile");
        const prompt = dataField(role, "prompt");
        const maxTools = dataList(dataField(role, "maxTools"));
        if (!isRoleName(name) || seen.has(name)) {
            throw new Error("invalid or duplicate local role name");
        }
        seen.add(name);
        const policy = normalizeRole(profile, dataField(role, "reportKind"));
        if (!policy || policy.profile === "master") {
            throw new Error("invalid specialist profile/report kind");
        }
        if (
            typeof description !== "string" || !description.trim()
            || typeof prompt !== "string" || !prompt.trim()
        ) throw new Error("description and prompt must be nonblank strings");
        if (
            !maxTools?.every((tool): tool is string =>
                typeof tool === "string" && !!tool && !/\s/.test(tool)
            ) || new Set(maxTools).size !== maxTools.length
        ) throw new Error("maxTools must be an explicit array of unique tool names");
        return {
            name: `${namespace}:${name}`,
            description,
            ...policy,
            prompt,
            core: "", // The runtime supplies the bundled core for the report kind or worker profile.
            maxTools,
            source: `role provider ${namespace}`,
        };
    });
}

export function discoverProviders(events: ExtensionAPI["events"], config: Configuration) {
    const admitted = new Map<string, Definition[]>();
    const seen = new Set<string>();
    const issues = config.providerIssues;
    collect(events, DISCOVER, (value) => {
        let namespace = "";
        try {
            const id = dataField(value, "namespace");
            if (!isRoleName(id)) throw new Error("invalid or missing namespace");
            namespace = id;
            if (seen.has(namespace)) throw new Error("duplicate namespace; load only one provider");
            seen.add(namespace);
            admitted.set(namespace, definitions(value, namespace));
        } catch (error) {
            admitted.delete(namespace);
            const label = namespace ? `Role provider ${namespace}` : "Unidentified role provider";
            issues.set(
                namespace,
                `${label} rejected: ${String(error)}. Correct the provider and /reload.`,
            );
        }
    });
    for (const roles of admitted.values()) {
        for (const role of roles) config.definitions.set(role.name, role);
    }
}
