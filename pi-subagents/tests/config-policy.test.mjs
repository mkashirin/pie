import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { cfg, environment, harness, model, pause, policies, state, tool } from "./helpers.mjs";

test("malformed settings fields are rejected", () => {
    for (
        const bad of [
            { maxTurns: 0 },
            { wat: true },
            { agents: { worker: { thinking: "huge" } } },
            { classifications: { mystery: "safe" } },
            { default: { model: "unqualified" } },
            [],
        ]
    ) assert.throws(() => cfg.validateSettings(bad));
});
test("assignment precedence, provider slash parsing, auth and thinking validation", async (t) => {
    const e = await environment(t);
    const config = e.config;
    config.user = {
        default: { model: "other/family/model" },
        agents: { worker: { model: "other/family/model" } },
    };
    config.project = { agents: { worker: { model: "openai/old" } } };
    assert.deepEqual(cfg.splitModel("other/family/model"), ["other", "family/model"]);
    assert.equal(cfg.assignmentFor(config, {}, "worker").ref, "openai/old");
    const session = { agents: { worker: { model: "other/family/model" } } };
    assert.equal(
        (await cfg.resolveAssignment(config, session, "worker", e.ctx)).ref,
        "other/family/model",
    );
    await assert.rejects(
        cfg.resolveAssignment(
            config,
            { agents: { worker: { model: "no/model" } } },
            "worker",
            e.ctx,
        ),
        /unavailable/,
    );
    await assert.rejects(
        cfg.resolveAssignment(
            config,
            { agents: { worker: { thinking: "max" } } },
            "worker",
            e.ctx,
            true,
        ),
        /does not support/,
    );
    e.ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: false, error: "missing auth" });
    await assert.rejects(cfg.resolveAssignment(config, {}, "worker", e.ctx), /login/);
});
test("agy assignments are explicit, specialist-only and require workspace trust", async (t) => {
    const { config, ctx } = await environment(t);
    const ref = "agy/gemini-4-neon-xhigh";
    const specialist = { agents: { worker: { model: ref, thinking: "low" } } };
    assert.equal(cfg.assignmentFor(config, specialist, "worker").thinking, "xhigh");
    await assert.rejects(cfg.resolveAssignment(config, specialist, "worker", ctx, true), /effort/);
    await assert.rejects(
        cfg.resolveAssignment(config, specialist, "worker", {
            ...ctx,
            isProjectTrusted: () => false,
        }),
        /trusted Pi workspace/,
    );
    await assert.rejects(
        cfg.resolveAssignment(config, { default: { model: ref } }, "worker", ctx),
        /individual specialists/,
    );
    await assert.rejects(
        cfg.resolveAssignment(config, { agents: { master: { model: ref } } }, "master", ctx),
        /individual specialists/,
    );
});

