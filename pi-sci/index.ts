import console from "node:console";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { defineMenu, type MenuItem, runMenu, sanitizeTerminalText } from "@pi-extensions/pi-kit";
import {
    contractPath,
    localDirectory,
    paperStatus,
    qualityStatus,
    readReceipt,
    resultPath,
    saveQualityReport,
    type Selection,
    studyPath,
} from "./src/project.ts";
import { portablePath } from "./src/io.ts";
import {
    exportContract,
    importBundle,
    initStudy,
    inspectContractSource,
    loadStudy,
    registerContract,
    validateStudyId,
} from "./src/study.ts";
import { provideRoles, requireDraftRoles } from "./src/roles.ts";
import { codingPrompt, draftPrompt, researchPrompt } from "./src/stages.ts";

const STATE = "pi-sci-selection";
const REQUEST = "pi-sci-stage";
const TOOL = "subagents_run";
const SHA256 = /^[a-f0-9]{64}$/;
const help = [
    "/sci — menu in TUI/dialog RPC; /sci help or status for text",
    "/sci init <study> | attach <study> — initialize or resume a paper study",
    "/sci research | draft — commission a foreground paper stage",
    "/sci inspect <contract.json> — show revision and digest for review",
    "/sci register <contract.json> --expected <sha256> — freeze the exact reviewed contract",
    "/sci export [revision] | import <bundle-directory>",
    "/sci quality [--report <new-report.json>] — summarize or save full review findings",
    "/sci coding <receipt.json> | handoff | execute — separate coding session",
    "/sci close — pause this branch's selection; no files are removed",
];

function parseSelection(data: unknown): Selection | null {
    const state = data as {
        version?: unknown;
        selection?: Partial<{ kind: unknown; study: unknown; path: unknown; digest: unknown }>;
    } | undefined;
    const value = state?.version === 1 ? state.selection : undefined;
    try {
        if (value?.kind === "paper" && typeof value.study === "string") {
            return { kind: "paper", study: validateStudyId(value.study) };
        }
        if (
            value?.kind === "coding" && typeof value.path === "string"
            && typeof value.digest === "string" && SHA256.test(value.digest)
        ) {
            portablePath(value.path);
            return { kind: "coding", path: value.path, digest: value.digest };
        }
    } catch { /* Invalid persisted selections fail closed. */ }
    return null;
}

function restoreSelection(ctx: ExtensionContext): Selection | null {
    const entry = ctx.sessionManager.getBranch().findLast((entry) =>
        entry.type === "custom" && entry.customType === STATE
    );
    return entry?.type === "custom" ? parseSelection(entry.data) : null;
}

function sessionRole(ctx: ExtensionContext) {
    let role: Selection["kind"] | undefined;
    for (const entry of ctx.sessionManager.getEntries()) {
        if (entry.type !== "custom" || entry.customType !== STATE) continue;
        const kind = parseSelection(entry.data)?.kind;
        if (!kind) continue;
        if (role && role !== kind) return "mixed";
        role = kind;
    }
    return role;
}

const inputRoutes = {
    init: "Initialize paper study",
    attach: "Attach or resume paper study",
    coding: "Attach coding receipt",
    register: "Inspect contract for approval",
    import: "Import reviewed bundle directory",
};

