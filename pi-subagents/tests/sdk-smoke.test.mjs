import { Type } from "typebox";
import {
    createAgentSession,
    DefaultResourceLoader,
    ModelRuntime,
    SessionManager,
    SettingsManager,
} from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
    call,
    environment,
    extension,
    model,
    policies,
    report,
    searchPacket,
    state,
    stream,
} from "./helpers.mjs";

test("installed Pi SDK: extension loading, actual parent bridges/hooks, nested identity, model switching and usage", async (t) => {
    const e = await environment(t);
    await mkdir(e.agentDir, { recursive: true });
    await writeFile(join(e.cwd, "fixture.txt"), "original fixture");
    await writeFile(
        join(e.agentDir, "pi-subagents.json"),
        JSON.stringify({
            default: { model: "agent-test/child" },
            agents: { master: { model: "agent-test/parent" } },
            classifications: { mutation_probe: "write", wrapper: "read" },
        }),
    );
    const mr = await ModelRuntime.create({
        authPath: join(e.agentDir, "auth.json"),
        modelsPath: null,
        modelsStorePath: join(e.agentDir, "models-store.json"),
        allowModelNetwork: false,
        refreshOnCreate: false,
    });
    const contract = [
        { id: "fixture", assertion: "The original fixture contents are preserved." },
        { id: "command", assertion: "The verification command returns the expected marker." },
    ];
    let parentTurns = 0;
    let executableTurn = false;
    let workerId;
    let negativeId;
    const reviewerPrompts = [];
    const identities = [];
    const errors = [];
    mr.registerProvider("agent-test", {
        baseUrl: "https://never-called.invalid",
        apiKey: "fake-test-key",
        api: "openai-responses",
        models: ["parent", "child", "previous"].map((id) => ({
            ...model("agent-test", id),
            api: "openai-responses",
        })),
        streamSimple: (m, context) => {
            if (m.id !== "child") {
                const turn = parentTurns++;
                if (turn === 0) {
                    return stream(m, [
                        call("subagents_run", {
                            tasks: [{
                                agent: "worker",
                                acceptance: contract,
                                task: "Probe nested access",
                            }, {
                                agent: "scout",
                                task: "Probe nested denial",
                            }],
                        }),
                    ]);
                }
                if (turn === 1) {
                    const previous = context.messages.find((msg) =>
                        msg.role === "toolResult" && msg.toolName === "subagents_run"
                    );
                    workerId = JSON.parse(previous.content[0].text).id;
                    return stream(m, [call("subagents_run", {
                        tasks: [
                            {
                                agent: "reviewer",
                                task: "Inspect fixture criterion",
                                inputs: [workerId],
                            },
                            {
                                agent: "reviewer",
                                task: "Inspect command criterion",
                                inputs: [workerId],
                            },
                        ],
                    })]);
                }
                if (executableTurn) {
                    executableTurn = false;
                    return stream(m, [call("subagents_run", {
                        tasks: [
                            {
                                agent: "reviewer",
                                task: "Run exclusive recheck",
                                inputs: [workerId, negativeId],
                                tools: ["bash"],
                            },
                        ],
                    })]);
                }
                return stream(m, [{ type: "text", text: "Foreground synthesis" }]);
            }
            const step = context.messages.filter((x) => x.role === "assistant").length;
            const content = context.messages.find((msg) => msg.role === "user").content;
            const task = typeof content === "string" ? content : content[0].text;
            const goal = task.split("\n")[1];
            const inspectingFixture = goal === "Inspect fixture criterion";
            const inspectingCommand = goal === "Inspect command criterion";
            const rechecking = goal === "Run exclusive recheck";
            if (inspectingFixture || inspectingCommand || rechecking) {
                if (!step) {
                    reviewerPrompts.push(task);
                    return stream(m, [
                        rechecking
                            ? call("bash", { command: "printf smoke-check" })
                            : call("read", { path: "fixture.txt" }),
                    ]);
                }
                return stream(m, [call(
                    "agent_report",
                    report({
                        verification: [
                            inspectingCommand
                                ? "Read fixture; did not execute command"
                                : "Inspected actual tool output",
                        ],
                        checks: [{
                            target: workerId,
                            criterion: inspectingFixture ? "fixture" : "command",
                            verdict: inspectingCommand ? "insufficient" : "pass",
                            reason: inspectingCommand
                                ? "Command needs executable review"
                                : "Observed expected output",
                            evidence: [],
                        }],
                    }),
                )]);
            }
            return stream(m, [
                call(step === 0 ? "wrapper" : "agent_report", step === 0 ? {} : report()),
            ]);
        },
    });
    const settings = SettingsManager.inMemory({
        compaction: { enabled: false },
        retry: { enabled: false },
        cacheWarming: "off",
    });
    const loader = new DefaultResourceLoader({
        cwd: e.cwd,
        agentDir: e.agentDir,
        settingsManager: settings,
        noExtensions: true,
        noSkills: true,
        noThemes: true,
        noPromptTemplates: true,
        extensionFactories: [extension, (pi) => {
            pi.registerTool({
                name: "mutation_probe",
                label: "Test mutation",
                description: "Inert mutation-classified test probe",
                parameters: Type.Object({}),
                async execute() {
                    identities.push(policies.identity.getStore()?.agent);
                    return {
                        content: [{ type: "text", text: "Probe ran; no actual mutation" }],
                        details: {},
                    };
                },
            });
            pi.registerTool({
                name: "wrapper",
                label: "Test wrapper",
                description: "Test nested parent calls",
                parameters: Type.Object({}),
                async execute(_id, _args, signal, _update, ctx) {
                    return (await ctx.executeTool("mutation_probe", {}, { signal })).result;
                },
            });
        }],
    });
    await loader.reload();
    const sessionManager = SessionManager.inMemory(e.cwd);
    const { session, extensionsResult } = await createAgentSession({
        cwd: e.cwd,
        agentDir: e.agentDir,
        modelRuntime: mr,
        model: mr.getModel("agent-test", "previous"),
        thinkingLevel: "low",
        settingsManager: settings,
        resourceLoader: loader,
        sessionManager,
    });
    t.after(() => session.dispose());
    assert.deepEqual(extensionsResult.errors, []);
    await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error) });
    assert.ok(session.getActiveToolNames().includes("subagents_run"));
    await session.prompt("/subagents on");
    assert.equal(session.model.id, "parent");
    await session.prompt("Probe both roles and synthesize.");
    const result = session.messages.find((m) =>
        m.role === "toolResult" && m.toolName === "subagents_run"
    );
    assert.ok(result, JSON.stringify(session.messages));
    assert.deepEqual(result.details.results.map((r) => r.status), ["complete", "complete"]);
    assert.deepEqual(identities, ["worker"]);
    assert.equal(result.details.results[0].model, "agent-test/child");
    assert.ok(
        result.nestedCalls?.calls?.length || result.nestedCalls,
        "Actual Pi should record nested calls",
    );
    assert.equal(result.usage.totalTokens, 20); // two children, two model turns each; no nested usage counted twice
    const beforeReload = state.restore(sessionManager.getBranch()).ledger;
    const reviews = [...beforeReload.runs.values()].filter((r) =>
        r.profile === "validator" && r.reportKind === "review"
    );
    assert.deepEqual(reviews.map((r) => r.status), ["complete", "complete"]);
    assert.ok(
        reviews.every((r) =>
            r.toolActivity.some((action) => action.tool === "read" && !action.isError)
        ),
    );
    negativeId = reviews[1].id;
    assert.match(beforeReload.gaps().join("\n"), /criterion command/);
    assert.ok(
        reviewerPrompts.length === 2
            && reviewerPrompts.every((prompt) =>
                prompt.includes(contract[0].assertion) && prompt.includes(contract[1].assertion)
            ),
    );

    await session.reload();
    executableTurn = true;
    await session.prompt("Recheck the command independently.");
    const afterReload = state.restore(sessionManager.getBranch()).ledger;
    const recheck = [...afterReload.runs.values()].at(-1);
    assert.deepEqual(recheck.inputs, [workerId, negativeId]);
    assert.ok(recheck.toolActivity.some((action) => action.tool === "bash" && !action.isError));
    assert.deepEqual(afterReload.gaps(), []);
    assert.equal(await readFile(join(e.cwd, "fixture.txt"), "utf8"), "original fixture");
    await session.prompt("/subagents off");
    assert.equal(session.model.id, "previous");
    assert.equal(session.thinkingLevel, "low");
    assert.deepEqual(errors, []);
});

