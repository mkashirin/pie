import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import {
    createAgentSession,
    DefaultResourceLoader,
    discoverAndLoadExtensions,
    ModelRuntime,
    SessionManager,
    SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createTuiHarness } from "../../tests/support/interaction-harness.mjs";

const packageDir = fileURLToPath(new URL("../", import.meta.url));
const sciEntry = join(packageDir, "index.ts");
const subagentsEntry = fileURLToPath(new URL("../../pi-subagents/index.ts", import.meta.url));
const study = "arithmetic";
const studyDir = `research-loop/${study}`;
const frozen = `${studyDir}/contracts/1/contract.json`;
const source = "proposal.json";
const receipt = "receipt.json";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value));
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const step = (text) => ({ text, uses: [] });
const contract = {
    schemaVersion: 1,
    studyId: study,
    revision: 1,
    parentDigest: null,
    mode: "confirmatory",
    approval: { by: "Paper owner", reason: "Review the original scenario" },
    structure: {
        symbols: [],
        generalProblem: step("Check a two-term sum"),
        formalStatement: step("Add two positive integers exactly"),
        mathematicalFramework: step("Use ordinary integer arithmetic"),
        workedExample: { ...step("2 + 3 = 5"), assumptionsCheck: "Both inputs are integers" },
        appliedScenario: step("Check the sum of two item counts"),
    },
    hypotheses: [{
        id: "addition",
        rationale: "Counts for disjoint groups add",
        expectedOutcome: "The total is 5",
        measureId: "total",
        comparator: "Manual arithmetic",
        assumptions: ["The groups are disjoint"],
        variantIds: ["baseline"],
        decisionRule: "Compare against 5 exactly",
        countsAgainst: "Any total other than 5",
    }],
    variants: [{ id: "baseline", scenario: "Add 2 and 3", measureIds: ["total"] }],
    measures: [{ id: "total", description: "Total item count", unit: "1" }],
    authorizedInputs: [],
    acceptanceCriteria: [{ id: "verify", requirement: "Check the sum", variantIds: ["baseline"] }],
    resourceLimits: { maxSeconds: 30, maxRuns: 1 },
    resultSchemaVersion: 1,
};

function projects(t) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-sci-extension-")));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const paper = join(dir, "paper project");
    const coding = join(dir, "coding project");
    mkdirSync(paper);
    mkdirSync(coding);
    writeJson(join(paper, source), contract);
    return { dir, paper, coding };
}

// Only the command context and run boundary are driven here. Pi loads and registers the package,
// SessionManager owns the session tree, and pi-kit handles the actual RPC/TUI interactions.
async function openSci(cwd, agentDir, { mode = "rpc", ui = {}, session } = {}) {
    const { extensions, errors, runtime } = await discoverAndLoadExtensions(
        [packageDir],
        cwd,
        agentDir,
    );
    assert.deepEqual(errors, []);
    assert.equal(extensions.length, 1);
    const [loaded] = extensions;
    assert.equal(loaded.path, join(packageDir, "index.ts"));
    assert.deepEqual([...loaded.commands.keys()], ["sci"]);
    assert.equal(loaded.tools.size, 0);
    const command = loaded.commands.get("sci");
    const sessionManager = session ?? SessionManager.inMemory(cwd);
    const root = sessionManager.getBranch()[0]?.id ?? sessionManager.appendCustomEntry("test-root");
    const notifications = [];
    const requests = [];
    const host = { idle: true, trusted: true, tools: ["read", "subagents_run"], aborts: 0 };
    const ctx = {
        cwd,
        mode,
        hasUI: mode === "rpc" || mode === "tui",
        ui: { ...ui, notify: (text, kind) => notifications.push({ text, kind }) },
        sessionManager,
        model: { id: "offline-harness" },
        isProjectTrusted: () => host.trusted,
        isIdle: () => host.idle,
        hasPendingMessages: () => false,
        abort: () => host.aborts++,
    };
    runtime.appendEntry = (type, data) => sessionManager.appendCustomEntry(type, data);
    runtime.getActiveTools = () => [...host.tools];
    runtime.sendMessage = (message, options) => {
        requests.push({ message, options });
        host.idle = false; // Pi marks a trigger busy before asynchronous preparation.
    };
    async function emit(type, payload = {}) {
        for (const handler of loaded.handlers.get(type) ?? []) {
            await handler({ type, ...payload }, ctx);
        }
    }
    await emit("session_start");
    return Object.assign(host, {
        root,
        ctx,
        requests,
        notifications,
        emit,
        run: (args = "") => command.handler(args, ctx),
        async expect(args, pattern, kind = "info") {
            const before = notifications.length;
            await command.handler(args, ctx);
            assert.equal(notifications.length, before + 1, `/sci ${args}`);
            const { text, kind: actual } = notifications.at(-1);
            assert.equal(actual, kind, text);
            assert.match(text, pattern);
            return text;
        },
        async tree(id) {
            await emit("session_before_tree");
            sessionManager.branch(id);
            await emit("session_tree");
        },
        beforeStart(message = requests.at(-1).message) {
            return emit("before_agent_start", { messageType: "custom", message });
        },
        async settle() {
            await emit("agent_settled");
            host.idle = true;
        },
    });
}

async function inspect(sci) {
    const text = await sci.expect(`inspect ${source}`, /Revision: 1/);
    const digest = text.match(/Canonical SHA-256: ([a-f0-9]{64})\b/)?.[1];
    assert.ok(digest, text);
    return digest;
}

async function register(sci) {
    const digest = await inspect(sci);
    const approval = `register ${source} --expected ${digest}`;
    await sci.expect(approval, new RegExp(`Registered revision 1 · ${digest}`));
    return digest;
}

function writeReviewedBundle(coding, digest) {
    const artifacts = join(coding, "packet", "artifacts");
    mkdirSync(artifacts, { recursive: true });
    const files = [
        ["code", "add.mjs", "console.log(JSON.stringify({total: 2 + 3}));\n"],
        ["data", "observed.json", "{\"total\":5}\n"],
    ];
    for (const [, path, bytes] of files) writeFileSync(join(artifacts, path), bytes);
    const evidence = { artifactId: "data", locator: "/total" };
    writeJson(join(coding, "packet", "result.json"), {
        schemaVersion: 1,
        studyId: study,
        revision: 1,
        contractDigest: digest,
        run: {
            status: "complete",
            executor: "coding-worker",
            codeArtifactId: "code",
            outputArtifactIds: ["data"],
            environment: { runtime: "Node.js", platform: "local", details: "Integer arithmetic" },
            invocation: ["node", "add.mjs"],
            inputs: [],
            seeds: [],
            deviations: [],
        },
        artifacts: files.map(([id, path, bytes]) => ({ id, path, sha256: sha256(bytes) })),
        variants: [{
            id: "baseline",
            status: "completed",
            measurements: [{ ...evidence, measureId: "total", value: 5, unit: "1" }],
            outcomes: [{ hypothesisId: "addition", status: "supported", reason: "2 + 3 is 5" }],
        }],
        review: {
            reviewer: "independent-reviewer",
            checks: [{
                criterionId: "verify",
                verdict: "pass",
                reason: "Counted 5",
                evidence: [evidence],
            }],
        },
    });
}

