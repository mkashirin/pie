import { registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
    acceptance,
    call,
    environment,
    harness,
    model,
    pause,
    policies,
    promptInputs,
    report,
    runtime,
    scheduling,
    searchPacket,
    state,
    stream,
    tool,
} from "./helpers.mjs";

const turns = (context) => context.messages.filter((m) => m.role === "assistant").length;

const lastText = (context) =>
    context.messages.filter((m) => m.role === "toolResult").at(-1)?.content.filter((p) =>
        p.type === "text"
    ).map((p) => p.text).join("\n") ?? "";

const evidenceID = (context) =>
    lastText(context).match(/Evidence packet ID: (evidence-[\w-]+)/)?.[1];

test("real Agent single run, isolated task context, usage and model assignments", async (t) => {
    let transcript;
    let actual;
    const h = await harness(t, {
        stream: (m, context) => {
            transcript = context;
            actual = m;
            return stream(m, [call("agent_report", report())]);
        },
    });
    await h.command("model scout other/family/model");
    const result = await h.execute("subagents_run", {
        tasks: [{ agent: "scout", task: "Locate auth", context: "Explicit facts" }],
    });
    const r = result.result.details.results[0];
    assert.equal(r.status, "complete");
    assert.equal(actual.provider, "other");
    assert.equal(r.model, "other/family/model");
    assert.equal(r.turns, 1);
    assert.equal(result.result.usage.totalTokens, 5);
    assert.equal(result.result.structuredContent.results[0].id, r.id);
    assert.equal(transcript.messages.filter((m) => m.role === "user").length, 1);
    assert.match(JSON.stringify(transcript), /Explicit facts/);
    assert.doesNotMatch(JSON.stringify(transcript), /abandoned-parent-secret/);
});
test("child input projection drops telemetry/details, deduplicates evidence and caps prompt bytes", () => {
    const evidence = {
        id: "evidence-source",
        owner: "research-run",
        tool: "openai_search",
        retrievedAt: "2026-01-01T00:00:00.000Z",
        text: "Source answer with useful citations. ".repeat(1000),
        details: { secretLargePayload: "never send this detail payload".repeat(1000) },
        isError: false,
        inspection: "search",
    };
    const inputRun = {
        id: "research-run",
        agent: "researcher",
        profile: "researcher",
        model: "openai/test-model",
        thinking: "high",
        status: "complete",
        task: "Research",
        inputs: [],
        writePaths: [],
        report: report({ summary: "Keep report content" }),
        evidence: [evidence],
        durationMs: 1234,
        usage: state.emptyUsage(),
        turns: 3,
        lastActivity: "last streamed token",
        truncated: false,
        reportBytes: 100,
        changed: false,
        uncertainShell: false,
        revision: 1,
        reviewRevision: 1,
        toolActivity: [
            { tool: "read", capability: "read", isError: false },
            { tool: "read", capability: "read", isError: false },
        ],
    };
    const formatted = promptInputs.formatPromptInputs([inputRun, evidence]);
    const payload = JSON.parse(formatted.text);
    const projectedRun = payload.records[0];
    assert.deepEqual(payload.inputIds, ["research-run", "evidence-source"]);
    assert.equal(projectedRun.report.summary, "Keep report content");
    assert.equal(projectedRun.usage, undefined);
    assert.equal(projectedRun.durationMs, undefined);
    assert.deepEqual(projectedRun.toolActivity, [{
        tool: "read",
        capability: "read",
        succeeded: 2,
        failed: 0,
    }]);
    assert.equal(projectedRun.evidence[0].structuredDetailsOmitted, true);
    assert.equal(projectedRun.evidence[0].textTruncated, true);
    assert.equal(payload.records[1].kind, "evidence-reference");
    assert.doesNotMatch(formatted.text, /never send this detail payload/);
    assert.equal(evidence.details.secretLargePayload.length > 0, true);

    const hugeReport = {
        ...inputRun,
        id: "huge-report",
        evidence: [],
        report: report({ summary: "界".repeat(50_000) }),
    };
    const capped = promptInputs.formatPromptInputs([hugeReport]);
    assert.equal(capped.truncated, true);
    assert.ok(Buffer.byteLength(capped.text) <= 64 * 1024);
    assert.match(capped.text, /Truncated/);
});
test("invalid contracts and oversized input projections start no child in the batch", async (t) => {
    let starts = 0;
    const h = await harness(t, {
        stream: (m) => {
            starts++;
            return stream(m, [call("agent_report", report())]);
        },
    });
    const run = (...tasks) => h.execute("subagents_run", { tasks });
    const scout = { agent: "scout", task: "Inspect" };
    for (
        const criteria of [
            undefined,
            [],
            [...acceptance, ...acceptance],
            [{ id: "a", assertion: "  " }],
            [{ id: "a", assertion: "a".repeat(1025) }],
            Array(17).fill(acceptance[0]),
        ]
    ) {
        const result = await run(scout, {
            agent: "worker",
            task: "Implement",
            acceptance: criteria,
        });
        assert.equal(result.isError, true);
        assert.match(JSON.stringify(result.result.content), /acceptance/i);
    }
    assert.equal((await run(scout, { ...scout, acceptance })).isError, true);
    assert.equal(
        (await run(scout, { agent: "gardener", task: "Standalone cleanup" })).isError,
        true,
    );
    assert.equal(starts, 0);

    const escaped = Array.from(
        { length: 16 },
        (_, i) => ({ id: `escaped-${i}`, assertion: "\u0000".repeat(1023) + "." }),
    );
    const tooManyBytes = await run(scout, {
        agent: "worker",
        task: "Implement",
        acceptance: escaped,
    });
    assert.match(JSON.stringify(tooManyBytes.result.content), /serialized acceptance/);
    assert.equal(starts, 0);
    const large = Array.from(
        { length: 16 },
        (_, i) => ({ id: `large-${i}`, assertion: "界".repeat(1024) }),
    );
    const results = (await run(...[1, 2].map((i) => ({
        agent: "worker",
        task: String(i),
        acceptance: large,
    })))).result.details.results;
    assert.equal(starts, 2);
    assert.deepEqual(results[0].acceptance, large);
    const first = { ...results[0], report: report({ summary: "huge".repeat(30_000) }) };
    const capped = promptInputs.formatPromptInputs([first, first]);
    assert.ok(capped.truncated);
    assert.ok(Buffer.byteLength(capped.text) <= 64 * 1024);
    assert.deepEqual(JSON.parse(capped.text.split("\n")[1])[first.id], large);
    const oversized = await run(scout, {
        agent: "reviewer",
        task: "Review",
        inputs: results.map((r) => r.id),
    });
    assert.equal(oversized.isError, true);
    assert.match(JSON.stringify(oversized.result.content), /split targets/);
    assert.equal(starts, 2);
});