export default function sci(pi: ExtensionAPI) {
    provideRoles(pi.events);
    let selection: Selection | null = null;
    let interaction: AbortController | undefined;
    let stopped = false;
    let foreground:
        | { id: string; session: string; bound: boolean; invalidated: boolean }
        | undefined;

    function cancelInteraction() {
        interaction?.abort();
        interaction = undefined;
    }
    function invalidateBranch(ctx: ExtensionContext) {
        cancelInteraction();
        if (!foreground) return;
        foreground.invalidated = true;
        if (
            foreground.bound && foreground.session === ctx.sessionManager.getSessionId()
            && !ctx.isIdle()
        ) {
            ctx.abort();
        }
    }
    function guardRequest(ctx: ExtensionContext) {
        if (
            foreground?.bound && (foreground.invalidated || stopped
                || foreground.session !== ctx.sessionManager.getSessionId()
                || !ctx.isProjectTrusted() || !pi.getActiveTools().includes(TOOL))
        ) {
            ctx.abort();
        }
    }
    pi.on("session_start", (_event, ctx) => {
        invalidateBranch(ctx);
        stopped = false;
        selection = restoreSelection(ctx);
    });
    pi.on("session_before_tree", (_event, ctx) => invalidateBranch(ctx));
    pi.on("session_tree", (_event, ctx) => {
        invalidateBranch(ctx);
        selection = restoreSelection(ctx);
    });
    pi.on("session_shutdown", (_event, ctx) => {
        stopped = true;
        invalidateBranch(ctx);
        selection = null;
    });
    pi.on("before_agent_start", (event, ctx) => {
        const tagged = event.messageType === "custom" && event.message.customType === REQUEST;
        const id = tagged
            ? (event.message.details as { requestId?: unknown } | undefined)?.requestId
            : undefined;
        if (foreground) foreground.bound = id === foreground.id;
        if (tagged && !foreground?.bound) ctx.abort(); // No current authorization for this request.
        else guardRequest(ctx);
    });
    pi.on("agent_start", (_event, ctx) => guardRequest(ctx));
    pi.on("agent_settled", () => {
        if (foreground?.bound) foreground = undefined;
    });

    pi.registerCommand("sci", {
        description: "Coordinate paper studies and reviewed coding handoffs",
        async handler(args, ctx) {
            cancelInteraction();
            if (stopped) return;
            const owner = new AbortController();
            interaction = owner;
            const session = ctx.sessionManager.getSessionId();
            let leaf = ctx.sessionManager.getLeafId();
            const current = () =>
                interaction === owner && !owner.signal.aborted && !stopped
                && ctx.sessionManager.getSessionId() === session
                && ctx.sessionManager.getLeafId() === leaf;
            const requireCurrent = () => {
                if (!current()) {
                    throw new Error("This /sci action no longer owns the current branch");
                }
            };
            const requireIdle = () => {
                if (!ctx.isIdle() || ctx.hasPendingMessages()) {
                    throw new Error("Blocked: wait for the foreground request to settle");
                }
                // Pi marks a command-triggered custom run busy before async preparation. If it
                // becomes idle without agent_settled (e.g. preparation failed), reap the token.
                foreground = undefined;
            };
            const requireProject = () => {
                requireCurrent();
                if (!ctx.isProjectTrusted()) {
                    throw new Error("Blocked: this project is not trusted");
                }
                requireIdle();
            };
            const { cwd } = ctx;
            const show = (lines: string[], kind: "info" | "error" = "info") => {
                if (!current()) return;
                const text = sanitizeTerminalText(lines.join("\n"));
                if (ctx.hasUI) ctx.ui.notify(text, kind);
                else console.log(text); // Pi redirects extension stdout to stderr in JSON mode.
            };
            const select = (next: Selection | null) => {
                requireCurrent();
                requireIdle();
                pi.appendEntry(STATE, { version: 1, selection: next });
                leaf = ctx.sessionManager.getLeafId();
                selection = next;
            };
            const requireRole = (kind: Selection["kind"]) => {
                const role = sessionRole(ctx);
                if (role && role !== kind) {
                    throw new Error(
                        `Blocked: this session has ${role} Sci history; use a separate ${kind} session`,
                    );
                }
            };
            const paper = () => {
                requireRole("paper");
                if (selection?.kind !== "paper") throw new Error("Attach a paper study first");
                return selection.study;
            };
            const handoff = () => {
                requireRole("coding");
                if (selection?.kind !== "coding") throw new Error("Attach a coding receipt first");
                const { path, digest } = selection;
                return { path, ...readReceipt(cwd, path, digest) };
            };
            const handoffStatus = (
                { path, study, revision, digest }: ReturnType<typeof handoff>,
            ) => {
                return [
                    `Coding handoff: ${study} revision ${revision} · ${digest}`,
                    `Validated receipt: ${path}`,
                    "Use only separately supplied approved inputs.",
                ];
            };
            const commission = (stage: "research" | "draft" | "execute") => {
                requireProject();
                let prompt: string;
                if (stage === "execute") {
                    const { path, study, revision, digest } = handoff();
                    prompt = codingPrompt(path, study, revision, digest);
                } else {
                    const study = paper();
                    const root = studyPath(study);
                    const state = loadStudy(study, { cwd });
                    if (stage === "draft") {
                        if (!state.contract || !state.result) {
                            throw new Error(
                                "Blocked: draft requires an admitted result for the registered revision",
                            );
                        }
                        const revision = state.contract.revision;
                        prompt = draftPrompt(
                            root,
                            contractPath(root, revision),
                            resultPath(root, revision),
                        );
                    } else prompt = researchPrompt(root);
                }
                if (stage === "draft") requireDraftRoles(pi.events);
                if (!pi.getActiveTools().includes(TOOL)) {
                    throw new Error(`Blocked: ${TOOL} is not active in this session`);
                }
                if (ctx.mode === "print" || ctx.mode === "json") {
                    throw new Error(
                        "Blocked: commission stages in a persistent TUI or RPC session",
                    );
                }
                if (!ctx.model) throw new Error("Blocked: no foreground model selected");
                requireProject();
                const request = { id: randomUUID(), session, bound: false, invalidated: false };
                foreground = request;
                try {
                    pi.sendMessage({
                        customType: REQUEST,
                        content: prompt,
                        details: { requestId: request.id },
                        display: true,
                    }, { triggerTurn: true });
                } catch (error) {
                    if (foreground === request && ctx.isIdle()) foreground = undefined;
                    throw error;
                }
            };
            function execute([command, ...values]: string[]): string[] {
                const [arg, flag, digest] = values;
                const arity = (min: number, max = min) => {
                    if (values.length < min || values.length > max) {
                        throw new Error(`Invalid /sci ${command} arguments; see /sci help`);
                    }
                };
                if (command === "help") {
                    arity(0);
                    return help;
                }
                if (command === "close") {
                    arity(0);
                    if (selection) select(null);
                    return ["Sci paused on this branch. Project files were not changed."];
                }
                if (command === "status" && !selection) {
                    arity(0);
                    return ["No Sci selection on this branch. See /sci help."];
                }
                requireProject();
                switch (command) {
                    case "init":
                    case "attach": {
                        arity(1);
                        requireRole("paper");
                        const study = validateStudyId(arg);
                        if (command === "init") initStudy(study, { cwd });
                        const lines = paperStatus(study, cwd);
                        select({ kind: "paper", study });
                        return lines;
                    }
                    case "status":
                        arity(0);
                        return selection?.kind === "coding"
                            ? handoffStatus(handoff())
                            : paperStatus(paper(), cwd);
                    case "coding": {
                        arity(1);
                        requireRole("coding");
                        const receipt = readReceipt(cwd, arg);
                        select({ kind: "coding", path: arg, digest: receipt.digest });
                        return handoffStatus({ path: arg, ...receipt });
                    }
                    case "handoff":
                        arity(0);
                        return handoffStatus(handoff());
                    case "inspect": {
                        arity(1);
                        const { contract, digest } = inspectContractSource(paper(), arg, {
                            cwd,
                        });
                        return [
                            `Contract source: ${arg}`,
                            `Revision: ${contract.revision}`,
                            `Canonical SHA-256: ${digest}`,
                        ];
                    }
                    case "register": {
                        arity(3);
                        if (flag !== "--expected" || !SHA256.test(digest)) {
                            throw new Error(
                                "Use /sci register <contract.json> --expected <reviewed SHA-256>",
                            );
                        }
                        const { contract, digest: registered } = registerContract(paper(), arg, {
                            cwd,
                            expectedDigest: digest,
                        });
                        return [`Registered revision ${contract.revision} · ${registered}`];
                    }
                    case "export": {
                        arity(0, 1);
                        if (
                            arg !== undefined
                            && (!/^[1-9]\d*$/.test(arg) || !Number.isSafeInteger(Number(arg)))
                        ) {
                            throw new Error("Expected a positive revision number");
                        }
                        const study = paper();
                        const entry = exportContract(
                            study,
                            arg === undefined ? undefined : Number(arg),
                            { cwd },
                        );
                        return [
                            `Frozen envelope: ${
                                contractPath(studyPath(study), entry.contract.revision)
                            }`,
                            `Revision ${entry.contract.revision} · ${entry.digest}`,
                            "Carry the envelope and approved input bytes separately.",
                        ];
                    }
                    case "import": {
                        arity(1);
                        const study = paper();
                        const bundle = localDirectory(cwd, arg);
                        const result = importBundle(study, bundle, { cwd });
                        return [
                            `Result ${result.status} for revision ${result.revision} · ${result.digest}`,
                        ];
                    }
                    case "quality": {
                        if (values.length === 0) return qualityStatus(paper(), cwd);
                        arity(2);
                        const [option, destination] = values;
                        if (option !== "--report") {
                            throw new Error("Use /sci quality --report <new-report.json>");
                        }
                        return saveQualityReport(paper(), cwd, destination);
                    }
                    default:
                        throw new Error("Unknown /sci command; see /sci help");
                }
            }
            type Stage = Parameters<typeof commission>[0];
            const isStage = (command: string): command is Stage =>
                command === "research" || command === "draft" || command === "execute";

            try {
                if (args.length > 512) throw new Error("Sci arguments exceed 512 characters");
                const words = args.trim().split(/\s+/);
                if (words[0]) {
                    if (isStage(words[0])) {
                        if (words.length !== 1) {
                            throw new Error(`Use /sci ${words[0]} without arguments`);
                        }
                        commission(words[0]);
                    } else show(execute(words));
                    return;
                }

                requireIdle();
                let lines: string[] = [];
                let approval: { path: string; digest: string; revision: number } | undefined;
                let stage: Stage | undefined;
                const action = (id: string, label: string): MenuItem => ({
                    id,
                    label,
                    action: "command",
                });
                const input = (id: keyof typeof inputRoutes): MenuItem => ({
                    id,
                    label: inputRoutes[id],
                    to: id,
                });
                const detail = (command: string[]) => {
                    lines = execute(command);
                    return { kind: "navigate", to: "detail" } as const;
                };
                const menu = defineMenu({
                    start: "main",
                    screens: {
                        main: () => {
                            const role = sessionRole(ctx);
                            return {
                                kind: "actions",
                                title: "Sci · paper and coding handoff",
                                lines: [
                                    selection?.kind === "paper"
                                        ? `Paper study: ${selection.study}`
                                        : selection?.kind === "coding"
                                        ? `Coding receipt: ${selection.path}`
                                        : "No selection on this branch",
                                    ...(role ? [`Session history: ${role}`] : []),
                                ],
                                items: [
                                    action("status", "Status"),
                                    ...(role === "paper" && selection?.kind === "paper"
                                        ? [
                                            action(
                                                "research",
                                                "Commission research and validation (model)",
                                            ),
                                            input("register"),
                                            action("export", "Show current frozen envelope path"),
                                            input("import"),
                                            action(
                                                "draft",
                                                "Commission draft, figures and review (model)",
                                            ),
                                            action("quality", "Quality blockers and counts"),
                                        ]
                                        : []),
                                    ...(role === "coding" && selection?.kind === "coding"
                                        ? [
                                            action("handoff", "Show coding handoff"),
                                            action(
                                                "execute",
                                                "Commission coding and independent review (model)",
                                            ),
                                        ]
                                        : []),
                                    ...(!role || role === "paper"
                                        ? [input("init"), input("attach")]
                                        : []),
                                    ...(!role || role === "coding" ? [input("coding")] : []),
                                    action("help", "Text commands"),
                                    ...(selection ? [action("close", "Pause selection")] : []),
                                ],
                            };
                        },
                        detail: () => ({ kind: "detail", title: "Sci", lines }),
                        approve: () => ({
                            kind: "input",
                            title: "Register human-reviewed contract",
                            action: "approve",
                            lines: [
                                `Source: ${approval!.path}`,
                                `Revision: ${approval!.revision}`,
                                "Canonical SHA-256 (groups shown only for reading):",
                                approval!.digest.match(/.{8}/g)!.join(" "),
                                "Paste the full 64-character digest from /sci inspect after review (no spaces).",
                            ],
                            placeholder: "Full reviewed SHA-256",
                        }),
                        ...Object.fromEntries(
                            Object.entries(inputRoutes).map(([id, title]) => [id, () => ({
                                kind: "input" as const,
                                title,
                                action: id,
                                placeholder: id === "init" || id === "attach"
                                    ? "study-id"
                                    : "project-relative path",
                            })]),
                        ),
                    },
                    actions: {
                        command: ({ itemId }) => {
                            requireCurrent();
                            if (!itemId) return;
                            if (isStage(itemId)) {
                                stage = itemId;
                                return { kind: "close" };
                            }
                            return detail([itemId]);
                        },
                        ...Object.fromEntries(
                            Object.keys(inputRoutes).map((
                                id,
                            ) => [id, ({ value }: { value?: string }) => {
                                requireCurrent();
                                const path = value?.trim() ?? "";
                                if (id !== "register") return detail([id, path]);
                                requireProject();
                                const { contract, digest } = inspectContractSource(paper(), path, {
                                    cwd,
                                });
                                approval = { path, digest, revision: contract.revision };
                                return { kind: "navigate", to: "approve" } as const;
                            }]),
                        ),
                        approve: ({ value }) => {
                            requireCurrent();
                            if (!approval) return;
                            const expected = value?.trim();
                            if (expected !== approval.digest) {
                                show([
                                    "Enter the full reviewed SHA-256 matching this inspection; nothing was registered.",
                                ], "error");
                                return { kind: "stay" };
                            }
                            show(execute(["register", approval.path, "--expected", expected]));
                            return { kind: "close" };
                        },
                    },
                });
                const result = await runMenu(ctx, menu, {
                    getState: () => undefined,
                    isCurrent: current,
                    signal: owner.signal,
                    onUnsupportedMode: () => show(help),
                });
                if (result.kind === "closed" && result.reason === "close" && stage && current()) {
                    commission(stage);
                }
            } catch (error) {
                show([`Sci: ${error instanceof Error ? error.message : String(error)}`], "error");
            } finally {
                if (interaction === owner) cancelInteraction();
            }
        },
    });
}
