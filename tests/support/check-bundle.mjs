import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

// Run against the installed host, not a second host installed into the plugin bundle.
const [host, agentDir, cwd, bundle] = process.argv.slice(2);
const { discoverAndLoadExtensions } = await import(new URL("core/extensions/loader.js", host));
const sdk = await import(host);
const manifest = JSON.parse(await readFile(join(bundle, "package.json"), "utf8"));
assert.equal(manifest.pi.extensions.length, 6);
const loaded = await discoverAndLoadExtensions([], cwd, agentDir);
assert.deepEqual(loaded.errors, []);
for (const entry of manifest.pi.extensions) {
    assert.equal(
        loaded.extensions.filter((e) => resolve(e.resolvedPath) === resolve(bundle, entry))
            .length,
        1,
        entry,
    );
}
const settings = sdk.SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false },
    cacheWarming: "off",
});
const loader = new sdk.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: settings,
    noSkills: true,
    noThemes: true,
    noPromptTemplates: true,
});
await loader.reload();
// Slash commands run locally. No model request or account is needed.
const runtime = await sdk.ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    modelsStorePath: join(agentDir, "models.json"),
    allowModelNetwork: false,
    refreshOnCreate: false,
});
const model = {
    id: "offline",
    name: "Offline smoke",
    provider: "smoke",
    api: "openai-responses",
    baseUrl: "https://never-called.invalid",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8192,
    maxTokens: 1024,
};
runtime.registerProvider("smoke", {
    baseUrl: model.baseUrl,
    api: model.api,
    apiKey: "offline",
    models: [model],
    streamSimple() {
        throw new Error("Smoke must not request a model");
    },
});
const { session, extensionsResult } = await sdk.createAgentSession({
    cwd,
    agentDir,
    modelRuntime: runtime,
    model: runtime.getModel("smoke", "offline"),
    settingsManager: settings,
    resourceLoader: loader,
    sessionManager: sdk.SessionManager.inMemory(cwd),
});
const errors = [];
try {
    assert.deepEqual(extensionsResult.errors, []);
    assert.deepEqual(
        extensionsResult.extensions.map((e) => e.resolvedPath).sort(),
        manifest.pi.extensions.map((entry) => resolve(bundle, entry)).sort(),
    );
    const notifications = [];
    await session.bindExtensions({
        mode: "print",
        uiContext: {
            notify: (message, kind) => notifications.push({ message, kind }),
            setStatus() {},
            setWidget() {},
        },
        onError: (error) => errors.push(error),
    });
    const commands = session.extensionRunner.getRegisteredCommands().map((c) => c.invocationName);
    for (
        const name of [
            "helix-editor",
            "subagents",
            "openai-accounts",
            "openai-web",
            "plan",
            "lang-serv",
        ]
    ) {
        assert.equal(commands.filter((n) => n === name).length, 1, name);
    }
    assert.ok(!commands.includes("hem"));
    assert.ok(!commands.includes("lsp"));

    await session.prompt("/helix-editor");
    assert.ok(
        notifications.some(({ message, kind }) =>
            kind === "info" && message.startsWith("Helix prompt editor:")
        ),
    );
    await session.prompt("/lang-serv status");
    const langServStatus = session.messages.at(-1);
    assert.equal(langServStatus?.customType, "pi-lang-serv-status");
    assert.match(langServStatus.content, /^pi-lang-serv: /u);
    const active = session.getActiveToolNames();
    for (
        const name of ["subagents_run", "openai_search", "web_action", "lsp_diagnostics", "lsp_fix"]
    ) {
        assert.equal(active.filter((n) => n === name).length, 1, name);
    }
    const registered = session.getAllTools().map((tool) => tool.name);
    for (const name of ["plan_mode_question", "plan_mode_complete"]) {
        assert.ok(registered.includes(name), name);
        assert.ok(!active.includes(name), name);
    }
    // Exercise Multi's registered catalog through Web's public command, without a model call.
    const managed = runtime.getModels("openai-multi").find((m) => m.api === "openai-responses");
    assert.ok(managed, "Multi should register a Responses model for Web");
    const selection = `openai-multi/${managed.id}`;
    await session.prompt(`/openai-web set model ${selection}`);
    const status = session.messages.at(-1);
    assert.equal(status?.customType, "pi-openai-web-status");
    assert.ok(status.content.split("\n").includes(`resolvedModel=${selection}`), status.content);

    const { emitSessionShutdownEvent } = await import(
        new URL("core/extensions/runner.js", host)
    );
    await emitSessionShutdownEvent(session.extensionRunner, {
        type: "session_shutdown",
        reason: "exit",
    });
    assert.deepEqual(errors, []);
} finally {
    session.dispose();
}
