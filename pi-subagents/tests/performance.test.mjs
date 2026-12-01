import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
    acceptance,
    call,
    environment,
    harness,
    report,
    runtime,
    searchPacket,
    state,
    stream,
    tool,
} from "./helpers.mjs";

function deferred() {
    let resolve;
    const promise = new Promise((done) => resolve = done);
    return { promise, resolve };
}

function hostFor(e, ledger = new state.Ledger()) {
    e.ctx.tools = [];
    return {
        pi: { getAllTools: () => [], getActiveTools: () => [] },
        config: () => e.config,
        settings: () => ({}),
        ledger: () => ledger,
        authorize: async () => undefined,
    };
}

function child(prompt) {
    return {
        state: {},
        subscribe: () => () => {},
        abort() {},
        async waitForIdle() {},
        prompt,
    };
}

test("progress omits evidence payloads, reuses frozen settled runs, and retains complete final data", async (t) => {
    const e = await environment(t);
    const ledger = new state.Ledger();
    const host = hostFor(e, ledger);
    const waiting = deferred();
    const release = deferred();
    const completed = deferred();
    t.after(() => release.resolve());
    const updates = [];
    let heartbeat;
    let payloadReads = 0;
    const evidence = {
        id: "evidence-large",
        owner: "",
        tool: "openai_search",
        retrievedAt: "2026-01-01T00:00:00.000Z",
        isError: false,
        inspection: "search",
        text: "large evidence ".repeat(200000),
        get details() {
            payloadReads++;
            return { full: "provider packet" };
        },
    };
    const runner = new runtime.Runtime(host, (options) =>
        child(async (input) => {
            if (input.includes("Wait for sibling")) {
                waiting.resolve();
                await release.promise;
            } else {
                const run = [...ledger.runs.values()].find((r) => r.task === "Retrieve evidence");
                evidence.owner = run.id;
                run.evidence.push(evidence);
            }
            await options.initialState.tools.find((tool) => tool.name === "agent_report").execute(
                "report",
                report({ summary: "Full final report", verification: ["Inspected"] }),
            );
        }));
    const pending = runner.run(
        [
            { agent: "scout", task: "Retrieve evidence" },
            { agent: "scout", task: "Wait for sibling" },
        ],
        e.ctx,
        undefined,
        (batch) => {
            updates.push(batch);
            if (batch.results[0].reportBytes > 0) completed.resolve();
        },
        (refresh) => {
            heartbeat = refresh;
            return () => {};
        },
    );
    await Promise.all([waiting.promise, completed.promise]);
    const terminal = updates.at(-1).results[0];
    const saved = JSON.stringify(terminal);
    assert.deepEqual(terminal.evidence, [{
        id: evidence.id,
        owner: evidence.owner,
        tool: evidence.tool,
        retrievedAt: evidence.retrievedAt,
        isError: false,
        inspection: "search",
    }]);
    assert.equal(payloadReads, 0);
    assert.ok(Object.isFrozen(terminal));
    assert.ok(Object.isFrozen(terminal.report.verification));
    assert.throws(() => terminal.report.verification.push("mutate"), TypeError);
    for (let i = 0; i < 5; i++) {
        heartbeat();
        assert.strictEqual(updates.at(-1).results[0], terminal);
    }
    assert.equal(JSON.stringify(terminal), saved);
    assert.ok(JSON.stringify(updates).length < evidence.text.length / 10);
    release.resolve();
    const final = await pending;
    assert.equal(payloadReads, 0);
    assert.strictEqual(final.results[0].evidence[0], evidence);
    assert.equal(final.results[0].evidence[0].details.full, "provider packet");
    assert.equal(final.results[0].evidence[0].text, evidence.text);
    assert.equal(
        final.results[0].reportBytes,
        Buffer.byteLength(state.reportText(final.results[0])),
    );
    assert.equal(final.results[0].report.summary, "Full final report");
    assert.ok(!Object.isFrozen(final.results[0].report));
    const count = updates.length;
    heartbeat();
    assert.equal(updates.length, count);
});

test("headless runtime without a progress consumer does not clone progress snapshots", async (t) => {
    const e = await environment(t);
    const host = hostFor(e);
    let clones = 0;
    const clone = globalThis.structuredClone;
    t.mock.method(globalThis, "structuredClone", (...args) => {
        clones++;
        return clone(...args);
    });
    const runner = new runtime.Runtime(host, (options) =>
        child(async () => {
            await options.initialState.tools.find((tool) => tool.name === "agent_report").execute(
                "report",
                report(),
            );
        }));
    const result = await runner.run([{ agent: "scout", task: "Inspect" }], e.ctx);
    assert.equal(result.results[0].status, "complete");
    assert.equal(clones, 0);
});