test("Markdown defaults precede shared defaults; inherited thinking is normalized", async (t) => {
    const e = await environment(t);
    const d = e.config.definitions.get("worker");
    d.model = "other/family/model";
    e.config.user = { default: { model: "openai/old" } };
    assert.equal(cfg.assignmentFor(e.config, {}, "worker").ref, "other/family/model");
    d.thinking = "max";
    const a = await cfg.resolveAssignment(e.config, {}, "worker", e.ctx);
    assert.equal(a.thinking, "high");
    assert.match(a.normalization, /max/);
});
test("fixed role ceilings, inheritance subsets and deny precedence", async (t) => {
    const e = await environment(t);
    const worker = e.config.definitions.get("worker");
    const scout = e.config.definitions.get("scout");
    const reviewer = e.config.definitions.get("reviewer");
    const factChecker = e.config.definitions.get("research-validator");
    const session = { agents: { worker: { allowTools: ["read", "bash"], denyTools: ["bash"] } } };

    const decision = (d, name, args) =>
        policies.policyDecision(e.config, session, d, tool(name), true, args);

    assert.equal(decision(worker, "read").reason, undefined);
    assert.match(decision(worker, "bash").reason, /denied/);
    assert.match(decision(worker, "edit").reason, /allow subset/);
    assert.match(decision(scout, "bash").reason, /cannot use execute/);
    assert.equal(reviewer.profile, "validator");
    assert.equal(factChecker.profile, "validator");
    assert.match(decision(factChecker, "bash").reason, /cannot use execute/);
    assert.equal(decision(reviewer, "bash").reason, undefined); // ceiling permits explicit execution
    assert.match(
        policies.specialistToolDenial(reviewer, "execute", "bash", false),
        /explicit task.tools/,
    );
    assert.equal(policies.specialistToolDenial(reviewer, "execute", "bash", true), undefined);
    assert.match(
        policies.specialistToolDenial(reviewer, "unknown", "mystery", true),
        /classify a trusted reader/,
    );
    assert.equal(policies.specialistToolDenial(worker, "unknown", "mystery", false), undefined);
    assert.match(decision(reviewer, "edit").reason, /cannot use write/);
    assert.match(decision(worker, "subagents_run").reason, /cannot use delegate/);
    assert.equal(decision(scout, "mystery").capability, "unknown");
    assert.equal(
        policies.classify(tool("mystery", undefined, { annotations: { readOnlyHint: true } }), {}),
        "read",
    );
    assert.equal(
        policies.classify(tool("mystery", undefined, { annotations: { readOnlyHint: true } }), {
            mystery: "write",
        }),
        "write",
    );
    assert.equal(policies.classify(tool("lsp_navigation"), {}, { operation: "rename" }), "write");
    assert.equal(
        policies.classify(tool("lsp_navigation"), {}, { operation: "executeCommand" }),
        "execute",
    );
    assert.equal(policies.classify(tool("lsp_fix"), {}, { write: false }), "read");
    assert.equal(policies.classify(tool("lsp_fix"), { lsp_fix: "read" }, { write: true }), "write");
});
test("provider fact-checking roles cannot execute under the validator profile", async (t) => {
    const h = await harness(t, { tools: [tool("read"), tool("bash")] });
    h.pi.events.on("pi-subagents:role-providers:discover", ({ respond }) => {
        respond({
            version: 1,
            namespace: "fixture",
            roles: [{
                name: "fact-checker",
                description: "Verify evidence independently",
                profile: "validator",
                reportKind: "fact-check",
                prompt: "Check the evidence.",
                maxTools: ["read", "bash"],
            }],
        });
    });
    await h.command("reload");
    await h.command("tools fixture:fact-checker");
    assert.match(h.messages.at(-1).content, /fixture:fact-checker \(validator\)/);
    assert.match(h.messages.at(-1).content, /bash: execute - .*cannot use execute/);
    const denied = await h.execute("subagents_run", {
        tasks: [{ agent: "fixture:fact-checker", task: "Verify", tools: ["bash"] }],
    });
    assert.equal(denied.isError, true);
    assert.match(denied.result.content[0].text, /cannot use execute/);
});