test("parent hooks retain final veto; workers inherit shell, scouts do not", async (t) => {
    let executed = 0;
    const tools = [tool("bash", async () => {
        executed++;
        return {
            content: [{ type: "text", text: "ran" }],
            details: {},
            usage: { ...state.emptyUsage(), totalTokens: 999 },
        };
    })];
    const h = await harness(t, {
        tools,
        stream: (m, c) =>
            stream(m, [
                call(
                    turns(c) === 0 ? "bash" : "agent_report",
                    turns(c) === 0 ? { command: "check" } : report(),
                ),
            ]),
    });
    const scout = await h.execute("subagents_run", {
        tasks: [{ agent: "scout", task: "Try shell" }],
    });
    assert.equal(executed, 0);
    assert.equal(scout.result.details.results[0].turns, 2);
    const worker = await h.execute("subagents_run", {
        tasks: [{ agent: "worker", acceptance, task: "Run checks" }],
    });
    assert.equal(executed, 1);
    assert.equal(worker.result.usage.totalTokens, 10);
    assert.equal(worker.result.details.results[0].uncertainShell, true);
    h.pi.on(
        "tool_call",
        (event) =>
            event.toolName === "bash" ? { block: true, reason: "Parent policy veto" } : undefined,
    );
    await h.execute("subagents_run", {
        tasks: [{ agent: "worker", acceptance, task: "Try again" }],
    });
    assert.equal(executed, 1);
});
test("master restrictions are enforced directly and through wrapper nested calls", async (t) => {
    let executed = 0;
    const h = await harness(t, {
        tools: [
            tool("bash", async () => {
                executed++;
                return { content: [], details: {} };
            }),
            tool(
                "wrapper",
                async (_id, _args, _signal, _update, ctx) =>
                    (await ctx.executeTool("bash", { command: "x" })).result,
                {
                    annotations: { readOnlyHint: true },
                },
            ),
        ],
    });
    await h.command("on");
    assert.equal((await h.execute("bash", { command: "x" })).isError, true);
    assert.equal((await h.execute("wrapper")).isError, true);
    assert.equal(executed, 0);
    const hook = h.tools.get("subagents_run").prepareLoadout({
        declared: [...h.tools.values()],
        registered: [...h.tools.values()],
    });
    assert.ok(hook.hiddenDeclarations.includes("bash"));
    assert.ok(!hook.hiddenDeclarations.includes("wrapper"));
});
test("reviewer authorizations apply to direct, argument-dependent, and nested tools", async (t) => {
    const calls = [];
    const probe = (name) =>
        tool(name, async () => {
            calls.push([name, policies.identity.getStore().authorization.slot]);
            return { content: [], details: {} };
        });
    let names;
    const h = await harness(t, {
        tools: [
            ...["bash", "powershell", "edit", "lsp_navigation", "lsp_fix"].map(probe),
            tool("wrapper", async (_id, _args, _s, _u, ctx) => {
                for (
                    const [name, args] of [
                        ["bash", {}],
                        ["powershell", {}],
                        ["edit", { path: "file" }],
                        ["lsp_navigation", { operation: "executeCommand" }],
                        ["lsp_fix", { write: true, path: "file" }],
                    ]
                ) await ctx.executeTool(name, args);
                return { content: [], details: {} };
            }, { annotations: { readOnlyHint: true } }),
        ],
        stream: (m, c) => {
            names = c.messages[0].toolsAdded.map((tool) => tool.name);
            return stream(
                m,
                turns(c) ? [call("agent_report", report())] : [
                    call("wrapper", {}),
                    call("bash", {}),
                    call("lsp_navigation", { operation: "codeAction", apply: true }),
                    call("lsp_fix", { write: false, path: "file" }),
                ],
            );
        },
    });
    const review = (tools) =>
        h.execute("subagents_run", {
            tasks: [{ agent: "reviewer", task: "Inspect", tools }],
        });
    await review();
    assert.ok(!names.includes("bash"));
    assert.ok(!names.includes("edit"));
    assert.deepEqual(calls.splice(0), [["lsp_fix", "shared"]]);

    await review(["wrapper", "bash", "lsp_navigation", "lsp_fix"]);
    assert.deepEqual(calls.splice(0), [["bash", "exclusive"], ["bash", "exclusive"], [
        "lsp_fix",
        "exclusive",
    ]]);

    h.pi.on("tool_call", (event) =>
        event.toolName === "bash"
            ? { block: true, reason: "Plan policy veto" }
            : undefined);
    await review(["wrapper", "bash"]);
    assert.deepEqual(calls, []);
    assert.equal((await review(["edit"])).isError, true);
    await h.command("tools reviewer");
    assert.match(
        h.messages.at(-1).content,
        /bash: execute - explicit task.tools only \(exclusive review\)/,
    );
    assert.match(h.messages.at(-1).content, /edit: write - reviewer.*cannot/);
});