test("streaming a nested tool does not republish unchanged fleet snapshots", async (t) => {
    let updates = 0;
    let burstUpdates;
    const h = await harness(t, {
        tools: [tool("read", async (_id, _args, _signal, onUpdate) => {
            const before = updates;
            const partial = { content: [{ type: "text", text: "working" }], details: {} };
            for (let i = 0; i < 1000; i++) onUpdate?.(partial);
            burstUpdates = updates - before;
            return partial;
        })],
        stream: (m, context) =>
            stream(m, [
                context.messages.some((msg) => msg.role === "toolResult")
                    ? call("agent_report", report())
                    : call("read", { path: "fixture.txt" }),
            ]),
    });
    let lastStatus;
    const final = await h.execute(
        "subagents_run",
        {
            tasks: [{ agent: "scout", task: "Read a streaming tool" }],
        },
        undefined,
        undefined,
        (update) => {
            updates++;
            lastStatus = update.details.results[0].status;
        },
    );
    assert.equal(burstUpdates, 0);
    assert.equal(lastStatus, "complete");
    assert.equal(final.result.details.results[0].status, "complete");
});

test("headless extension without onUpdate skips progress while preserving final results", async (t) => {
    const h = await harness(t);
    const cloned = [];
    const clone = globalThis.structuredClone;
    t.mock.method(globalThis, "structuredClone", (value) => {
        cloned.push(value);
        return clone(value);
    });
    const final = (await h.execute("subagents_run", {
        tasks: [{ agent: "scout", task: "Inspect without progress" }],
    })).result;
    assert.equal(final.details.results[0].status, "complete");
    assert.equal(final.structuredContent.results[0].id, final.details.results[0].id);
    assert.ok(cloned.every((value) => !("reportBytes" in value)));
});

test("final serialization selects native JSON for small results and the fast path for large evidence", async (t) => {
    const sourceText = "Source answer. ".repeat(10000);
    const h = await harness(t, {
        tools: [tool("openai_search", async () => ({
            content: [{ type: "text", text: sourceText }],
            details: searchPacket(),
        }))],
    });
    let batchSerializations = 0;
    const stringify = JSON.stringify;
    t.mock.method(JSON, "stringify", (value, ...args) => {
        if (Array.isArray(value?.results) && typeof value?.partial === "boolean") {
            batchSerializations++;
        }
        return stringify(value, ...args);
    });
    await h.execute("subagents_run", { tasks: [{ agent: "scout", task: "Small report" }] });
    assert.equal(batchSerializations, 1);
    h.ctx.modelRegistry.streamSimple = (model, context) =>
        stream(model, [
            context.messages.some((message) =>
                    message.role === "toolResult" && message.toolName === "openai_search"
                )
                ? call(
                    "agent_report",
                    report({
                        claims: [{
                            claim: "Source inspected",
                            evidence: [],
                            urls: [],
                            date: "",
                            uncertainty: "",
                        }],
                    }),
                )
                : call("openai_search", { queries: ["primary source"] }),
        ]);
    const final = (await h.execute("subagents_run", {
        tasks: [{ agent: "researcher", task: "Inspect large evidence" }],
    })).result;
    assert.equal(final.details.results[0].status, "complete");
    assert.equal(batchSerializations, 1); // The large batch never encodes its strings.
    assert.ok(final.structuredContent.results[0].evidence[0].text.startsWith(sourceText));
    assert.deepEqual(final.structuredContent, JSON.parse(stringify(final.details)));
    assert.notEqual(
        final.structuredContent.results[0].evidence[0],
        final.details.results[0].evidence[0],
    );
});

test("repeated role assignments authenticate once per batch and refresh on subsequent calls", async (t) => {
    const e = await environment(t);
    const host = hostFor(e);
    let authentications = 0;
    e.ctx.modelRegistry.getApiKeyAndHeaders = async () => {
        authentications++;
        return { ok: true, apiKey: "fake" };
    };
    const runner = new runtime.Runtime(host, (options) =>
        child(async () => {
            await options.initialState.tools.find((tool) => tool.name === "agent_report").execute(
                "report",
                report(),
            );
        }));
    const tasks = ["one", "two", "three"].map((task) => ({ agent: "scout", task }));
    assert.equal((await runner.run(tasks, e.ctx)).partial, false);
    assert.equal(authentications, 1);
    host.ledger().newWorkflow();
    assert.equal((await runner.run(tasks, e.ctx)).partial, false);
    assert.equal(authentications, 2);
});