test("qualified overrides are explicit and cannot widen a provider maximum", async (t) => {
    const h = await harness(t);
    const file = join(h.agentDir, "pi-subagents.json");
    const bare = { writer: { model: "other/family/model" } };
    await mkdir(h.agentDir, { recursive: true });
    await writeFile(file, JSON.stringify({ agents: bare }));
    await h.command("reload");
    await h.command("list");
    assert.doesNotMatch(h.messages.at(-1).content, /writer|visualizer|editor/);
    h.pi.events.on("pi-subagents:role-providers:discover", ({ respond }) => {
        respond({
            version: 1,
            namespace: "fixture",
            roles: [{
                name: "writer",
                description: "Fixture writer",
                profile: "worker",
                prompt: "Work on the fixture.",
                maxTools: ["read", "write"],
            }],
        });
    });
    await h.command("reload");
    await h.command("models");
    assert.match(h.messages.at(-1).content, /fixture:writer: openai\/old \(active model\)/);
    await h.command("model fixture:writer other/family/model --save");
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")).agents, {
        ...bare,
        "fixture:writer": { model: "other/family/model" },
    });
    for (const name of ["read", "write", "bash"]) h.pi.registerTool(tool(name));
    await h.command("tools fixture:writer allow read,bash");
    await h.command("tools fixture:writer deny read");
    await h.command("tools fixture:writer");
    const access = h.messages.at(-1).content;
    assert.match(access, /read: read - read is denied/);
    assert.match(access, /write: write - write is outside .* allow subset/);
    assert.match(access, /bash: execute - bash is outside .* provider tool maximum/);
});
test("unknown-tool consent is serialized, schema-keyed, denied headlessly and invalidated", async (t) => {
    const e = await environment(t);
    const consent = new policies.Consent();
    const mystery = tool("mystery");
    let calls = 0;
    let active = 0;
    assert.equal(await consent.approve("scout", mystery, {}, e.ctx), false);
    e.ctx.hasUI = true;
    e.ctx.ui.confirm = async () => {
        assert.equal(active++, 0);
        calls++;
        await pause(5);
        active--;
        return true;
    };
    assert.deepEqual(
        await Promise.all([
            consent.approve("scout", mystery, { a: 1 }, e.ctx),
            consent.approve("scout", mystery, { a: 2 }, e.ctx),
        ]),
        [true, true],
    );
    assert.equal(calls, 1);
    await consent.approve("worker", mystery, {}, e.ctx);
    assert.equal(calls, 2);
    await consent.approve(
        "scout",
        { ...mystery, parameters: { type: "object", properties: { a: { type: "string" } } } },
        {},
        e.ctx,
    );
    assert.equal(calls, 3);
    consent.clear();
    await consent.approve("scout", mystery, {}, e.ctx);
    assert.equal(calls, 4);
    e.ctx.ui.confirm = async () => {
        calls++;
        return false;
    };
    consent.clear();
    assert.equal(await consent.approve("scout", mystery, {}, e.ctx), false);
    assert.equal(await consent.approve("scout", mystery, {}, e.ctx), false);
    assert.equal(calls, 5);
});
test("command save/session settings, idle-only mutation and failed reload retention", async (t) => {
    const h = await harness(t);
    assert.ok(h.commands.has("subagents"));
    assert.ok(h.tools.has("subagents_run"));
    assert.equal(h.commands.has("agents"), false);
    assert.equal(h.tools.has("agents_run"), false);
    await h.command("model worker other/family/model");
    assert.equal(h.entries.at(-1).data.settings.agents.worker.model, "other/family/model");
    await assert.rejects(readFile(join(h.agentDir, "pi-subagents.json")));
    await h.command("model worker openai/old --save");
    const saved = JSON.parse(await readFile(join(h.agentDir, "pi-subagents.json"), "utf8"));
    assert.equal(saved.agents.worker.model, "openai/old");
    await h.command("model worker reset");
    await h.command("tools scout allow read");
    await h.command("tools scout deny read");
    assert.deepEqual(h.entries.at(-1).data.settings.agents.scout.denyTools, ["read"]);
    await h.command("tools scout inherit");
    assert.deepEqual(h.entries.at(-1).data.settings.agents.scout, {});
    h.ctx.isIdle = () => false;
    await h.command("thinking scout low");
    assert.match(h.messages.at(-1).content, /idle/);
    h.ctx.isIdle = () => true;
    await writeFile(join(h.agentDir, "pi-subagents.json"), "{bad");
    await h.command("reload");
    assert.match(h.messages.at(-1).content, /SyntaxError/);
    await h.command("models");
    assert.match(h.messages.at(-1).content, /worker: openai\/old/);
});
test("foreground is promptable; model/thinking switch/restore respects manual selection", async (t) => {
    const h = await harness(t);
    const original = h.ctx.model;
    await h.command("on");
    assert.equal(h.ctx.model.provider, "openai");
    assert.equal(h.ctx.thinkingLevel, "high");
    const event = { prompt: "Discuss choices", systemPromptOptions: { sections: {} } };
    await h.emit("before_agent_start", event);
    assert.match(event.systemPromptOptions.sections.subagents, /foreground/);
    await h.command("off");
    assert.equal(h.ctx.model, original);
    assert.equal(h.ctx.thinkingLevel, "low");
    await h.command("on");
    await h.pi.setModel(h.models[1]);
    h.pi.setThinkingLevel("medium");
    await pause(0);
    await h.command("off");
    assert.equal(h.ctx.model, h.models[1]);
    assert.equal(h.ctx.thinkingLevel, "medium");
    await h.command("on");
    assert.equal(h.ctx.model, h.models[1]);
});
test("active branch restores assignments and never imports abandoned branch data", async (t) => {
    const h = await harness(t);
    await h.command("model scout other/family/model");
    const selectedBranch = structuredClone(h.entries);
    await h.command("model scout openai/old");
    h.ctx.sessionManager.getBranch = () => selectedBranch;
    await h.emit("session_tree", {});
    await h.command("models");
    assert.match(h.messages.at(-1).content, /scout: other\/family\/model/);
    assert.equal(state.restore([]).mode.enabled, false);
});
