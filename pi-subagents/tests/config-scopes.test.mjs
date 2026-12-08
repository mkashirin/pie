import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { cfg, environment, harness, model, state } from "./helpers.mjs";
const canonical = "pi-subagents.json";
const legacy = "pi-openai-subagents.json";

async function json(dir, file, value) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, file), JSON.stringify(value));
}

function markdown(name, profile, body) {
    return `---\nname: ${name}\ndescription: Test ${name}\n${
        profile ? `profile: ${profile}\n` : ""
    }---\n${body}\n`;
}

test("each trusted scope prefers the new settings and falls back only when absent", async (t) => {
    const e = await environment(t);
    const project = join(e.cwd, ".pi");
    await json(e.agentDir, legacy, { maxTurns: 33 });
    await json(project, legacy, { maxTurns: 42 });
    await mkdir(join(e.agentDir, "pi-codex-subagents/agents"), { recursive: true });
    await writeFile(join(e.agentDir, "pi-codex-subagents.json"), "{ignored");
    await writeFile(join(e.agentDir, "pi-codex-subagents/agents/bad.md"), "ignored");

    const trusted = await cfg.loadConfiguration(e.agentDir, e.cwd, true);
    assert.equal(cfg.limits(trusted).maxTurns, 42);
    assert.equal(trusted.definitions.size, 8);
    await json(e.agentDir, canonical, { default: { model: "other/family/model" } });
    const untrusted = await cfg.loadConfiguration(e.agentDir, e.cwd, false);
    assert.equal(cfg.assignmentFor(untrusted, {}, "worker").ref, "other/family/model");
    assert.equal(untrusted.user.maxTurns, undefined, "canonical replaces, not merges");
    assert.deepEqual(untrusted.project, {});

    await writeFile(join(project, canonical), "{invalid project");
    await cfg.loadConfiguration(e.agentDir, e.cwd, false);
    await assert.rejects(cfg.loadConfiguration(e.agentDir, e.cwd, true), SyntaxError);
    await writeFile(join(e.agentDir, canonical), "{invalid canonical");
    await assert.rejects(cfg.loadConfiguration(e.agentDir, e.cwd, false), SyntaxError);
});

test("saving migrated preferences writes only the new filename", async (t) => {
    const h = await harness(t);
    const old = join(h.agentDir, legacy);
    await json(h.agentDir, legacy, {
        default: { model: "other/family/model", thinking: "high" },
        maxTurns: 31,
    });
    const before = await readFile(old, "utf8");
    await h.command("reload");
    await h.command("classify mystery read --save");
    await h.command("model default reset --save");
    const saved = JSON.parse(await readFile(join(h.agentDir, canonical), "utf8"));
    assert.deepEqual(saved, {
        default: { thinking: "high" },
        maxTurns: 31,
        classifications: { mystery: "read" },
    });
    assert.equal(await readFile(old, "utf8"), before);
});

test("master loads legacy assignments, definitions, session entries and commands", async (t) => {
    const h = await harness(t);
    const definitions = join(h.agentDir, "pi-subagents/agents");
    await mkdir(definitions, { recursive: true });
    await writeFile(
        join(definitions, "orchestrator.md"),
        markdown("orchestrator", "orchestrator", "Custom foreground"),
    );
    await writeFile(join(definitions, "finder.md"), markdown("finder", "scout", "Find code"));
    await json(h.agentDir, canonical, {
        agents: { orchestrator: { thinking: "low" }, scout: { thinking: "high" } },
    });
    const config = await cfg.loadConfiguration(h.agentDir, h.cwd, false);
    assert.equal(config.definitions.has("orchestrator"), false);
    assert.equal(config.definitions.get("master").prompt, "Custom foreground");
    assert.match(config.definitions.get("master").core, /foreground/);
    assert.deepEqual(
        cfg.groupedAgents(config).map((
            { group, agents },
        ) => [group, agents.map(({ name }) => name)]),
        [
            ["researcher", ["scout", "researcher", "finder"]],
            ["worker", ["worker", "gardener", "designer"]],
            ["validator", ["reviewer", "research-validator"]],
            ["master", ["master"]],
        ],
    );
    assert.deepEqual(
        cfg.validateSettings({
            agents: { orchestrator: { thinking: "low" }, master: { thinking: "high" } },
        }).agents,
        { master: { thinking: "high" } },
    );

    const old = {
        ...state.initialState(),
        settings: { agents: { orchestrator: { model: "other/family/model" } } },
    };
    h.entries.push({ type: "custom", customType: state.STATE_ENTRY, data: old });
    await h.emit("session_tree", {});
    await h.command("on");
    assert.equal(h.ctx.model.id, "family/model");
    assert.equal(h.ctx.thinkingLevel, "low");
    assert.ok(old.settings.agents.orchestrator, "existing session entries are not rewritten");
    await h.command("list");
    assert.match(h.messages.at(-1).content, /^master:\n {2}master \[master\]/m);
    await h.command("thinking orchestrator medium --save");
    assert.equal(h.ctx.thinkingLevel, "medium");
    assert.deepEqual(JSON.parse(await readFile(join(h.agentDir, canonical), "utf8")).agents, {
        master: { thinking: "medium" },
        scout: { thinking: "high" },
    });
});