function expectTrigger(sci, count, stage) {
    assert.equal(sci.requests.length, count);
    const { message, options } = sci.requests.at(-1);
    assert.equal(options?.triggerTurn, true);
    assert.equal(message.customType, "pi-sci-stage");
    assert.equal(message.display, true);
    assert.match(message.details.requestId, /^[0-9a-f-]{36}$/u);
    assert.match(message.content, stage);
    return message;
}

test("text routes enforce trust and exact approval, and report real imported evidence", async (t) => {
    const { dir, paper, coding } = projects(t);
    const sci = await openSci(paper, dir);
    sci.trusted = false;
    await sci.expect(`init ${study}`, /not trusted/, "error");
    assert.ok(!existsSync(join(paper, "research-loop")));
    sci.trusted = true;
    await sci.expect("init ../escape", /study ID/, "error");
    await sci.expect(`init ${study}`, /No registered contract/);
    assert.deepEqual(readdirSync(join(paper, studyDir)).sort(), ["contracts", "results"]);
    writeJson(join(dir, source), contract);
    symlinkSync(join(dir, source), join(paper, "linked.json"));
    await sci.expect(`inspect ${join(dir, source)}`, /not a portable relative path/i, "error");
    await sci.expect("inspect ../proposal.json", /not a portable relative path/i, "error");
    await sci.expect("inspect linked.json", /not a regular file/i, "error");
    await sci.expect(`register ${source}`, /Invalid.*arguments/, "error");

    const old = await inspect(sci);
    const revised = { ...contract, approval: { by: "Paper owner", reason: "Reviewed the update" } };
    writeJson(join(paper, source), revised);
    await sci.expect(`register ${source} --expected ${old}`, /digest changed/i, "error");
    assert.deepEqual(readdirSync(join(paper, studyDir, "contracts")), []);
    const digest = await register(sci);
    assert.notEqual(digest, old);
    writeJson(join(paper, source), contract); // A later source edit must not change the frozen receipt.
    assert.deepEqual(readJson(join(paper, frozen)), { contract: revised, digest });
    const exported = await sci.expect(
        "export 1",
        /Frozen envelope: research-loop\/arithmetic\/contracts\/1\/contract\.json/,
    );
    assert.ok(exported.includes(digest));

    await sci.expect("draft", /requires an admitted result/, "error");
    assert.deepEqual(sci.requests, []);
    writeReviewedBundle(coding, digest);
    cpSync(join(coding, "packet"), join(paper, "packet"), { recursive: true });
    await sci.expect("import packet", /Result imported for revision 1/);
    const admitted = `${studyDir}/results/1`;
    assert.equal(
        readFileSync(join(paper, admitted, "artifacts/observed.json"), "utf8"),
        "{\"total\":5}\n",
    );
    await sci.expect("status", /Usable result: verified import/);
    assert.ok(
        sci.notifications.at(-1).text.includes(`Output: ${admitted}/artifacts/observed.json`),
    );
    writeFileSync(join(paper, studyDir, "draft.md"), "Results: The total was five.\n");
    await sci.expect("quality", /Quality: draft-available · revision 1/);
    writeJson(join(paper, studyDir, "quality.json"), {
        schemaVersion: 1,
        inventory: { requiredFigures: ["totals"], review: null },
        assertions: [],
        sources: [],
        structure: [],
        figures: [],
        referenceSet: null,
    });
    const report = await sci.expect("quality", /Quality: blocked\/partial · revision 1/);
    assert.match(report, /Variants: completed 1 · failed 0 · not-tested 0 · unrecorded 0/);
    assert.match(report, /- empty-assertion-inventory/);
    assert.match(report, /- figure:totals/);
    assert.ok(!existsSync(join(paper, "review.json")));
    await sci.expect("quality --report ../review.json", /not a portable relative path/i, "error");
    await sci.expect(`quality --report ${studyDir}/review.json`, /outside research-loop/, "error");
    assert.ok(!existsSync(join(paper, studyDir, "review.json")));
    symlinkSync(coding, join(paper, "outside"), "dir");
    await sci.expect("quality --report outside/review.json", /not a real directory/i, "error");
    assert.ok(!existsSync(join(coding, "review.json")));
    await sci.expect("quality --report linked.json", /EEXIST/, "error");
    await sci.expect("quality --report review.json", /full report: review\.json/);
    const reportPath = join(paper, "review.json");
    const saved = readJson(reportPath);
    assert.equal(saved.revision, 1);
    assert.equal(saved.status, "blocked/partial");
    assert.ok(saved.blockers.includes("figure:totals"));
    assert.deepEqual(saved.inventory.issues, ["missing-review"]);
    assert.match(saved.inventory.reviewDigest, /^[a-f0-9]{64}$/u);
    await sci.expect("quality --report review.json", /EEXIST/, "error");
    assert.deepEqual(readJson(reportPath), saved);
    await sci.expect(
        "draft",
        /no Subagents role-provider status.*v1-compatible.*\/reload/,
        "error",
    );
    assert.deepEqual(sci.requests, []);
});

test("headless commands expose text help and status but cannot commission a stage", async (t) => {
    const { dir, paper } = projects(t);
    const sci = await openSci(paper, dir, { mode: "print" });
    const output = t.mock.method(console, "log", () => {});
    const last = () => output.mock.calls.at(-1)?.arguments[0];
    await sci.run();
    assert.match(last(), /\/sci register <contract\.json> --expected <sha256>/);
    await sci.run(`init ${study}`);
    await sci.run("status");
    assert.match(last(), /Paper study: arithmetic.*\nNo registered contract/);
    await sci.run("research");
    assert.match(last(), /commission stages in a persistent TUI or RPC session/);
    assert.deepEqual(sci.requests, []);
});