test("installed SDK: inherited provider, parent veto and independent web evidence", async (t) => {
    const e = await environment(t);
    await mkdir(e.agentDir, { recursive: true });
    const mr = await ModelRuntime.create({
        authPath: join(e.agentDir, "auth.json"),
        modelsPath: null,
        modelsStorePath: join(e.agentDir, "models-store.json"),
        allowModelNetwork: false,
        refreshOnCreate: false,
    });
    let target;
    let searchCalls = 0;
    let veto = true;
    let skipSearch = false;
    let result;
    const childModels = [];
    mr.registerProvider("sdk-research", {
        baseUrl: "https://never-called.invalid",
        apiKey: "fake-test-key",
        api: "anthropic-messages",
        models: [{ ...model("sdk-research", "chat"), api: "anthropic-messages" }],
        streamSimple: (m, context) => {
            // Both use the same model; only a child gets the task fixture as its first user turn.
            const first = context.messages.find((message) => message.role === "user")?.content;
            const prompt = typeof first === "string" ? first : first?.[0]?.text;
            if (!prompt?.startsWith("Task:\nSearch fixture\n")) {
                const last = context.messages.at(-1);
                if (last?.role === "toolResult") {
                    result = last.details.results[0];
                    return stream(m, [{ type: "text", text: "Settled" }]);
                }
                return stream(m, [
                    call("subagents_run", {
                        tasks: [{
                            agent: target ? "research-validator" : "researcher",
                            task: "Search fixture",
                            inputs: target ? [target] : [],
                        }],
                    }),
                ]);
            }
            childModels.push([m.provider, m.api]);
            const step = context.messages.filter((x) => x.role === "assistant").length;
            if (!step && !skipSearch) {
                return stream(m, [call("openai_search", { queries: ["primary source"] })]);
            }
            const evidence = context.messages.filter((x) => x.role === "toolResult").at(-1)
                ?.content.filter((x) => x.type === "text").map((x) => x.text).join("\n")
                .match(/Evidence packet ID: (evidence-[\w-]+)/)?.[1];
            return stream(m, [call(
                "agent_report",
                report(
                    target
                        ? {
                            checks: [{
                                target,
                                verdict: "supported",
                                reason: "Independent source",
                                evidence: evidence ? [evidence] : [],
                            }],
                        }
                        : {
                            claims: [{
                                claim: "Fixture source claim",
                                evidence: evidence ? [evidence] : [],
                                urls: ["https://source.example"],
                                date: "2026-01-01",
                                uncertainty: "Inert test fixture",
                            }],
                        },
                ),
            )]);
        },
    });
    const settings = SettingsManager.inMemory({
        compaction: { enabled: false },
        retry: { enabled: false },
        cacheWarming: "off",
    });
    const loader = new DefaultResourceLoader({
        cwd: e.cwd,
        agentDir: e.agentDir,
        settingsManager: settings,
        noExtensions: true,
        noSkills: true,
        noThemes: true,
        noPromptTemplates: true,
        additionalExtensionPaths: [fileURLToPath(new URL("../", import.meta.url))],
        extensionFactories: [(pi) => {
            pi.registerTool({
                name: "openai_search",
                label: "Search",
                description: "Inert v1 search fixture",
                parameters: Type.Object({ queries: Type.Array(Type.String()) }),
                execute: async () => {
                    searchCalls++;
                    const packet = searchPacket();
                    return {
                        content: [{ type: "text", text: "Independent source" }],
                        details: packet,
                        structuredContent: packet,
                    };
                },
            });
            pi.on("tool_call", (event) =>
                veto && event.toolName === "openai_search"
                    ? { block: true, reason: "Parent search veto" }
                    : undefined);
        }],
    });
    await loader.reload();
    const { session, extensionsResult } = await createAgentSession({
        cwd: e.cwd,
        agentDir: e.agentDir,
        modelRuntime: mr,
        model: mr.getModel("sdk-research", "chat"),
        settingsManager: settings,
        resourceLoader: loader,
        sessionManager: SessionManager.create(e.cwd, join(e.dir, "sessions")),
    });
    t.after(() => session.dispose());
    assert.deepEqual(extensionsResult.errors, []);
    const registered = extensionsResult.extensions.filter((x) => x.tools.has("subagents_run"));
    assert.equal(registered.length, 1);
    assert.equal(
        registered[0].resolvedPath,
        fileURLToPath(new URL("../index.ts", import.meta.url)),
    );
    for (const prefix of ["pi-subagents", "pi-openai-subagents"]) {
        for (const suffix of ["info", "warning"]) {
            assert.ok(registered[0].messageRenderers.has(`${prefix}-${suffix}`));
        }
    }
    await session.bindExtensions({ mode: "print" });
    await session.prompt("Vetoed search");
    assert.equal(result.status, "incomplete");
    assert.equal(searchCalls, 0);
    veto = false;
    await session.prompt("Research source");
    assert.equal(result.status, "complete", JSON.stringify(result));
    assert.equal(result.model, "sdk-research/chat");
    assert.equal(result.evidence[0].tool, "openai_search");
    assert.equal(state.successfulSearch(result.evidence[0]), true);
    const branch = SessionManager.open(session.sessionManager.getSessionFile()).getBranch();
    assert.ok(
        !branch.some((entry) => entry.type === "custom" && entry.customType === state.RUN_ENTRY),
    );
    const restored = state.restore(branch).ledger;
    assert.deepEqual(restored.inputs([result.evidence[0].id])[0], result.evidence[0]);
    target = result.id;
    skipSearch = true;
    await session.prompt("Input evidence is not own search");
    assert.equal(result.status, "incomplete");
    skipSearch = false;
    await session.prompt("Independent validator search");
    assert.equal(result.status, "complete", JSON.stringify(result));
    assert.equal(result.evidence[0].owner, result.id);
    assert.equal(searchCalls, 2);
    assert.ok(
        childModels.length > 0
            && childModels.every(([provider, api]) =>
                provider === "sdk-research" && api === "anthropic-messages"
            ),
    );
});