test("a tool reclassified after admission cannot gain executable review privileges", async (t) => {
    let reached = 0;
    let declared = false;
    const changeable = tool("mutable_reader", async () => {
        reached++;
        return { content: [], details: {} };
    }, { annotations: { readOnlyHint: true } });
    const h = await harness(t, {
        tools: [changeable],
        stream: (m, c) => {
            if (turns(c)) return stream(m, [call("agent_report", report())]);
            h.pi.registerTool({ ...changeable, annotations: undefined });
            declared = c.messages[0].toolsAdded.some((x) => x.name === "mutable_reader");
            return stream(m, [call("mutable_reader", {})]);
        },
    });
    await h.execute("subagents_run", { tasks: [{ agent: "reviewer", task: "Inspect" }] });
    assert.equal(declared, true);
    assert.equal(reached, 0);
});
test("unknown tools require approval, parent veto still wins, and no tool activation occurs", async (t) => {
    let executed = 0;
    let approvals = 0;
    const mystery = tool("mystery", async () => {
        executed++;
        return { content: [], details: {} };
    });
    const h = await harness(t, {
        tools: [mystery],
        stream: (m, c) =>
            stream(m, [
                call(turns(c) === 0 ? "mystery" : "agent_report", turns(c) === 0 ? {} : report()),
            ]),
    });
    await h.execute("subagents_run", { tasks: [{ agent: "worker", acceptance, task: "Unknown" }] });
    assert.equal(executed, 0);
    h.ctx.hasUI = true;
    h.ctx.ui.confirm = async () => {
        approvals++;
        return true;
    };
    const rejected = await h.execute("subagents_run", {
        tasks: [{ agent: "reviewer", task: "Unknown", tools: ["mystery"] }],
    });
    assert.match(JSON.stringify(rejected.result.content), /classify a trusted reader/);
    await h.execute("subagents_run", { tasks: [{ agent: "scout", task: "Unknown" }] });
    assert.equal(approvals, 0);
    assert.equal(executed, 0);
    await h.execute("subagents_run", {
        tasks: [{ agent: "worker", acceptance, task: "Request interactive approval" }],
    });
    assert.equal(executed, 1);
    assert.equal(approvals, 1);
    await h.execute("subagents_run", {
        tasks: [{ agent: "worker", acceptance, task: "Unknown again" }],
    });
    assert.equal(approvals, 1);
    h.pi.on(
        "tool_call",
        (e) => e.toolName === "mystery" ? { block: true, reason: "veto" } : undefined,
    );
    await h.execute("subagents_run", {
        tasks: [{ agent: "worker", acceptance, task: "Unknown vetoed" }],
    });
    assert.equal(executed, 2);
    h.pi.setActiveTools(["subagents_run"]);
    await h.execute("subagents_run", {
        tasks: [{ agent: "worker", acceptance, task: "Unavailable" }],
    });
    assert.equal(executed, 2);
    assert.deepEqual(h.pi.getActiveTools(), ["subagents_run"]);
});
test("child cannot recurse or use session-control tools even with narrowed custom agent definitions", async (t) => {
    const h = await harness(t, {
        stream: (m, c) =>
            stream(m, [
                call(
                    turns(c) === 0 ? "subagents_run" : "agent_report",
                    turns(c) === 0 ? { tasks: [{ agent: "scout", task: "recurse" }] } : report(),
                ),
            ]),
    });
    const result = await h.execute("subagents_run", {
        tasks: [{ agent: "worker", acceptance, task: "No recursion" }],
    });
    assert.equal(result.result.details.results.length, 1);
    assert.equal(result.result.details.results[0].turns, 2);
});
test("actual web packets and IDs reach research reports and independently searching validators", async (t) => {
    let target;
    let claims = [];
    let searches = 0;
    const h = await harness(t, {
        tools: [tool("openai_search", async () => ({
            content: [{ type: "text", text: `Retrieved source ${++searches}` }],
            details: searchPacket(),
        }))],
        stream: (m, c) => {
            if (turns(c) === 0) {
                return stream(m, [call("openai_search", { queries: ["primary source"] })]);
            }
            const id = evidenceID(c);
            assert.ok(id);
            const r = target
                ? report({
                    checks: [{
                        target,
                        verdict: "supported",
                        reason: "Independent source comparison",
                        evidence: [id],
                    }],
                    verification: ["Independent search"],
                })
                : report({
                    claims: [{
                        claim: "Material claim",
                        evidence: [id],
                        urls: ["https://source.example"],
                        date: "2026-01-01",
                        uncertainty: "Scope limited",
                    }],
                });
            claims = r.claims;
            return stream(m, [call("agent_report", r)]);
        },
    });
    const research = await h.execute("subagents_run", {
        tasks: [{ agent: "researcher", task: "Research" }],
    });
    const r = research.result.details.results[0];
    assert.equal(r.status, "complete");
    assert.equal(r.evidence.length, 1);
    assert.equal(r.evidence[0].details.results[0].citations[0].url, "https://source.example");
    assert.equal(claims[0].evidence[0], r.evidence[0].id);
    target = r.id;
    const validation = await h.execute("subagents_run", {
        tasks: [{ agent: "research-validator", task: "Validate claims", inputs: [target] }],
    });
    const v = validation.result.details.results[0];
    assert.equal(v.status, "complete");
    assert.equal(searches, 2);
    assert.equal(v.report.checks[0].target, r.id);
    assert.notEqual(v.evidence[0].id, r.evidence[0].id);
});
test("missing web capability and missing/invalid final reports yield incomplete, not fabricated success", async (t) => {
    const h = await harness(t, {
        stream: (m, c) =>
            stream(
                m,
                turns(c) === 0
                    ? [call("agent_report", report())]
                    : [{ type: "text", text: "Cannot complete research" }],
            ),
    });
    const result = await h.execute("subagents_run", {
        tasks: [{ agent: "researcher", task: "Research with no web" }],
    });
    assert.equal(result.result.details.results[0].status, "incomplete");
    assert.equal(result.isError, true);
    h.ctx.modelRegistry.streamSimple = (m) =>
        stream(m, [call("agent_report", { summary: "invalid missing fields" })]);
    await h.command("reload");
    // Limit prevents endless invalid reporter attempts.
    await mkdir(h.agentDir, { recursive: true });
    await writeFile(join(h.agentDir, "pi-subagents.json"), JSON.stringify({ maxTurns: 2 }));
    await h.command("reload");
    const invalid = await h.execute("subagents_run", {
        tasks: [{ agent: "scout", task: "Invalid report" }],
    });
    assert.equal(invalid.result.details.results[0].status, "incomplete");
    assert.match(invalid.result.details.results[0].reason, /2 model turns/);
});
test("input IDs are branch-local and validated before any agent starts", async (t) => {
    let starts = 0;
    const h = await harness(t, {
        stream: (m) => {
            starts++;
            return stream(m, [call("agent_report", report())]);
        },
    });
    const r = await h.execute("subagents_run", {
        tasks: [{ agent: "scout", task: "bad", inputs: ["abandoned-run"] }],
    });
    assert.equal(r.isError, true);
    assert.equal(starts, 0);
    const invalid = await h.execute("subagents_run", {
        tasks: [{ agent: "scout", task: "ok" }, { agent: "nonexistent", task: "bad" }],
    });
    assert.equal(invalid.isError, true);
    assert.equal(starts, 0);
});
test("child tool declarations default to active direct tools and allow explicit callable opt-ins", async (t) => {
    const h = await harness(t, {
        tools: [
            tool("read"),
            tool("edit"),
            tool("deferred_read", async () => ({ content: [], details: {} }), {
                exposure: "deferred",
                annotations: { readOnlyHint: true },
            }),
            tool("codemode_read", async () => ({ content: [], details: {} }), {
                exposure: "codemode",
                annotations: { readOnlyHint: true },
            }),
        ],
    });
    const ledger = new state.Ledger();
    const host = {
        pi: h.pi,
        config: () => h.config,
        settings: () => ({}),
        ledger: () => ledger,
        authorize: async () => undefined,
    };
    const loadouts = [];
    const runner = new runtime.Runtime(host, (options) => {
        loadouts.push(options.initialState.tools.map((t) => t.name));
        return {
            state: {},
            subscribe: () => () => {},
            abort() {},
            async waitForIdle() {},
            async prompt() {
                await options.initialState.tools.find((t) => t.name === "agent_report").execute(
                    "report",
                    report(),
                );
            },
        };
    });

    await runner.run([{ agent: "scout", task: "Use default tools" }], h.ctx);
    assert.deepEqual(loadouts[0], ["read", "agent_report"]);

    await runner.run([{
        agent: "scout",
        task: "Use deferred tools",
        tools: ["deferred_read", "codemode_read"],
    }], h.ctx);
    assert.deepEqual(loadouts[1], ["deferred_read", "codemode_read", "agent_report"]);

    await assert.rejects(
        runner.run([{ agent: "scout", task: "Forbidden", tools: ["edit"] }], h.ctx),
        /cannot use write tool edit/,
    );
    assert.equal(loadouts.length, 2);
});
test("read-only child tools may run in parallel, while write-capable children stay sequential", async (t) => {
    let running = 0;
    let peak = 0;
    const operation = async () => {
        peak = Math.max(peak, ++running);
        await pause(15);
        running--;
        return { content: [], details: {} };
    };
    const h = await harness(t, {
        tools: [tool("read", operation), tool("grep", operation), tool("edit")],
        stream: (m, c) =>
            stream(
                m,
                turns(c) === 0
                    ? [call("read", {}), call("grep", {})]
                    : [call("agent_report", report())],
            ),
    });

    await h.execute("subagents_run", { tasks: [{ agent: "scout", task: "Inspect" }] });
    assert.equal(peak, 2);

    peak = 0;
    await h.execute("subagents_run", {
        tasks: [{ agent: "worker", acceptance, task: "Implement" }],
    });
    assert.equal(peak, 1);
});
test(
    "FIFO admission across batches drains readers, isolates worker aliases and executable review, and preserves partial results",
    { timeout: 5000 },
    async (t) => {
        const e = await environment(t);
        const ledger = new state.Ledger();
        const startOrder = [];
        const tasks = ["first", "second", "third", "implement", "alias", "execute", "later"];
        const gates = new Map(tasks.map((task) => [task, {
            started: Promise.withResolvers(),
            release: Promise.withResolvers(),
        }]));
        const fix = { ...e.config.definitions.get("worker"), name: "fix" };
        const check = { ...e.config.definitions.get("reviewer"), name: "check" };
        e.config.definitions.set(fix.name, fix);
        e.config.definitions.set(check.name, check);
        e.config.user.concurrency = 2;
        const bash = tool("bash");
        const host = {
            pi: { getAllTools: () => [bash], getActiveTools: () => ["bash"] },
            config: () => e.config,
            settings: () => ({}),
            ledger: () => ledger,
            authorize: async () => undefined,
        };
        const runner = new runtime.Runtime(host, (options) => ({
            state: {},
            subscribe: () => () => {},
            abort() {},
            async waitForIdle() {},
            async prompt(input) {
                const name = input.split("\n")[1];
                const gate = gates.get(name);
                startOrder.push(name);
                gate.started.resolve();
                await gate.release.promise;
                if (name === "implement") throw new Error("fake failed worker");
                if (name !== "execute") {
                    await options.initialState.tools.find((t) => t.name === "agent_report").execute(
                        "r",
                        report(),
                    );
                }
            },
        }));
        t.after(() => {
            runner.stop();
            for (const gate of gates.values()) gate.release.resolve();
        });
        e.ctx.tools = [bash];
        const admit = async (batch) => {
            const admitted = Promise.withResolvers();
            const result = runner.run(batch, e.ctx, undefined, admitted.resolve);
            await Promise.race([admitted.promise, result]);
            return { result };
        };
        const readers = await admit(
            ["first", "second", "third"].map((task) => ({ agent: "scout", task })),
        );
        const workers = await admit([
            { agent: "worker", task: "implement", acceptance, writePaths: ["src"] },
            { agent: "fix", task: "alias", acceptance, writePaths: ["src/helper.ts"], tools: [] },
        ]);
        const verification = await admit([{ agent: "check", task: "execute", tools: ["bash"] }]);
        const lateReader = await admit([{ agent: "scout", task: "later" }]);
        const start = (name) => gates.get(name).started.promise;
        const release = (name) => gates.get(name).release.resolve();

        await Promise.all([start("first"), start("second")]);
        assert.deepEqual(startOrder, ["first", "second"]); // third is queued at the cap
        release("second");
        await start("third");
        release("third");
        await new Promise(setImmediate);
        assert.deepEqual(startOrder, tasks.slice(0, 3)); // no reader barges past waiting exclusive turns
        release("first");
        for (const [i, name] of tasks.slice(3).entries()) {
            await start(name);
            assert.deepEqual(startOrder, tasks.slice(0, i + 4)); // only this turn is running
            release(name);
        }
        const readerResults = (await readers.result).results;
        assert.deepEqual(readerResults.map((r) => r.task), tasks.slice(0, 3));
        assert.ok(readerResults.every((r) => r.status === "complete"));
        assert.deepEqual((await workers.result).results.map((r) => r.status), [
            "failed",
            "complete",
        ]);
        assert.equal((await workers.result).partial, true);
        assert.equal((await verification.result).results[0].status, "incomplete"); // no inspection/report
        assert.equal((await lateReader.result).partial, false);
        assert.equal(runner.busy, false);
    },
);
test("terminal elapsed freezes before slow cleanup and heartbeat subscriptions are released", async (t) => {
    const e = await environment(t);
    const ledger = new state.Ledger();
    const host = {
        pi: { getAllTools: () => [], getActiveTools: () => [] },
        config: () => e.config,
        settings: () => ({}),
        ledger: () => ledger,
        authorize: async () => undefined,
    };
    let now = 1000;
    t.mock.method(Date, "now", () => now);
    let cleaning;
    const cleanupStarted = new Promise((resolve) => {
        cleaning = resolve;
    });
    let settle;
    const cleanup = new Promise((resolve) => {
        settle = resolve;
    });
    const runner = new runtime.Runtime(host, (options) => ({
        state: {},
        subscribe: () => () => {},
        abort() {},
        waitForIdle() {
            cleaning();
            return cleanup;
        },
        async prompt() {
            now += 2500;
            await options.initialState.tools.find((t) => t.name === "agent_report").execute(
                "report",
                report(),
            );
        },
    }));
    e.ctx.tools = [];
    const updates = [];
    let heartbeat;
    let unsubscribed = 0;
    const running = runner.run(
        [{ agent: "scout", task: "Slow cleanup" }],
        e.ctx,
        undefined,
        (update) => updates.push(update),
        (refresh) => {
            heartbeat = refresh;
            return () => unsubscribed++;
        },
    );
    await cleanupStarted;
    now += 10000;
    heartbeat();
    assert.equal(updates.at(-1).results[0].status, "running");
    const id = updates.at(-1).results[0].id;
    assert.throws(() => ledger.inputs([id]), /has not settled/);
    assert.equal(updates.at(-1).results[0].durationMs, 2500);
    settle();
    assert.equal((await running).results[0].durationMs, 2500);
    assert.equal(unsubscribed, 1);
    const count = updates.length;
    heartbeat();
    assert.equal(updates.length, count); // Stale callbacks cannot republish settled batches.
});

