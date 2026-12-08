import assert from "node:assert/strict";
import { createJiti } from "jiti";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { normalizeContext } from "@earendil-works/pi-ai";

const { agyModel, streamAgy } = await createJiti(import.meta.url, { fsCache: false }).import(
    "../src/agy.ts",
);
const model = agyModel("gemini-4-neon-high");
const supported = ["darwin", "linux"].includes(process.platform);

// Drive the real subprocess and NDJSON boundary without needing CLI sign-in in the regular gate.
async function executable(t, behavior) {
    const dir = await mkdtemp(join(tmpdir(), "agy-test-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, "agy");
    const observed = join(dir, "request.json");
    await writeFile(
        path,
        `#!${process.execPath}
const assert = require("node:assert/strict");
const fs = require("node:fs");
const arg = name => process.argv[process.argv.indexOf(name) + 1];
const agent = arg("--agent");
const model = arg("--model");
const cwd = process.cwd();
const emit = message => console.log(JSON.stringify(message));
const session = "fixture-agy-conversation";
const behavior = ${JSON.stringify(behavior)};
assert.equal(arg("--input-format"), "stream-json");
assert.equal(arg("--output-format"), "stream-json");
assert.ok(process.argv.includes("--disable-slash-commands"));
assert.ok(!process.argv.includes("--dangerously-skip-permissions"));
assert.match(fs.readFileSync(".agents/agents/" + agent + ".md", "utf8"), /^tools: \\[finish\\]$/m);
assert.ok(JSON.parse(arg("--settings")).permissions.deny.includes("write_file(*)"));
emit({ event: "init", conversation_id: session, init: {
    agent, model, cwd, permission_mode: behavior === "unsafe-init" ? "always-proceed" : "strict",
} });
let stdin = "";
process.stdin.setEncoding("utf8").on("data", chunk => { stdin += chunk; });
process.stdin.on("end", () => {
    fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({
        pid: process.pid, cwd, prompt: JSON.parse(JSON.parse(stdin).message.content),
    }));
    if (behavior === "hang") return setInterval(() => {}, 1000);
    if (behavior === "native-action") emit({ event: "step_update", step_update: {
        step_type: "tool", tool_name: "write_to_file", conversation_id: session,
    } });
    emit({ event: "result", result: {
        status: "SUCCESS", conversation_id: session, num_turns: 1,
        structured_output: {
            kind: "tool", name: behavior === "outside-loadout" ? "bash" : "read",
            payload: behavior === "malformed" ? "{\\\"path\\\":" : '{"path":"synthetic.txt"}',
        },
        usage: { input_tokens: 9, output_tokens: 4, cache_read_tokens: 2, total_tokens: 13 },
    } });
});
`,
        { mode: 0o700 },
    );
    return { path, observed };
}

const context = normalizeContext({
    systemPrompt: "Synthetic role instructions",
    tools: [{ name: "read", description: "Read content", parameters: { type: "object" } }],
    messages: [{ role: "user", timestamp: 0, content: "Read a synthetic file." }],
});

async function run(path, signal) {
    const stream = streamAgy(path, model, context, { signal });
    const events = [];
    for await (const event of stream) events.push(event.type);
    return { result: await stream.result(), events };
}

test("agy translates only a structured Pi tool request and reports CLI usage", {
    skip: !supported,
}, async (t) => {
    const { path, observed } = await executable(t, "success");
    const { result, events } = await run(path);
    assert.deepEqual(events, ["start", "toolcall_start", "toolcall_end", "done"]);
    assert.equal(result.stopReason, "toolUse");
    assert.deepEqual(result.content.map(({ name, arguments: args }) => ({ name, args })), [
        { name: "read", args: { path: "synthetic.txt" } },
    ]);
    assert.equal(result.usage.totalTokens, 13);
    assert.equal(result.usage.cacheRead, 2);
    const { cwd, prompt } = JSON.parse(await readFile(observed, "utf8"));
    assert.equal(prompt.instructions, "Synthetic role instructions");
    assert.deepEqual(prompt.tools.map(({ name }) => name), ["read"]);
    assert.deepEqual(prompt.transcript, [{ role: "user", content: "Read a synthetic file." }]);
    await assert.rejects(stat(cwd), { code: "ENOENT" });
});

for (
    const [behavior, why] of [
        ["unsafe-init", /did not confirm the requested isolated agent/],
        ["native-action", /unexpected native action/],
        ["outside-loadout", /outside Pi's allowed loadout/],
        ["malformed", /invalid Pi tool arguments/],
    ]
) {
    test(
        `agy rejects ${behavior} without emitting a Pi tool call`,
        { skip: !supported },
        async (t) => {
            const { path, observed } = await executable(t, behavior);
            const { result, events } = await run(path);
            assert.deepEqual(events, ["error"]);
            assert.equal(result.stopReason, "error");
            assert.match(result.errorMessage, why);
            assert.deepEqual(result.content, []);
            if (behavior === "unsafe-init") {
                await assert.rejects(stat(observed), { code: "ENOENT" });
            }
        },
    );
}

test("cancelling an active agy turn kills the process and cleans its workspace", {
    skip: !supported,
    timeout: 5000,
}, async (t) => {
    const { path, observed } = await executable(t, "hang");
    const ctrl = new AbortController();
    t.after(() => ctrl.abort());
    const running = run(path, ctrl.signal);
    let started;
    for (let i = 0; i < 80 && !started; i++) {
        try {
            started = JSON.parse(await readFile(observed, "utf8"));
        } catch (error) {
            if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
            await delay(25);
        }
    }
    assert.ok(started, "agy did not read its request");
    ctrl.abort();
    const { result } = await running;
    assert.equal(result.stopReason, "aborted");
    assert.throws(() => process.kill(started.pid, 0), { code: "ESRCH" });
    await assert.rejects(stat(started.cwd), { code: "ENOENT" });
});