test("duplicate dispatch is atomic across siblings and calls, not a result cache", async (t) => {
    const e = await environment(t);
    const ledger = new state.Ledger();
    const host = hostFor(e, ledger);
    const entered = deferred();
    const release = deferred();
    t.after(() => release.resolve());
    let starts = 0;
    let fail = false;
    let wait = false;
    const runner = new runtime.Runtime(host, (options) =>
        child(async () => {
            starts++;
            if (wait && starts === 1) {
                entered.resolve();
                await release.promise;
            }
            if (fail) throw new Error("fixture failed");
            await options.initialState.tools.at(-1).execute("report", report());
        }));
    const task = { agent: "scout", task: "Inspect allocation" };
    await assert.rejects(
        runner.run([task, { task: task.task, agent: task.agent }], e.ctx),
        /duplicate/i,
    );
    assert.equal(starts, 0);
    assert.equal(ledger.runs.size, 0);

    wait = true;
    const first = runner.run([task], e.ctx);
    await entered.promise;
    const [id] = ledger.runs.keys();
    try {
        await assert.rejects(
            runner.run([{ ...task, task: "Unrelated" }, task], e.ctx),
            new RegExp(id),
        );
        assert.equal(ledger.runs.size, 1);
    } finally {
        release.resolve();
    }
    await first;
    await assert.rejects(runner.run([task], e.ctx), new RegExp(id));
    assert.equal(starts, 1);
    // A linked follow-up is new work. Repeating an input ID supplies its report only once.
    const followup = (await runner.run([{ ...task, inputs: [id, id] }], e.ctx)).results[0];
    assert.deepEqual(followup.inputs, [id]);
    ledger.mutation();
    fail = true;
    assert.equal((await runner.run([task], e.ctx)).results[0].status, "failed");
    fail = false;
    assert.equal((await runner.run([task], e.ctx)).results[0].status, "complete");
    ledger.newWorkflow();
    assert.equal((await runner.run([task], e.ctx)).results[0].status, "complete");
    assert.equal(starts, 5);
});

test("distinct handoffs receive the same report once per prompt and format it once per batch", async (t) => {
    const prompts = [];
    const marker = "Observed the fixture allocator";
    const h = await harness(t, {
        stream: (m, context) => {
            prompts.push(
                JSON.stringify(context.messages.find((msg) => msg.role === "user").content),
            );
            return stream(m, [call("agent_report", report({ summary: marker }))]);
        },
    });
    const run = (...tasks) => h.execute("subagents_run", { tasks });
    const source = await run({ agent: "scout", task: "Inspect allocation" });
    const id = source.result.details.results[0].id;
    let projections = 0;
    const stringify = JSON.stringify;
    t.mock.method(JSON, "stringify", (value, ...args) => {
        if (value?.inputIds?.includes(id) && Array.isArray(value.records)) projections++;
        return stringify(value, ...args);
    });
    const handoff = await run(
        { agent: "scout", task: "Trace initialization", inputs: [id, id] },
        { agent: "scout", task: "Trace teardown", inputs: [id] },
    );
    assert.equal(handoff.result.details.partial, false);
    assert.deepEqual(prompts.map((prompt) => prompt.split(marker).length - 1), [0, 1, 1]);
    assert.equal(projections, 1);
});

test("queued children and later batches load fresh project context at their actual start", async (t) => {
    const e = await environment(t);
    const host = hostFor(e);
    e.config.user.concurrency = 1;
    await writeFile(join(e.cwd, "AGENTS.md"), "Original instructions");
    const prompts = [];
    const runner = new runtime.Runtime(host, (options) => {
        prompts.push(options.initialState.systemPrompt);
        return child(async (input) => {
            if (input.includes("Update instructions")) {
                await writeFile(join(e.cwd, "AGENTS.override.md"), "New overriding instructions");
            }
            await options.initialState.tools.find((tool) => tool.name === "agent_report").execute(
                "report",
                report(),
            );
        });
    });
    const result = await runner.run([
        { agent: "worker", acceptance, task: "Update instructions" },
        { agent: "scout", task: "Inspect queued" },
    ], e.ctx);
    assert.equal(result.partial, false);
    assert.match(prompts[0], /Original instructions/);
    assert.match(prompts[1], /New overriding instructions/);
    assert.doesNotMatch(prompts[1], /Original instructions/);
    await writeFile(join(e.cwd, "AGENTS.override.md"), "External subsequent instructions");
    await runner.run([{ agent: "scout", task: "Inspect later" }], e.ctx);
    assert.match(prompts[2], /External subsequent instructions/);
});