test("selection restores from the branch but roles survive close and tree navigation", async (t) => {
    const { dir, paper, coding } = projects(t);
    const sci = await openSci(paper, dir);
    await sci.expect(`init ${study}`, /Paper study: arithmetic/);
    const paperLeaf = sci.ctx.sessionManager.getLeafId();
    const digest = await register(sci);
    cpSync(join(paper, frozen), join(coding, receipt));
    cpSync(join(paper, frozen), join(paper, receipt));
    await sci.expect("close", /paused/);
    const closedLeaf = sci.ctx.sessionManager.getLeafId();
    await sci.expect("status", /No Sci selection/);
    await sci.expect(`coding ${receipt}`, /has paper Sci history/, "error");
    await sci.tree(sci.root);
    await sci.expect("status", /No Sci selection/);
    await sci.expect(`coding ${receipt}`, /has paper Sci history/, "error");
    await sci.tree(paperLeaf);
    await sci.expect("status", /Registered revision 1/);
    const restored = await openSci(paper, dir, { session: sci.ctx.sessionManager });
    await restored.expect("status", /Registered revision 1/);
    await sci.tree(closedLeaf);
    await sci.expect("status", /No Sci selection/);

    const sameWorkspace = await openSci(paper, dir);
    await sameWorkspace.expect(`coding ${frozen}`, /outside paper study storage/, "error");
    await sameWorkspace.expect(`coding ${receipt}`, /without this local paper study/, "error");
    assert.equal(sameWorkspace.ctx.sessionManager.getLeafId(), sameWorkspace.root);
    assert.deepEqual(sameWorkspace.requests, []);

    const frozenSession = await openSci(join(paper, studyDir, "contracts", "1"), dir);
    await frozenSession.expect("coding contract.json", /separate coding workspace/, "error");
    await frozenSession.expect("execute", /Attach a coding receipt first/, "error");
    assert.deepEqual(frozenSession.requests, []);

    const adjacent = join(paper, "handoff");
    mkdirSync(adjacent);
    cpSync(join(paper, frozen), join(adjacent, receipt));
    const adjacentSession = await openSci(adjacent, dir);
    await adjacentSession.expect(`coding ${receipt}`, /separate coding workspace/, "error");
    await adjacentSession.expect("execute", /Attach a coding receipt first/, "error");
    assert.deepEqual(adjacentSession.requests, []);

    const separate = await openSci(coding, dir);
    separate.trusted = false;
    await separate.expect(`coding ${receipt}`, /not trusted/, "error");
    separate.trusted = true;
    await separate.expect(
        `coding ${receipt}`,
        new RegExp(`Coding handoff: arithmetic revision 1 · ${digest}`),
    );
    const codingLeaf = separate.ctx.sessionManager.getLeafId();
    await separate.run("execute");
    const request = expectTrigger(separate, 1, /separate coding master/);
    assert.match(request.content, /independent reviewer.*actual settled coding-branch worker ID/);
    await separate.beforeStart();
    await separate.emit("agent_start");
    assert.equal(separate.aborts, 0);
    await separate.settle();
    await separate.expect("close", /paused/);
    await separate.tree(separate.root);
    await separate.expect("status", /No Sci selection/);
    await separate.expect("init another", /has coding Sci history/, "error");
    assert.ok(!existsSync(join(coding, "research-loop")));
    await separate.tree(codingLeaf);
    await separate.expect("handoff", /Validated receipt: receipt\.json/);

    // Replace the selected receipt with a different, independently valid frozen revision.
    await sci.tree(paperLeaf);
    writeJson(join(paper, source), { ...contract, revision: 2, parentDigest: digest });
    const next = await sci.expect(`inspect ${source}`, /Revision: 2/);
    const nextDigest = next.match(/Canonical SHA-256: ([a-f0-9]{64})\b/)[1];
    await sci.expect(`register ${source} --expected ${nextDigest}`, /Registered revision 2/);
    cpSync(join(paper, studyDir, "contracts/2/contract.json"), join(coding, receipt));
    await separate.expect("handoff", /Selected receipt changed/, "error");
    await separate.expect("execute", /Selected receipt changed/, "error");
    assert.equal(separate.requests.length, 1);
    await separate.expect(`coding ${receipt}`, /Coding handoff: arithmetic revision 2/);

    const ancestorPaper = await openSci(dir, dir);
    await ancestorPaper.expect(`init ${study}`, /No registered contract/);
    await separate.expect("execute", /without this local paper study/, "error");
    assert.equal(separate.requests.length, 1);
});

async function openSdk(t, { dir, cwd, extensionPaths, respond }) {
    const agentDir = join(dir, "agent");
    mkdirSync(agentDir, { recursive: true });
    // Subagents resolves its configuration via Pi's getAgentDir(), not the SDK options.
    for (
        const [key, value] of Object.entries({
            PI_CODING_AGENT_DIR: agentDir,
            JITI_FS_CACHE: "false",
        })
    ) {
        const previous = process.env[key];
        t.after(() => {
            if (previous === undefined) delete process.env[key];
            else process.env[key] = previous;
        });
        process.env[key] = value;
    }
    const modelRuntime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: null,
        modelsStorePath: join(agentDir, "models-store.json"),
        allowModelNetwork: false,
        refreshOnCreate: false,
    });
    function configure(extensions) {
        writeJson(join(agentDir, "settings.json"), {
            extensions,
            compaction: { enabled: false },
            retry: { enabled: false },
            cacheWarming: "off",
        });
    }
    configure(extensionPaths);
    const settings = SettingsManager.create(cwd, agentDir);
    let nextCall = 0;
    const call = (name, args) => ({
        type: "toolCall",
        id: `sci-test-${++nextCall}`,
        name,
        arguments: args,
    });
    modelRuntime.registerProvider("sci-test", {
        baseUrl: "https://never-called.invalid",
        apiKey: "fake-science-test-key",
        api: "openai-responses",
        models: [{
            id: "offline",
            name: "Offline Sci fixture",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 100_000,
            maxTokens: 8192,
        }],
        streamSimple(model, context) {
            const response = respond(context, call);
            const output = createAssistantMessageEventStream();
            const message = {
                role: "assistant",
                content: [response],
                model: model.id,
                provider: model.provider,
                api: model.api,
                usage: {
                    input: 1,
                    output: 1,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 2,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: response.type === "toolCall" ? "toolUse" : "stop",
                timestamp: Date.now(),
            };
            queueMicrotask(() => {
                output.push({ type: "start", partial: message });
                output.push({ type: "done", reason: message.stopReason, message });
                output.end(message);
            });
            return output;
        },
    });
    const loader = new DefaultResourceLoader({
        cwd,
        agentDir,
        settingsManager: settings,
        noSkills: true,
        noThemes: true,
        noPromptTemplates: true,
    });
    await loader.reload();
    const sessionManager = SessionManager.inMemory(cwd);
    const { session } = await createAgentSession({
        cwd,
        agentDir,
        modelRuntime,
        model: modelRuntime.getModel("sci-test", "offline"),
        settingsManager: settings,
        resourceLoader: loader,
        sessionManager,
    });
    t.after(() => session.dispose());
    const errors = [];
    const notices = [];
    const paths = (expectedErrors = []) => {
        const { extensions, errors } = loader.getExtensions();
        assert.deepEqual(errors, expectedErrors);
        return extensions.map(({ resolvedPath }) => resolvedPath);
    };
    assert.deepEqual(paths(), extensionPaths);
    await session.bindExtensions({
        mode: "rpc",
        uiContext: { notify: (text, kind) => notices.push({ text, kind }) },
        onError: (error) => errors.push(error),
    });
    return {
        agentDir,
        session,
        sessionManager,
        settings,
        errors,
        notices,
        async expect(args, pattern, kind = "info") {
            const before = notices.length;
            await session.prompt(`/sci ${args}`);
            assert.equal(notices.length, before + 1, `/sci ${args}`);
            const notice = notices.at(-1);
            assert.equal(notice.kind, kind, notice.text);
            assert.match(notice.text, pattern);
            return notice.text;
        },
        async reload(extensions, expectedErrors) {
            configure(extensions);
            await session.reload(); // Pi's /reload and RPC reload entrypoint.
            assert.deepEqual(paths(expectedErrors), extensions);
        },
    };
}