test("legacy definitions remain active until a canonical directory exists in that scope", async (t) => {
    const e = await environment(t);
    const old = join(e.agentDir, "pi-openai-subagents/agents");
    const next = join(e.agentDir, "pi-subagents/agents");
    await mkdir(old, { recursive: true });
    await writeFile(join(old, "custom.md"), markdown("custom", "scout", "previous definition"));
    const fromLegacy = await cfg.loadConfiguration(e.agentDir, e.cwd, true);
    assert.equal(fromLegacy.definitions.get("custom").source, join(old, "custom.md"));

    await mkdir(next, { recursive: true });
    const fromCanonical = await cfg.loadConfiguration(e.agentDir, e.cwd, true);
    assert.equal(fromCanonical.definitions.has("custom"), false);
    await writeFile(join(next, "custom.md"), "invalid");
    await assert.rejects(
        cfg.loadConfiguration(e.agentDir, e.cwd, true),
        /instructions are required/,
    );
});
test("definition layers respect project trust and preserve builtin profiles and cores", async (t) => {
    const e = await environment(t);
    const dirs = [
        join(e.agentDir, "pi-subagents/agents"),
        join(e.cwd, ".pi/pi-subagents/agents"),
    ];
    for (const [i, dir] of dirs.entries()) {
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "worker.md"), markdown("worker", "worker", `layer ${i}`));
        await writeFile(
            join(dir, "custom.md"),
            markdown("custom", i ? "researcher" : "scout", `layer ${i}`),
        );
    }
    const user = await cfg.loadConfiguration(e.agentDir, e.cwd, false);
    assert.equal(user.definitions.get("worker").prompt, "layer 0");
    assert.equal(user.definitions.get("custom").profile, "researcher");
    assert.equal(user.definitions.get("custom").reportKind, "inspection");
    const c = await cfg.loadConfiguration(e.agentDir, e.cwd, true);
    assert.equal(c.definitions.get("worker").prompt, "layer 1");
    assert.match(c.definitions.get("worker").core, /Implement the assigned task/);
    assert.equal(c.definitions.get("custom").profile, "researcher");
    assert.equal(c.definitions.get("custom").reportKind, "research");
    assert.equal(c.definitions.get("custom").core, "");
    await writeFile(join(dirs[1], "custom.md"), markdown("custom", undefined, "missing"));
    await assert.rejects(cfg.loadConfiguration(e.agentDir, e.cwd, true), /profile/);
    await writeFile(join(dirs[1], "custom.md"), markdown("custom", "unknown", "invalid"));
    await assert.rejects(cfg.loadConfiguration(e.agentDir, e.cwd, true), /profile/);
    await writeFile(join(dirs[1], "custom.md"), markdown("worker", "worker", "duplicate"));
    await assert.rejects(cfg.loadConfiguration(e.agentDir, e.cwd, true), /duplicate/);
    await writeFile(join(dirs[1], "custom.md"), markdown("custom", "scout", "valid"));
    await writeFile(join(dirs[1], "worker.md"), markdown("worker", "scout", "invalid"));
    await assert.rejects(cfg.loadConfiguration(e.agentDir, e.cwd, true), /profile/);
});
test("built-in names share group profiles without sharing report requirements", async (t) => {
    const e = await environment(t);
    const dir = join(e.agentDir, "pi-subagents/agents");
    await mkdir(dir, { recursive: true });
    const builtin = join(dir, "scout.md");
    await writeFile(builtin, markdown("scout", "researcher", "Custom reconnaissance."));
    const { definitions } = await cfg.loadConfiguration(e.agentDir, e.cwd, false);
    assert.deepEqual(
        [
            "scout",
            "researcher",
            "worker",
            "gardener",
            "designer",
            "reviewer",
            "research-validator",
            "master",
        ]
            .map((name) => {
                const { profile, reportKind } = definitions.get(name);
                return [profile, reportKind];
            }),
        [
            ["researcher", "inspection"],
            ["researcher", "research"],
            ["worker", undefined],
            ["worker", undefined],
            ["worker", undefined],
            ["validator", "review"],
            ["validator", "fact-check"],
            ["master", undefined],
        ],
    );
    await writeFile(
        builtin,
        markdown("scout", "researcher", "Wrong report kind.")
            .replace("profile: researcher\n", "profile: researcher\nreportKind: research\n"),
    );
    await assert.rejects(cfg.loadConfiguration(e.agentDir, e.cwd, false), /changed base profile/);
});

