import { visibleWidth } from "@earendil-works/pi-tui";
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { createTuiHarness } from "../../tests/support/interaction-harness.mjs";
import { cfg, harness, model, state, tool } from "./helpers.mjs";

const savedPath = (h) => join(h.agentDir, cfg.CONFIG_FILE);
const session = (h) => h.entries.findLast((entry) => entry.customType === state.STATE_ENTRY)?.data;

/** Drive the native RPC select API, verifying the screens and that options map to raw IDs. */
function choose(h, steps) {
    h.ctx.ui.select = (title, options) => {
        assert.ok(steps.length, `Unexpected screen: ${title}`);
        const [prefix, choice, inspect] = steps.shift();
        assert.ok(title.startsWith(prefix), `Expected ${prefix}, got ${title}`);
        if (choice) assert.ok(options.includes(choice), `${choice} missing from ${options}`);
        inspect?.(title, options);
        return Promise.resolve(choice);
    };
    return () => assert.deepEqual(steps, []);
}

const scoutSettings = [
    ["Subagents settings", "Agent settings"],
    ["Agent settings · Groups", "Researcher"],
    ["Agent settings · Researcher", "scout"],
];
const leaveScoutSettings = [
    ["scout\n", "Back"],
    ["Agent settings · Researcher", "Back"],
    ["Agent settings · Groups", "Back"],
];
const agentModel = [
    ...scoutSettings,
    ["scout\n", "Model"],
    ["scout · Model", "other/family/model"],
];

async function press(tui, key) {
    tui.press(key);
    await tui.waitForPending();
}

test("bare /subagents opens the searchable pi-kit menu; Back discards an unconfirmed assignment", async (t) => {
    const h = await harness(t, { mode: "tui", hasUI: true });
    h.models.push({ ...model("virtual", "route"), api: "pi-virtual" });
    const tui = createTuiHarness({ width: 60, rows: 30 });
    h.ctx.ui.custom = tui.custom;
    const running = h.command("");
    await tui.waitForOpen();
    assert.match(tui.render().join("\n"), /Subagents settings/);
    assert.equal(tui.render().filter((row) => row === "─".repeat(60)).length, 3);
    await press(tui, "down");
    await press(tui, "enter");
    const groups = tui.render().join("\n");
    assert.match(groups, /Researcher · scout, researcher/);
    assert.match(groups, /Worker · worker, gardener, designer/);
    assert.match(groups, /Validator · reviewer, research-validator/);
    assert.doesNotMatch(groups, /\b(writer|visualizer|editor)\b/);
    assert.match(groups, /Master · Foreground agent/);
    await press(tui, "enter");
    tui.type("scout");
    await press(tui, "enter");
    await press(tui, "enter");
    assert.match(tui.render().join("\n"), /scout · Model/);
    assert.doesNotMatch(tui.render().join("\n"), /virtual\/route/);
    assert.ok(tui.resize({ width: 12, rows: 8 }).every((line) => visibleWidth(line) <= 12));
    tui.resize({ width: 60, rows: 30 });
    tui.type("other/family");
    await press(tui, "enter");
    assert.match(tui.render().join("\n"), /This session only/);
    await press(tui, "escape");
    assert.equal(session(h), undefined);
    await press(tui, "enter");
    await press(tui, "enter");
    assert.equal(session(h).settings.agents.scout.model, "other/family/model");
    await assert.rejects(readFile(savedPath(h)), { code: "ENOENT" });
    await press(tui, "ctrl+c");
    await running;
    assert.equal(tui.disposals, 1);
});

test("Master group opens foreground settings directly", async (t) => {
    const h = await harness(t, { mode: "rpc", hasUI: true });
    const done = choose(h, [
        ["Subagents settings", "Agent settings"],
        ["Agent settings · Groups", "Master"],
        ["master\n", "Thinking level"],
        ["master · Thinking level", "medium"],
        ["Apply change\nmaster · Thinking: medium", "This session only"],
        ["master · Thinking level", "Back"],
        ["master\n", "Back"],
        ["Agent settings · Groups", "Back"],
        ["Subagents settings"],
    ]);
    await h.command("settings");
    done();
    assert.deepEqual(session(h).settings.agents, { master: { thinking: "medium" } });
});