const contentText = (content) => typeof content === "string" ? content : content[0]?.text;
const firstUser = ({ messages }) =>
    contentText(messages.find((m) => m.role === "user")?.content ?? []);
const toolResults = ({ messages }, name) =>
    messages.filter((m) => m.role === "toolResult" && (!name || m.toolName === name));

test("Pi SDK commissions one coding stage and dispatches a scoped worker and reviewer", {
    timeout: 10_000,
}, async (t) => {
    const { dir, paper, coding } = projects(t);
    const acceptance = [{ id: "verify", assertion: "The frozen worked example states 2 + 3 = 5." }];
    const workerTask = "Check the frozen worked example";
    const reviewTask = "Independently verify the frozen worked example";
    const foreground = [];
    const childTurns = [];
    const { agentDir, session, settings, errors, notices } = await openSdk(t, {
        dir,
        cwd: coding,
        extensionPaths: [sciEntry, subagentsEntry],
        respond(context, call) {
            const prompt = firstUser(context);
            const results = toolResults(context);
            let response;
            if (prompt?.startsWith("pi-sci stage: separate coding master")) {
                foreground.push(prompt);
                const run = results.at(-1)?.details?.results?.[0];
                if (!results.length) {
                    response = call("subagents_run", {
                        tasks: [{ agent: "worker", task: workerTask, acceptance, tools: ["read"] }],
                    });
                } else if (results.length === 1 && run?.status === "complete") {
                    response = call("subagents_run", {
                        tasks: [{
                            agent: "reviewer",
                            task: reviewTask,
                            inputs: [run.id],
                            tools: ["read"],
                        }],
                    });
                } else response = { type: "text", text: "Coding commission settled." };
            } else {
                const reviewing = prompt?.startsWith(`Task:\n${reviewTask}\n`);
                assert.ok(reviewing || prompt?.startsWith(`Task:\n${workerTask}\n`), prompt);
                childTurns.push(reviewing ? "reviewer" : "worker");
                if (!results.length) response = call("read", { path: receipt });
                else {
                    const [read] = results;
                    assert.equal(read.toolName, "read");
                    assert.equal(read.isError, false);
                    assert.match(read.content[0].text, /2 \+ 3 = 5/);
                    const target = reviewing && prompt.match(/\brun-[a-f0-9-]{36}\b/u)?.[0];
                    response = call("agent_report", {
                        summary: "Read the carried receipt: 2 + 3 = 5.",
                        changeStatus: "none",
                        changes: [],
                        verification: ["Read the frozen worked example in receipt.json"],
                        findings: [],
                        limitations: [],
                        claims: [],
                        checks: reviewing
                            ? [{
                                target,
                                criterion: "verify",
                                verdict: "pass",
                                reason: "The carried receipt states the expected sum.",
                                evidence: [],
                            }]
                            : [],
                    });
                }
            }
            return response;
        },
    });
    const origin = await openSci(paper, agentDir);
    await origin.expect(`init ${study}`, /Paper study: arithmetic/);
    const digest = await register(origin);
    cpSync(join(paper, frozen), join(coding, receipt));
    assert.ok(session.getActiveToolNames().includes("subagents_run"));
    const originalTools = session.getActiveToolNames();
    const originalSettings = structuredClone(settings.getSettings());
    let settled = 0;
    t.after(session.subscribe((event) => {
        if (event.type === "agent_settled") settled++;
    }));

    await session.prompt(`/sci coding ${receipt}`);
    assert.match(
        notices.at(-1)?.text,
        new RegExp(`Coding handoff: arithmetic revision 1 · ${digest}`),
    );
    assert.deepEqual(foreground, []);
    await session.prompt("/sci execute");
    await session.waitForIdle();
    assert.deepEqual(errors, []);
    const requests = session.messages.filter((message) =>
        message.role === "custom" && message.customType === "pi-sci-stage"
    );
    assert.equal(requests.length, 1);
    assert.equal(requests[0].display, true);
    assert.match(requests[0].details.requestId, /^[0-9a-f-]{36}$/u);
    assert.match(
        requests[0].content,
        new RegExp(`separate coding master · arithmetic revision 1 · ${digest}`),
    );
    // Worker dispatch, reviewer dispatch, and synthesis all belong to the same foreground run.
    assert.deepEqual(foreground, Array(3).fill(requests[0].content));
    assert.deepEqual(childTurns, ["worker", "worker", "reviewer", "reviewer"]);
    const results = session.messages.filter((message) =>
        message.role === "toolResult" && message.toolName === "subagents_run"
    );
    assert.equal(results.length, 2);
    assert.ok(results.every((result) => !result.isError && result.details.results.length === 1));
    const [worker, reviewer] = results.map((result) => result.details.results[0]);
    assert.deepEqual([worker.profile, reviewer.profile], ["worker", "validator"]);
    assert.deepEqual([worker.status, reviewer.status], ["complete", "complete"]);
    assert.deepEqual(worker.acceptance, acceptance);
    assert.deepEqual(worker.writePaths, []);
    assert.match(worker.id, /^run-/u);
    assert.deepEqual(reviewer.inputs, [worker.id]);
    assert.deepEqual(
        reviewer.report.checks.map((
            { target, criterion, verdict },
        ) => [target, criterion, verdict]),
        [[worker.id, "verify", "pass"]],
    );
    for (const run of [worker, reviewer]) {
        assert.ok(
            run.toolActivity.some((activity) => activity.tool === "read" && !activity.isError),
        );
    }

    const noticesBeforeStatus = notices.length;
    await session.prompt("/sci status");
    assert.equal(notices.length, noticesBeforeStatus + 1);
    assert.equal(notices.at(-1)?.kind, "info");
    assert.match(notices.at(-1)?.text, /Validated receipt: receipt\.json/);
    assert.equal(settled, 1);
    assert.equal(session.isIdle, true);
    assert.deepEqual(session.getActiveToolNames(), originalTools);
    assert.deepEqual(settings.getSettings(), originalSettings);
});

async function admitResult(sci, paper, coding) {
    await sci.expect(`init ${study}`, /Paper study: arithmetic/);
    const digest = await register(sci);
    writeReviewedBundle(coding, digest);
    cpSync(join(coding, "packet"), join(paper, "packet"), { recursive: true });
    await sci.expect("import packet", /Result imported for revision 1/);
}

const runLedger = (sessionManager) =>
    sessionManager.getBranch().flatMap((entry) =>
        entry.type === "message" && entry.message.role === "toolResult"
            && entry.message.toolName === "subagents_run"
            ? entry.message.details?.results ?? []
            : []
    );

async function listSpecialists(session) {
    await session.prompt("/subagents list");
    return session.messages.at(-1)?.content;
}