test("rapid streamed message updates coalesce while terminal snapshots remain immediate", async (t) => {
    const e = await environment(t);
    const ledger = new state.Ledger();
    const host = {
        pi: { getAllTools: () => [], getActiveTools: () => [] },
        config: () => e.config,
        settings: () => ({}),
        ledger: () => ledger,
        authorize: async () => undefined,
    };
    let listener;
    const runner = new runtime.Runtime(host, (options) => ({
        state: {},
        subscribe(callback) {
            listener = callback;
            return () => {};
        },
        abort() {},
        async waitForIdle() {},
        async prompt() {
            for (let i = 0; i < 20; i++) {
                listener({
                    type: "message_update",
                    assistantMessageEvent: { type: "text_delta", delta: `chunk ${i}` },
                });
            }
            await options.initialState.tools.find((t) => t.name === "agent_report").execute(
                "report",
                report(),
            );
        },
    }));
    e.ctx.tools = [];
    const updates = [];
    const result = await runner.run(
        [{ agent: "scout", task: "Stream" }],
        e.ctx,
        undefined,
        (batch) => updates.push(batch),
    );
    assert.equal(result.results[0].status, "complete");
    assert.equal(updates.length, 3); // queued, running, and immediate terminal snapshot
    assert.equal(updates.at(-1).results[0].status, "complete");
});