test("RPC saves a shared default without overriding the project or keeping an old session value", async (t) => {
    const h = await harness(t, { mode: "rpc", hasUI: true });
    h.ctx.isProjectTrusted = () => true;
    const project = join(h.cwd, ".pi");
    await mkdir(project);
    await writeFile(
        join(project, cfg.CONFIG_FILE),
        JSON.stringify({ default: { thinking: "high" } }),
    );
    await h.command("reload");
    await h.command("thinking default medium");
    const done = choose(h, [
        ["Subagents settings", "Shared defaults"],
        ["Shared defaults\n", "Thinking level", (title) => assert.match(title, /Thinking: medium/)],
        ["Shared defaults · Thinking level", "low"],
        ["Apply change\nShared defaults · Thinking: low", "Save as user default"],
        ["Shared defaults · Thinking level", "Back", (title) => assert.match(title, /high/)],
        ["Shared defaults\n", "Back"],
        ["Subagents settings"],
    ]);
    await h.command("settings");
    done();
    assert.deepEqual(JSON.parse(await readFile(savedPath(h), "utf8")), {
        default: { thinking: "low" },
    });
    assert.equal(session(h).settings.default.thinking, undefined);
    assert.deepEqual(JSON.parse(await readFile(join(project, cfg.CONFIG_FILE), "utf8")), {
        default: { thinking: "high" },
    });
});

test("tool checklists preserve the other list and classifications can be reset", async (t) => {
    const h = await harness(t, {
        mode: "rpc",
        hasUI: true,
        tools: [tool("read"), tool("bash"), tool("mystery")],
    });
    await h.command("tools scout deny mystery");
    const done = choose(h, [
        ...scoutSettings,
        ["scout\n", "Tool policy"],
        ["scout · Tool policy", "Edit allow list"],
        ["scout · Allow list", "[ ] read"],
        ["scout · Allow list", "Confirm selection (1)"],
        ["Apply change\nscout · Allow list: read", "Save as user default"],
        ["scout · Allow list", "Back"],
        ["scout · Tool policy", "Back", (title) => {
            assert.match(title, /Allow list: read \(user agent\)/);
            assert.match(title, /Deny list: mystery \(session agent\)/);
        }],
        ...leaveScoutSettings,
        ["Subagents settings", "Tool classifications"],
        [
            "Tool classifications",
            "mystery",
            (_title, options) => assert.ok(!options.includes("bash")),
        ],
        ["mystery · Classification\nCurrent: unknown", "read"],
        ["Apply change\nmystery · Classification: read", "This session only"],
        ["mystery · Classification\nCurrent: read", "Reset classification override"],
        ["Apply change\nmystery · Classification: Reset override", "This session only"],
        ["mystery · Classification\nCurrent: unknown", "Back"],
        ["Tool classifications", "Back"],
        ["Subagents settings"],
    ]);
    await h.command("settings");
    done();
    assert.deepEqual(JSON.parse(await readFile(savedPath(h), "utf8")), {
        agents: { scout: { allowTools: ["read"] } },
    });
    assert.deepEqual(session(h).settings.agents.scout, { denyTools: ["mystery"] });
    const changes = h.entries.filter((entry) => entry.customType === state.STATE_ENTRY);
    assert.equal(changes.at(-2).data.settings.classifications.mystery, "read");
    assert.equal(session(h).settings.classifications.mystery, undefined);
});