const draftRoles = ["pi-sci:writer", "pi-sci:visualizer", "pi-sci:editor"];

const liveAgyModel = process.env.PI_SCI_TEST_AGY_MODEL;
test("live agy model runs Sci's writer with Pi-owned reads, writes and reporting", {
    skip: !liveAgyModel,
    timeout: 180_000,
}, async (t) => {
    const { dir, paper, coding } = projects(t);
    const input = "synthetic-input.txt";
    const output = `${studyDir}/draft.md`;
    const marker = "The violet samples total 17.";
    const acceptance = [{ id: "exact", assertion: "The draft matches the input file verbatim." }];
    const sci = await openSdk(t, {
        dir,
        cwd: paper,
        extensionPaths: [sciEntry, subagentsEntry],
        respond(context, call) {
            assert.ok(context.messages.some((message) =>
                message.role === "user"
                && contentText(message.content)?.startsWith("pi-sci stage: paper draft")
            ));
            if (toolResults(context, "subagents_run").length) {
                return { type: "text", text: "Synthetic writer run settled." };
            }
            return call("subagents_run", {
                tasks: [{
                    agent: draftRoles[0],
                    task:
                        `This is a synthetic transport smoke test. Use Pi read on ${input}, then Pi write to copy its exact text to ${output}. Do not edit any other files. Read back the draft to verify the copy. Submit agent_report with changeStatus changed and the actual write and verification. Do not review the broader study.`,
                    tools: ["read", "write"],
                    writePaths: [output],
                    acceptance,
                }],
            });
        },
    });
    const { session, sessionManager } = sci;
    await admitResult(sci, paper, coding);
    writeFileSync(join(paper, input), marker);
    await session.prompt(`/subagents model ${draftRoles[0]} agy/${liveAgyModel}`);
    await session.prompt("/sci draft");
    await session.waitForIdle();
    const [run] = runLedger(sessionManager);
    assert.equal(
        run?.status,
        "complete",
        JSON.stringify({
            results: toolResults(session, "subagents_run"),
            notices: sci.notices,
            errors: sci.errors,
            last: session.messages.at(-1),
        }),
    );
    assert.equal(run.model, `agy/${liveAgyModel}`);
    assert.deepEqual(run.acceptance, acceptance);
    assert.equal(run.report.changeStatus, "changed");
    assert.deepEqual(run.toolActivity.map(({ tool, isError }) => [tool, isError]), [
        ["read", false],
        ["write", false],
        ["read", false],
    ]);
    assert.equal(readFileSync(join(paper, output), "utf8"), marker);
    assert.ok(run.usage.totalTokens > 0);
    assert.deepEqual(sci.errors, []);
});