test("local Designer guidance supplements the bundled core but cannot change profile", async (t) => {
    const e = await environment(t);
    const dir = join(e.agentDir, "pi-subagents/agents");
    await mkdir(dir, { recursive: true });
    const path = join(dir, "designer.md");
    const local = "Prefer the project form library.";
    await writeFile(path, markdown("designer", "worker", local));
    const { definitions } = await cfg.loadConfiguration(e.agentDir, e.cwd, false);
    const designer = definitions.get("designer");
    assert.equal(designer.prompt, local);
    assert.match(designer.core, /DESIGN\.md/);
    await writeFile(path, markdown("designer", "validator", local));
    await assert.rejects(cfg.loadConfiguration(e.agentDir, e.cwd, false), /changed base profile/);
});

test("qualified assignment keys do not let Markdown define provider roles", async (t) => {
    const e = await environment(t);
    const project = join(e.cwd, ".pi");
    const agents = { "pi-sci:writer": { thinking: "low" }, writer: { thinking: "high" } };
    await json(project, canonical, { agents });
    const dir = join(project, "pi-subagents/agents");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "writer.md"), markdown("writer", "worker", "Local only"));
    const untrusted = await cfg.loadConfiguration(e.agentDir, e.cwd, false);
    assert.deepEqual(untrusted.project, {});
    const trusted = await cfg.loadConfiguration(e.agentDir, e.cwd, true);
    assert.deepEqual(trusted.project.agents, agents);
    assert.equal(trusted.definitions.get("writer").prompt, "Local only");
    assert.equal(trusted.definitions.has("pi-sci:writer"), false);
    await writeFile(join(dir, "writer.md"), markdown("pi-sci:writer", "worker", "Impostor"));
    await assert.rejects(cfg.loadConfiguration(e.agentDir, e.cwd, true), /name.*required/);
    for (
        const name of [
            "pi-sci:",
            ":writer",
            "pi-sci:writer:extra",
            "Pi-sci:writer",
            `sci:${"a".repeat(65)}`,
        ]
    ) {
        assert.throws(() => cfg.validateSettings({ agents: { [name]: {} } }), /invalid agent name/);
    }
});

test("test environment isolates inherited credentials and restores environment", async (t) => {
    const key = "OPENAI_API_KEY";
    const previous = process.env[key];
    process.env[key] = "sentinel-not-a-real-credential";
    const e = await environment(t);
    t.after(() => {
        try {
            assert.equal(process.env[key], "sentinel-not-a-real-credential");
        } finally {
            if (previous === undefined) delete process.env[key];
            else process.env[key] = previous;
        }
    });
    assert.equal(process.env[key], undefined);
    assert.equal(process.env.HOME, e.dir);
    assert.equal(process.env.PI_CODING_AGENT_DIR, e.agentDir);
    assert.equal(process.env.PI_OFFLINE, "1");
});

test("unassigned roles inherit a physical model from any provider, without a fallback", async (t) => {
    const e = await environment(t);
    const anthropic = { ...model("anthropic", "active"), api: "anthropic-messages" };
    const managed = model("openai-multi", "active");
    for (const active of [model("openai", "active"), managed, anthropic]) {
        e.ctx.model = active;
        e.ctx.modelRegistry.find = (provider, id) =>
            provider === active.provider && id === active.id ? active : undefined;
        const selected = await cfg.resolveAssignment(e.config, {}, "worker", e.ctx);
        assert.equal(selected.model, active);
        assert.equal(selected.ref, `${active.provider}/active`);
        assert.equal(selected.modelSource, "active model");
    }

    const virtual = { ...managed, api: "pi-virtual" };
    for (const active of [undefined, virtual]) {
        e.ctx.model = active;
        await assert.rejects(
            cfg.resolveAssignment(e.config, {}, "worker", e.ctx),
            /No active physical/,
        );
    }
    e.ctx.modelRegistry.find = () => virtual;
    await assert.rejects(
        cfg.resolveAssignment(
            e.config,
            { default: { model: "openai-multi/active" } },
            "worker",
            e.ctx,
        ),
        /Physical chat model .* unavailable/,
    );

    e.ctx.model = managed;
    e.ctx.modelRegistry.find = () => managed;
    e.ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: false, error: "missing auth" });
    await assert.rejects(cfg.resolveAssignment(e.config, {}, "worker", e.ctx), /\/openai-accounts/);
});