test("throwing runtime update consumer is disabled without aborting work, and unsubscribe cleanup is final", async (t) => {
    for (const unsubscribeThrows of [false, true]) {
        const e = await environment(t);
        const ledger = new state.Ledger();
        const warnings = [];
        t.mock.method(console, "warn", (...args) => warnings.push(args));
        const host = {
            pi: { getAllTools: () => [], getActiveTools: () => [] },
            config: () => e.config,
            settings: () => ({}),
            ledger: () => ledger,
            authorize: async () => undefined,
        };
        let started;
        const promptStarted = new Promise((resolve) => started = resolve);
        let release;
        const pending = new Promise((resolve) => release = resolve);
        let event;
        let aborts = 0;
        const runner = new runtime.Runtime(host, (options) => ({
            state: {},
            subscribe(callback) {
                event = callback;
                return () => {};
            },
            abort() {
                aborts++;
            },
            async waitForIdle() {},
            async prompt() {
                started();
                await pending;
                await options.initialState.tools.find((t) => t.name === "agent_report").execute(
                    "report",
                    report(),
                );
            },
        }));
        e.ctx.tools = [];
        let heartbeat;
        let unsubscribed = 0;
        let fail = false;
        let publications = 0;
        const running = runner.run([{ agent: "scout", task: "Quiet" }], e.ctx, undefined, () => {
            publications++;
            if (fail) throw new Error("runtime consumer failure");
        }, (refresh) => {
            heartbeat = refresh;
            return () => {
                unsubscribed++;
                if (unsubscribeThrows) throw new Error("unsubscribe failure");
            };
        });
        await promptStarted;
        fail = true;
        assert.doesNotThrow(heartbeat);
        const count = publications;
        assert.doesNotThrow(heartbeat);
        assert.doesNotThrow(() => event({ type: "tool_execution_start", toolName: "read" }));
        assert.equal(publications, count);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0][0], /Disabled runtime update subscriber/);
        assert.equal(aborts, 0);
        release();
        if (unsubscribeThrows) await assert.rejects(running, /unsubscribe failure/);
        else assert.equal((await running).results[0].status, "complete");
        assert.equal([...ledger.runs.values()][0].status, "complete");
        assert.equal(runner.busy, false);
        assert.equal(runner.controllers.size, 0);
        assert.equal(runner.children.size, 0);
        assert.equal(unsubscribed, 1);
        assert.doesNotThrow(heartbeat);
        assert.equal(publications, count);
        t.mock.restoreAll();
    }
});