test("Pi SDK dispatches Sci's three qualified draft roles and rebuilds discovery on host reload", {
    timeout: 10_000,
}, async (t) => {
    const { dir, paper, coding } = projects(t);
    const observation = `${studyDir}/results/1/artifacts/observed.json`;
    const outputs = [`${studyDir}/draft.md`, `${studyDir}/figures/total.svg`];
    const alternateTarget = join(paper, "draft-note.md");
    const alternateContents = "Keep this local note.\n";
    const ambiguousPath = "@draft-note.md";
    const writerPaths = [outputs[0], ambiguousPath];
    writeFileSync(alternateTarget, alternateContents);
    const contents = [
        "Results: The observed total was 5.\n",
        "<svg xmlns=\"http://www.w3.org/2000/svg\"><text y=\"20\">Total: 5</text></svg>\n",
    ];
    const tasks = ["Draft the Results", "Draw the observed total", "Review the draft and figure"];
    const acceptance = [
        [{ id: "result", assertion: "Results state the admitted total of 5." }],
        [{ id: "label", assertion: "The figure labels the admitted total as 5." }],
    ];
    const foreground = [];
    const childStarts = [];
    const sci = await openSdk(t, {
        dir,
        cwd: paper,
        extensionPaths: [sciEntry, subagentsEntry],
        respond(context, call) {
            const prompt = firstUser(context);
            const results = toolResults(context);
            if (prompt?.startsWith("Task:\n")) {
                const role = tasks.indexOf(prompt.split("\n")[1]);
                assert.notEqual(role, -1, prompt);
                const paths = role === 2 ? [observation, ...outputs] : [observation];
                if (!results.length) {
                    childStarts.push(role);
                    const tools = getCurrentTools(context.messages).map(({ name }) => name).sort();
                    assert.deepEqual(
                        tools,
                        role === 2
                            ? ["agent_report", "read"]
                            : ["agent_report", "edit", "read", "write"],
                    );
                    assert.ok(
                        getCurrentSystemPrompt(context.messages).includes(
                            [
                                "Verify each material assertion",
                                "Use the writer's figure question",
                                "Check scientific meaning",
                            ][role],
                        ),
                    );
                }
                const triedAmbiguousPath = role === 0 && results.length > paths.length;
                if (triedAmbiguousPath) {
                    const [denied] = results.splice(paths.length, 1);
                    assert.equal(readFileSync(alternateTarget, "utf8"), alternateContents);
                    assert.equal(denied.isError, true, contentText(denied.content));
                    assert.match(
                        contentText(denied.content),
                        /use a literal relative or absolute path/i,
                    );
                }
                assert.ok(results.every((result) => !result.isError), JSON.stringify(results));
                if (results.length) assert.match(contentText(results[0].content), /"total":5/);
                if (results.length < paths.length) {
                    return call("read", { path: paths[results.length] });
                }
                if (role < 2 && results.length === paths.length) {
                    if (role === 0 && !triedAmbiguousPath) {
                        return call("write", {
                            path: ambiguousPath,
                            content: "Replacement note.\n",
                        });
                    }
                    return call("write", { path: outputs[role], content: contents[role] });
                }
                if (role === 2) {
                    for (const [index, result] of results.slice(1).entries()) {
                        assert.ok(contentText(result.content).includes(contents[index].trim()));
                    }
                }
                const checks = role < 2 ? [] : acceptance.map(([criterion], index) => {
                    const id = runLedger(sci.sessionManager)[index].id;
                    assert.ok(prompt.includes(id), prompt);
                    return {
                        target: id,
                        criterion: criterion.id,
                        verdict: "pass",
                        reason: `Read ${outputs[index]} against the admitted total.`,
                        evidence: [],
                    };
                });
                return call("agent_report", {
                    summary: [
                        "Drafted Results from the admitted result.",
                        "Labeled the admitted total in a static SVG.",
                        "Both outputs agree with the admitted total.",
                    ][role],
                    changeStatus: role === 2 ? "none" : "changed",
                    changes: role === 2 ? [] : [outputs[role]],
                    verification: paths.map((path) => `Read ${path}`),
                    findings: [],
                    limitations: role === 2 ? ["Inspected SVG source, not a rendering."] : [],
                    claims: [],
                    checks,
                });
            }
            const lastUser = context.messages.findLast((message) => message.role === "user");
            if (contentText(lastUser?.content ?? []) === "Request a forbidden editor tool") {
                if (context.messages.at(-1)?.role !== "toolResult") {
                    // Code review permits explicit execution, but this role allows only read.
                    return call("subagents_run", {
                        tasks: [{
                            agent: draftRoles[2],
                            task: "Try to run a shell command",
                            tools: ["bash"],
                        }],
                    });
                }
                return { type: "text", text: "Editor shell access was refused." };
            }
            assert.match(
                prompt,
                /pi-sci stage: paper draft, figures and independent editorial review/,
            );
            foreground.push(prompt);
            const runs = results.map((result) => {
                assert.equal(result.isError, false, contentText(result.content));
                assert.equal(result.details.results.length, 1);
                assert.equal(result.details.results[0].status, "complete");
                return result.details.results[0];
            });
            const next = runs.length;
            if (next === 3) {
                return {
                    type: "text",
                    text: "Draft and figure checked; rendering remains unverified.",
                };
            }
            return call("subagents_run", {
                tasks: [{
                    agent: draftRoles[next],
                    task: tasks[next],
                    // Omit tools so the observed declarations depend on policy, not a test-supplied filter.
                    inputs: runs.map(({ id }) => id),
                    ...(next < 2
                        ? {
                            acceptance: acceptance[next],
                            writePaths: next === 0 ? writerPaths : [outputs[next]],
                        }
                        : {}),
                }],
            });
        },
    });
    const { session, sessionManager } = sci;
    await admitResult(sci, paper, coding);
    await session.prompt("/sci draft");
    await session.waitForIdle();
    const stages = session.messages.filter((m) =>
        m.role === "custom" && m.customType === "pi-sci-stage"
    );
    assert.equal(stages.length, 1);
    for (const role of draftRoles) assert.ok(stages[0].content.includes(role));
    assert.ok(stages[0].content.includes(`${studyDir}/results/1/result.json`));
    const results = toolResults(session, "subagents_run");
    const assistantErrors = session.messages.filter((message) =>
        message.role === "assistant" && message.stopReason === "error"
    ).map(({ errorMessage }) => errorMessage);
    assert.deepEqual(assistantErrors, [], JSON.stringify(results[0]));
    assert.deepEqual(foreground, Array(4).fill(stages[0].content));
    assert.deepEqual(childStarts, [0, 1, 2]);
    const ledger = runLedger(sessionManager);
    assert.equal(results.length, 3);
    assert.deepEqual(
        results.map((result) => result.details.results[0].id),
        ledger.map(({ id }) => id),
    );
    assert.deepEqual(ledger.map(({ agent, profile, status }) => [agent, profile, status]), [
        [draftRoles[0], "worker", "complete"],
        [draftRoles[1], "worker", "complete"],
        [draftRoles[2], "validator", "complete"],
    ]);
    const [writer, visualizer, editor] = ledger;
    assert.equal(editor.reportKind, "review");
    assert.deepEqual([writer.acceptance, visualizer.acceptance], acceptance);
    assert.deepEqual(ledger.map(({ writePaths }) => writePaths), [writerPaths, [outputs[1]], []]);
    assert.deepEqual(visualizer.inputs, [writer.id]);
    assert.deepEqual(editor.inputs, [writer.id, visualizer.id]);
    assert.deepEqual(
        editor.report.checks.map(({ target, criterion, verdict }) => [target, criterion, verdict]),
        [
            [writer.id, "result", "pass"],
            [visualizer.id, "label", "pass"],
        ],
    );
    assert.deepEqual(editor.report.limitations, ["Inspected SVG source, not a rendering."]);
    for (const [index, run] of ledger.entries()) {
        const tools = index === 2 ? ["read", "read", "read"] : ["read", "write"];
        assert.deepEqual(
            run.toolActivity.map(({ tool, isError }) => [tool, isError]),
            tools.map((tool) => [tool, false]),
        );
    }
    assert.deepEqual(outputs.map((path) => readFileSync(join(paper, path), "utf8")), contents);

    await session.prompt("/sci quality --report draft-review.json");
    const quality = readJson(join(paper, "draft-review.json"));
    assert.equal(quality.status, "draft-available");
    assert.equal(quality.variantCounts.completed, 1);
    assert.deepEqual(runLedger(sessionManager).map(({ id }) => id), ledger.map(({ id }) => id));

    await sci.reload([subagentsEntry, sciEntry]);
    const listed = await listSpecialists(session);
    for (const role of draftRoles) assert.ok(listed.includes(role), listed);
    await session.prompt("Request a forbidden editor tool");
    const denied = toolResults(session, "subagents_run").at(-1);
    assert.equal(denied.isError, true);
    assert.match(
        contentText(denied.content),
        /requested bash.*outside pi-sci:editor's provider tool maximum/,
    );
    assert.deepEqual(childStarts, [0, 1, 2]);
    assert.deepEqual(runLedger(sessionManager), ledger);

    await sci.reload([subagentsEntry]);
    const withoutSci = await listSpecialists(session);
    assert.match(withoutSci, /reviewer \[validator\]/);
    assert.doesNotMatch(withoutSci, /pi-sci:/);
    assert.deepEqual(runLedger(sessionManager), ledger);
    assert.deepEqual(sci.errors, []);
});

test("Pi SDK loads Sci role metadata and tool limits from packaged Markdown", async (t) => {
    const { dir, paper } = projects(t);
    const copy = join(dir, "sci-copy");
    mkdirSync(copy);
    for (const path of ["index.ts", "package.json", "src", "agents"]) {
        cpSync(join(packageDir, path), join(copy, path), { recursive: true });
    }
    symlinkSync(join(packageDir, "..", "node_modules"), join(copy, "node_modules"), "dir");
    const editor = join(copy, "agents", "editor.md");
    const definition = `---
name: editor
description: Inspect only through the internal report tool
profile: validator
reportKind: review
maxTools: []
---

Report only what the task supplies.
`;
    writeFileSync(editor, definition);
    const entry = join(copy, "index.ts");
    const { session, reload } = await openSdk(t, {
        dir,
        cwd: paper,
        extensionPaths: [entry, subagentsEntry],
        respond() {
            throw new Error("Role inspection must not request a model");
        },
    });
    assert.match(
        await listSpecialists(session),
        /pi-sci:editor \[validator\] - Inspect only through the internal report tool/,
    );
    await session.prompt("/subagents tools pi-sci:editor");
    assert.match(
        session.messages.at(-1).content,
        /read: read - read is outside pi-sci:editor's provider tool maximum/,
    );

    writeFileSync(editor, definition.replace("maxTools: []", "allowTools: [read]"));
    await reload([entry, subagentsEntry]);
    const rejected = await listSpecialists(session);
    assert.match(rejected, /Role provider pi-sci rejected:.*maxTools/);
    assert.doesNotMatch(rejected, /pi-sci:editor/);
});