test("RPC reports validation and idle errors without leaving the confirmation screen or saving", async (t) => {
    const h = await harness(t, { mode: "rpc", hasUI: true });
    const errors = [];
    h.ctx.ui.notify = (message, severity) => errors.push({ message, severity });
    h.ctx.modelRegistry.getApiKeyAndHeaders = () =>
        Promise.resolve({ ok: false, error: "unavailable" });
    const done = choose(h, [
        ...agentModel,
        ["Apply change", "Save as user default"],
        ["Apply change", "This session only", () => {
            h.ctx.isIdle = () => false;
        }],
        ["Apply change", "Back"],
        ["scout · Model", "Back"],
        ...leaveScoutSettings,
        ["Subagents settings"],
    ]);
    await h.command("settings");
    done();
    assert.deepEqual(errors.map((notice) => notice.severity), ["error", "error"]);
    assert.match(errors[0].message, /unavailable/);
    assert.match(errors[1].message, /only while idle/);
    assert.equal(session(h), undefined);
    await assert.rejects(readFile(savedPath(h)), { code: "ENOENT" });
});

test("backing out during validation cannot start a competing settings commit", async (t) => {
    const h = await harness(t, { mode: "tui", hasUI: true });
    const tui = createTuiHarness();
    h.ctx.ui.custom = tui.custom;
    const notices = [];
    h.ctx.ui.notify = (message) => notices.push(message);
    const { promise: auth, resolve } = Promise.withResolvers();
    let validations = 0;
    h.ctx.modelRegistry.getApiKeyAndHeaders = () => {
        validations++;
        return auth;
    };
    const opening = h.command("settings");
    await tui.waitForOpen();
    await press(tui, "enter"); // Shared defaults
    await press(tui, "enter"); // Model
    tui.type("other/family");
    await press(tui, "enter");
    await press(tui, "enter"); // Confirm this session
    assert.equal(validations, 1);
    await press(tui, "escape");
    await press(tui, "enter");
    await press(tui, "enter");
    assert.equal(validations, 1);
    assert.deepEqual(notices, ["Another settings change is still in progress"]);
    resolve({ ok: true, apiKey: "fake" });
    await tui.waitForPending();
    assert.equal(session(h).settings.default.model, "other/family/model");
    await press(tui, "ctrl+c");
    await opening;
});

test(
    "branch changes close the menu and discard a late model validation",
    { timeout: 3000 },
    async (t) => {
        const h = await harness(t, { mode: "rpc", hasUI: true });
        const { promise: started, resolve: start } = Promise.withResolvers();
        const { promise: auth, resolve } = Promise.withResolvers();
        h.ctx.modelRegistry.getApiKeyAndHeaders = () => {
            start();
            return auth;
        };
        const done = choose(h, [...agentModel, ["Apply change", "Save as user default"]]);
        const opening = h.command("settings");
        await started;
        await h.emit("session_tree", {});
        await opening;
        done();
        resolve({ ok: true, apiKey: "fake" });
        await tick();
        assert.equal(session(h), undefined);
        await assert.rejects(readFile(savedPath(h)), { code: "ENOENT" });
    },
);

test("headless invocation keeps the textual status and help", async (t) => {
    const h = await harness(t);
    for (const args of ["", "settings", "status"]) {
        await h.command(args);
        assert.match(h.messages.at(-1).content, /^Orchestration off/);
        assert.match(h.messages.at(-1).content, /\/subagents settings\|on\|off\|status/);
    }
    assert.equal(session(h), undefined);
});

test("cancelled settings publication leaves the old file and removes its staged replacement", async (t) => {
    const h = await harness(t);
    await cfg.saveSettings(h.agentDir, { maxTasks: 4 });
    await assert.rejects(
        cfg.saveSettings(h.agentDir, { maxTasks: 1 }, () => {
            throw new DOMException("Settings owner is stale", "AbortError");
        }),
        { name: "AbortError" },
    );
    assert.deepEqual(await readdir(h.agentDir), [cfg.CONFIG_FILE]);
    assert.deepEqual(JSON.parse(await readFile(savedPath(h), "utf8")), { maxTasks: 4 });
});