test("mutation scope canonicalizes aliases and rejects workspace/symlink escapes and globs", async (t) => {
    const e = await environment(t);
    await mkdir(join(e.cwd, "src"));
    await symlink(join(e.cwd, "src"), join(e.cwd, "alias"));
    const [root] = await scheduling.ownership(e.cwd, ["src"]);
    const [child] = await scheduling.ownership(e.cwd, ["alias/file.ts"]);
    assert.ok(scheduling.contains(root, child));
    await assert.rejects(scheduling.ownership(e.cwd, ["../escape"]), /escapes/);
    await assert.rejects(scheduling.ownership(e.cwd, ["src/*.ts"]), /explicit/);
    await symlink(e.agentDir, join(e.cwd, "outside"));
    await assert.rejects(scheduling.ownership(e.cwd, ["outside/child"]), /escapes/);
});

test("cancelling a queued exclusive turn removes its barrier without starting it", async () => {
    const scheduler = new scheduling.Scheduler(2);
    const active = Promise.withResolvers();
    const ctrl = new AbortController();
    const first = scheduler.run({ id: "a", slot: "shared" }, () => active.promise);
    const cancelled = scheduler.run(
        { id: "b", slot: "exclusive", signal: ctrl.signal },
        async () => {
            assert.fail("cancelled job started");
        },
    );
    const later = scheduler.run({ id: "c", slot: "shared" }, async () => "later");
    ctrl.abort();
    await assert.rejects(cancelled, /Cancelled while queued/);
    assert.equal(await later, "later");
    assert.equal(scheduler.busy, true);
    active.resolve();
    await first;
    assert.equal(scheduler.busy, false);
});
test("declared scope blocks direct and nested mutations through path and symlink escapes", async (t) => {
    const touched = [];
    const mutate = async (_id, { path }) => {
        touched.push(path);
        return { content: [], details: {} };
    };
    const h = await harness(t, {
        tools: [
            tool("edit", mutate),
            tool("lsp_fix", mutate),
            tool("wrapper", async (_id, _args, _s, _u, ctx) => {
                await ctx.executeTool("edit", { path: "src/escape/other.ts" });
                await ctx.executeTool("lsp_fix", { path: "../outside.ts", write: true });
                return (await ctx.executeTool("edit", { path: "src/owned.ts" })).result;
            }, { annotations: { readOnlyHint: true } }),
        ],
        stream: (m, c) =>
            stream(
                m,
                turns(c) ? [call("agent_report", report())] : [
                    call("edit", { path: "elsewhere.ts" }),
                    call("wrapper", {}),
                ],
            ),
    });
    await mkdir(join(h.cwd, "src"));
    await symlink(h.agentDir, join(h.cwd, "src", "escape"));
    const result = await h.execute("subagents_run", {
        tasks: [{ agent: "worker", acceptance, task: "Scoped", writePaths: ["src"] }],
    });
    assert.equal(result.result.details.results[0].changed, true);
    assert.deepEqual(touched, ["src/owned.ts"]);
    const who = { writePaths: await scheduling.ownership(h.cwd, ["src"]) };
    await assert.rejects(
        runtime.checkMutationPaths(who, "ast_grep_replace", { paths: ["src/*.ts"] }, h.cwd),
        /glob/,
    );
    await assert.rejects(
        runtime.checkMutationPaths(
            who,
            "lsp_navigation",
            { operation: "rename", path: "src/x.ts" },
            h.cwd,
        ),
        /affected paths/,
    );
});
test(
    "turn limit, timeout, active/queued cancellation and shutdown cleanup",
    { timeout: 5000 },
    async (t) => {
        const h = await harness(t, {
            tools: [tool("read")],
            stream: (m) => stream(m, [call("read", {})]),
        });
        await mkdir(h.agentDir, { recursive: true });
        await writeFile(
            join(h.agentDir, "pi-subagents.json"),
            JSON.stringify({ maxTurns: 2, timeoutMs: 20, concurrency: 1 }),
        );
        await h.command("reload");
        const bounded = await h.execute("subagents_run", {
            tasks: [{ agent: "scout", task: "Loop" }],
        });
        assert.equal(bounded.result.details.results[0].turns, 2);
        assert.match(bounded.result.details.results[0].reason, /model turns/);
        const streamed = [];
        const released = [];
        t.after(registerSessionResourceCleanup((id) => released.push(id)));
        let started = Promise.withResolvers();
        h.ctx.modelRegistry.streamSimple = (m, _c, opts) => {
            streamed.push(opts.sessionId);
            started.resolve();
            const s = stream(m, [{ type: "text", text: "unused" }]);
            // Override with a delayed stream that listens for cancellation.
            return {
                async *[Symbol.asyncIterator]() {
                    if (!opts.signal.aborted) {
                        await new Promise((resolve) =>
                            opts.signal.addEventListener("abort", resolve, { once: true })
                        );
                    }
                    const message = {
                        role: "assistant",
                        content: [],
                        api: m.api,
                        provider: m.provider,
                        model: m.id,
                        stopReason: "aborted",
                        usage: state.emptyUsage(),
                        timestamp: Date.now(),
                    };
                    yield { type: "error", reason: "aborted", error: message };
                },
                result: () => s.result(),
            };
        };
        // Production timeouts are unref'ed; this abort-only fake stream has no live I/O.
        const keepAlive = setInterval(() => {}, 1000);
        try {
            const timeout = await h.execute("subagents_run", {
                tasks: [{ agent: "scout", task: "Timeout" }],
            });
            assert.match(timeout.result.details.results[0].reason, /timeout/);
        } finally {
            clearInterval(keepAlive);
        }
        const ctrl = new AbortController();
        started = Promise.withResolvers();
        const promise = h.execute("subagents_run", {
            tasks: [{ agent: "worker", acceptance, task: "Active" }, {
                agent: "worker",
                acceptance,
                task: "Queued",
            }],
        }, ctrl.signal);
        await started.promise;
        ctrl.abort();
        const cancelled = (await promise).result.details.results;
        assert.deepEqual(cancelled.map((r) => r.status), ["cancelled", "cancelled"]);
        assert.deepEqual(cancelled.map((r) => r.didStart), [true, undefined]);
        assert.equal(cancelled[1].durationMs, 0);

        started = Promise.withResolvers();
        const shutdown = h.execute("subagents_run", {
            tasks: [{ agent: "worker", acceptance, task: "Shutdown" }],
        });
        await started.promise;
        await h.emit("session_shutdown", { reason: "reload" });
        assert.equal((await shutdown).result.details.results[0].status, "cancelled");
        assert.equal(new Set(streamed).size, 3); // timeout, active cancellation, shutdown; not queued
        assert.deepEqual(released, streamed);
        const refused = await h.execute("subagents_run", {
            tasks: [{ agent: "scout", task: "Must not start" }],
        });
        assert.equal(refused.isError, true);
        assert.match(refused.result.content[0].text, /Agent configuration is unavailable/);

        const replacement = await harness(t, { tools: [tool("read")] });
        const recovered = await replacement.execute("subagents_run", {
            tasks: [{ agent: "scout", task: "Recovered" }],
        });
        const completed = recovered.result.details.results[0];
        assert.equal(completed.status, "complete");
        assert.deepEqual(released, [...streamed, `fake-parent:${completed.id}`]);
    },
);