test(
    "Pi SDK blocks draft without starting a turn when role status is missing, incompatible, unavailable or rejected",
    {
        timeout: 10_000,
    },
    async (t) => {
        const { dir, paper, coding } = projects(t);
        const incompatible = join(dir, "incompatible.ts");
        writeFileSync(
            incompatible,
            `export default (pi) => {
        pi.events.on("pi-subagents:role-providers:status", ({ respond }) => respond({ version: 2, runtime: "ready" }));
    };`,
        );
        const collision = join(dir, "collision.ts");
        writeFileSync(
            collision,
            `export default (pi) => {
        pi.events.on("pi-subagents:role-providers:discover", ({ respond }) => respond({
            version: 1, namespace: "pi-sci", roles: [{
                name: "other", description: "Duplicate namespace fixture", profile: "reviewer",
                prompt: "Read the supplied record", maxTools: ["read"],
            }],
        }));
    };`,
        );
        let turns = 0;
        const sci = await openSdk(t, {
            dir,
            cwd: paper,
            extensionPaths: [sciEntry],
            respond() {
                turns++;
                return { type: "text", text: "Unexpected foreground turn" };
            },
        });
        await admitResult(sci, paper, coding);
        const { session, sessionManager } = sci;
        async function blocked(pattern) {
            const branch = sessionManager.getBranch();
            const messages = [...session.messages];
            await sci.expect("draft", pattern, "error");
            await session.waitForIdle();
            assert.equal(turns, 0);
            assert.deepEqual(session.messages, messages);
            assert.deepEqual(sessionManager.getBranch(), branch);
        }
        await blocked(/no Subagents role-provider status.*v1-compatible.*\/reload/);
        await sci.reload([sciEntry, incompatible]);
        await blocked(/incompatible Subagents role-provider status.*v1-compatible.*\/reload/);

        const config = join(sci.agentDir, "pi-subagents.json");
        writeJson(config, { default: { model: 42 } });
        await sci.reload([sciEntry, subagentsEntry]);
        assert.match(sci.notices.at(-1)?.text, /pi-subagents: .*model: expected string/);
        await blocked(/Subagents runtime unavailable.*correct diagnostics.*\/subagents reload/);
        rmSync(config);

        await sci.reload([subagentsEntry, sciEntry, collision]);
        await blocked(/Role provider pi-sci rejected:.*duplicate namespace.*\/reload/);
        const listed = await listSpecialists(session);
        assert.match(listed, /Role provider pi-sci rejected:.*duplicate namespace/);
        assert.match(listed, /reviewer \[validator\]/);
        assert.doesNotMatch(listed, /pi-sci:(writer|visualizer|editor|other)/);
        assert.deepEqual(runLedger(sessionManager), []);
        assert.deepEqual(sci.errors, []);
    },
);

test(
    "Pi SDK fails closed on invalid Subagents configuration but leaves ordinary tools usable with duplicates",
    {
        timeout: 10_000,
    },
    async (t) => {
        const { dir, paper } = projects(t);
        const second = join(dir, "second-subagents.ts");
        writeFileSync(second, `export { default } from ${JSON.stringify(subagentsEntry)};\n`);
        const conflict =
            /Subagents runtime conflict \(2 status responders\).*exactly one.*\/reload/;
        const sci = await openSdk(t, {
            dir,
            cwd: paper,
            extensionPaths: [subagentsEntry],
            respond(context, call) {
                const user = context.messages.findLastIndex((message) => message.role === "user");
                const prompt = contentText(context.messages[user].content);
                const tools = getCurrentTools(context.messages).map(({ name }) => name);
                const systemPrompt = getCurrentSystemPrompt(context.messages);
                if (prompt === "Check enabled foreground policy") {
                    assert.match(systemPrompt, /Available specialist definitions:/);
                    assert.ok(!tools.includes("read"));
                    return { type: "text", text: "Foreground policy enabled." };
                }
                const results = toolResults({ messages: context.messages.slice(user + 1) });
                if (prompt === "Try read with invalid Subagents configuration") {
                    return results.length
                        ? { type: "text", text: "Read attempt settled." }
                        : call("read", { path: source });
                }
                assert.equal(prompt, "Check dispatch and ordinary tools under conflict");
                assert.doesNotMatch(systemPrompt, /Available specialist definitions:/);
                assert.ok(tools.includes("read"));
                assert.ok(tools.includes("subagents_run"));
                if (!results.length) {
                    return call("subagents_run", {
                        tasks: [{ agent: "scout", task: "Must not start" }],
                    });
                }
                if (results.length === 1) return call("read", { path: source });
                return { type: "text", text: "Ordinary turn settled." };
            },
        });
        const { session, sessionManager, notices } = sci;
        await session.prompt("/subagents tools master deny read");
        await session.prompt("/subagents on");
        assert.match(session.messages.at(-1)?.content, /Orchestration on/);
        const modeEntries = () =>
            sessionManager.getBranch().filter((entry) =>
                entry.type === "custom" && entry.customType === "pi-openai-subagents-state-v1"
            );
        const restored = modeEntries();
        assert.equal(restored.at(-1).data.enabled, true);
        await session.prompt("Check enabled foreground policy");
        assert.equal(
            contentText(session.messages.at(-1).content),
            "Foreground policy enabled.",
            JSON.stringify(session.messages.at(-1)),
        );

        const config = join(sci.agentDir, "pi-subagents.json");
        writeJson(config, { default: { model: 42 } });
        await sci.reload([subagentsEntry]);
        assert.match(notices.at(-1)?.text, /pi-subagents: .*model: expected string/);
        const beforeRead = session.messages.length;
        await session.prompt("Try read with invalid Subagents configuration");
        const reads = toolResults({ messages: session.messages.slice(beforeRead) });
        assert.equal(reads.length, 1);
        const [blockedRead] = reads;
        assert.equal(blockedRead.toolName, "read");
        const denial = contentText(blockedRead.content);
        assert.equal(blockedRead.isError, true, denial);
        assert.match(
            denial,
            /Agent configuration is unavailable.*correct diagnostics.*\/subagents reload/,
        );
        assert.deepEqual(modeEntries(), restored);
        rmSync(config);

        for (const entries of [[subagentsEntry, second], [second, subagentsEntry]]) {
            const beforeReload = notices.length;
            await sci.reload(entries, [{
                path: entries[1],
                error: `Tool "subagents_run" conflicts with ${entries[0]}`,
            }]);
            assert.equal(
                notices.slice(beforeReload).filter(({ kind, text }) =>
                    kind === "error" && conflict.test(text)
                ).length,
                2,
            );
            for (const command of ["/subagents:1 on", "/subagents:2 on"]) {
                const beforeCommand = session.messages.length;
                await session.prompt(command);
                assert.equal(session.messages.length, beforeCommand + 1, command);
                assert.match(session.messages.at(-1)?.content, conflict, command);
            }
            const beforeTurn = session.messages.length;
            await session.prompt("Check dispatch and ordinary tools under conflict");
            const message = session.messages.at(-1);
            assert.equal(
                contentText(message.content),
                "Ordinary turn settled.",
                JSON.stringify(message),
            );
            const results = toolResults({ messages: session.messages.slice(beforeTurn) });
            assert.equal(results.length, 2);
            const [refused, read] = results;
            assert.equal(refused?.toolName, "subagents_run");
            assert.equal(refused.isError, true);
            assert.match(contentText(refused.content), conflict);
            assert.equal(read?.toolName, "read");
            assert.equal(read.isError, false);
            assert.match(contentText(read.content), /"studyId":"arithmetic"/);
            assert.deepEqual(modeEntries(), restored);
            assert.deepEqual(runLedger(sessionManager), []);
        }
        assert.deepEqual(sci.errors, []);
    },
);

test("tagged stages gate permissions, reject duplicate starts, abort stale turns and recover at idle", async (t) => {
    const { dir, paper } = projects(t);
    const commission = "Commission research and validation (model)";
    const sci = await openSci(paper, dir, {
        ui: {
            select(_title, options) {
                assert.ok(options.includes(commission));
                return Promise.resolve(commission);
            },
        },
    });
    await sci.expect("research", /Attach a paper study first/, "error");
    await sci.expect(`init ${study}`, /Paper study: arithmetic/);
    const paperLeaf = sci.ctx.sessionManager.getLeafId();
    sci.tools = ["read"];
    await sci.expect("research", /subagents_run is not active/, "error");
    assert.deepEqual(sci.requests, []);
    assert.deepEqual(sci.tools, ["read"]);
    sci.tools.push("subagents_run");
    sci.trusted = false;
    await sci.expect("research", /not trusted/, "error");
    assert.deepEqual(sci.requests, []);
    sci.trusted = true;

    await sci.run(); // Explicit RPC menu selection commissions the same stage as the text route.
    const first = expectTrigger(sci, 1, /paper research and validation/);
    assert.match(first.content, /research-validator.*actual research run\/evidence IDs/);
    await sci.expect("research", /wait for the foreground request to settle/, "error");
    assert.equal(sci.requests.length, 1);
    await sci.tree(sci.root);
    await sci.beforeStart({ ...first, content: "Different text, same host request tag" });
    assert.equal(sci.aborts, 1);
    await sci.settle();
    await sci.tree(paperLeaf);
    await sci.expect("status", /Paper study: arithmetic/);

    await sci.run("research");
    const failed = expectTrigger(sci, 2, /paper research and validation/);
    sci.idle = true; // Preflight failed; Pi never emitted before_agent_start or agent_settled.
    await sci.expect("status", /Paper study: arithmetic/);
    sci.idle = false; // Model a host attempt to start the now-unowned tag.
    await sci.beforeStart(failed);
    assert.equal(sci.aborts, 2, "an old tag is no longer authorized");
    await sci.settle();

    await sci.run("research");
    const retry = expectTrigger(sci, 3, /paper research and validation/);
    assert.equal(new Set([first, failed, retry].map(({ details }) => details.requestId)).size, 3);
    await sci.beforeStart({ ...retry, content: "Different text, still the current request" });
    assert.equal(sci.aborts, 2, "the current tag is authorized regardless of text");
    sci.tools = ["read"];
    await sci.emit("agent_start");
    assert.equal(sci.aborts, 3, "missing delegation tool at start must abort");
    await sci.settle();
    assert.deepEqual(sci.tools, ["read"]);
    assert.equal(sci.requests.length, 3, "lifecycle hooks do not send extra turns");
});

test("RPC cancellation discards file and approval replies arriving after tree or shutdown", {
    timeout: 5000,
}, async (t) => {
    const { dir, paper } = projects(t);
    let delay;
    const inputs = [];
    const sci = await openSci(paper, dir, {
        ui: {
            select(title, options) {
                assert.match(title, /Sci · paper and coding handoff/);
                assert.ok(options.includes("Inspect contract for approval"));
                return Promise.resolve("Inspect contract for approval");
            },
            input(title, placeholder, { signal }) {
                inputs.push({ title, placeholder, signal });
                return placeholder === delay.placeholder ? delay.promise : Promise.resolve(source);
            },
        },
    });
    await sci.expect(`init ${study}`, /Paper study: arithmetic/);
    const paperLeaf = sci.ctx.sessionManager.getLeafId();
    const digest = await inspect(sci);

    for (
        const [placeholder, value, cancel] of [
            ["project-relative path", source, () => sci.tree(sci.root)],
            ["Full reviewed SHA-256", digest, () => sci.emit("session_shutdown")],
        ]
    ) {
        delay = { placeholder, ...Promise.withResolvers() };
        const menu = sci.run();
        await setImmediate();
        const waiting = inputs.at(-1);
        assert.equal(waiting?.placeholder, placeholder);
        assert.equal(waiting.signal.aborted, false);
        if (placeholder === "Full reviewed SHA-256") {
            assert.match(waiting.title, /Register human-reviewed contract/);
            assert.ok(waiting.title.includes(digest.match(/.{8}/gu).join(" ")));
        }
        const count = inputs.length;
        const notices = sci.notifications.length;
        await cancel();
        assert.ok(waiting.signal.aborted);
        await menu; // Cancellation must not depend on the client replying.
        delay.resolve(value);
        await setImmediate();
        assert.equal(inputs.length, count);
        assert.equal(sci.notifications.length, notices);
        assert.deepEqual(readdirSync(join(paper, studyDir, "contracts")), []);
        if (placeholder === "project-relative path") await sci.tree(paperLeaf);
    }
});

test("narrow TUI shows the complete reviewed digest in groups and requires it verbatim", {
    timeout: 5000,
}, async (t) => {
    const { dir, paper } = projects(t);
    const tui = createTuiHarness({ width: 36, rows: 24 });
    const sci = await openSci(paper, dir, { mode: "tui", ui: { custom: tui.custom } });
    await sci.expect(`init ${study}`, /Paper study: arithmetic/);
    const digest = await inspect(sci);
    const menu = sci.run();
    await tui.waitForOpen();
    tui.press("down");
    tui.press("down");
    assert.match(tui.render().join("\n"), /→ Inspect contract for approval/);
    tui.press("enter");
    tui.type(source);
    tui.press("enter");
    await tui.waitForPending();
    const screen = tui.render().join("\n");
    assert.match(screen, /Register human-reviewed contract/);
    assert.equal(screen.match(/\b[a-f0-9]{8}\b/gu)?.join(""), digest);
    tui.type(digest.slice(0, 8));
    tui.press("enter");
    await tui.waitForPending();
    assert.match(sci.notifications.at(-1).text, /Enter the full reviewed SHA-256/);
    assert.equal(tui.settled, false);
    assert.deepEqual(readdirSync(join(paper, studyDir, "contracts")), []);
    tui.press("ctrl+u");
    tui.type(digest);
    tui.press("enter");
    await menu;
    assert.equal(tui.settled, true);
    assert.deepEqual(readJson(join(paper, frozen)), { contract, digest });
});
