import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createEvidenceProjector } from "../src/bundle.ts";
import { quality } from "../src/quality.ts";
import {
    exportContract,
    importBundle,
    initStudy,
    inspectContractSource,
    loadStudy,
    registerContract,
} from "../src/study.ts";

const sourceName = "approved-draft.json";
const study = "trapezoid";
const inputBytes = "{\"quadratic\":[2,4],\"constant\":[2,4],\"predictedQuadratic\":0.4}\n";
const measureIds = ["two", "four", "exact", "error-two", "error-four"];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

function approvedContract(extraVariants = [], includeNumerical = true) {
    const step = (text, uses = []) => ({ text, uses });
    const numerical = [
        { id: "quadratic", scenario: "Integrate x² on [0,1] with 2 and 4 panels", measureIds },
        { id: "constant", scenario: "Integrate 1 under the same conditions", measureIds },
    ];
    const variants = [
        ...(includeNumerical ? numerical : []),
        ...extraVariants.map((id) => ({ id, scenario: `Optional ${id} calculation`, measureIds })),
    ];
    return {
        schemaVersion: 1,
        studyId: study,
        revision: 1,
        parentDigest: null,
        mode: "confirmatory",
        approval: { by: "Paper owner", reason: "Approved before execution" },
        structure: {
            symbols: [{ symbol: "n", definition: "number of equal panels" }],
            generalProblem: step("Estimate a definite integral from samples"),
            formalStatement: step("Integrate continuously differentiable functions on [0,1]"),
            mathematicalFramework: step("Use the composite trapezoid rule with n panels", ["n"]),
            workedExample: {
                ...step("Two panels for x² give 3/8, versus the exact 1/3"),
                assumptionsCheck: "x² is smooth on [0,1] and both panels have width 1/2",
            },
            appliedScenario: step("Compare a quadratic to a constant at two resolutions"),
        },
        hypotheses: [{
            id: "refinement",
            rationale: "Trapezoid error scales quadratically in the panel width when nonzero",
            expectedOutcome: "Fourfold reduction for the quadratic; ratio undefined for a constant",
            measureId: "error-four",
            comparator: "Absolute error at two panels, using the exact integral in each variant",
            assumptions: ["Equal-width panels", "Smooth integrand on the interval"],
            variantIds: variants.map(({ id }) => id),
            decisionRule: "For nonzero error, check error-two/error-four equals 4 within 1e-12",
            countsAgainst: "A nonzero-error ratio differs from 4 by more than 1e-12",
        }],
        measures: measureIds.map((id) => ({
            id,
            description: `Integral or absolute error: ${id}`,
            unit: "1",
        })),
        variants,
        authorizedInputs: [{
            id: "scenarios",
            description: "Panel counts by variant and the predicted quadratic estimate",
            sha256: sha256(inputBytes),
        }],
        acceptanceCriteria: variants.map(({ id }) => ({
            id: `check-${id}`,
            requirement: `Independently check the measurements or recorded disposition for ${id}`,
            variantIds: [id],
        })),
        resourceLimits: { maxSeconds: 30, maxRuns: 1 },
        resultSchemaVersion: 1,
    };
}

function exercise(args, cwd) {
    return spawnSync(process.execPath, args, { cwd, encoding: "utf8", timeout: 10000 });
}

function fixture(t) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-research-transfer-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const paper = join(root, "paper project");
    const coding = join(root, "trusted coding project");
    mkdirSync(paper);
    mkdirSync(coding);
    const source = join(paper, sourceName);
    const options = { cwd: paper };
    const { directory } = initStudy(study, options);
    return {
        paper,
        coding,
        source,
        directory,
        options,
        register(contract) {
            writeJson(source, contract);
            return approveSource(options);
        },
    };
}

function approveSource(options) {
    const { digest: expectedDigest } = inspectContractSource(study, sourceName, options);
    return registerContract(study, sourceName, { ...options, expectedDigest });
}

// The coding workspace runs this ordinary numerical fixture explicitly. Import must never run it.
const program = `import { readFileSync, writeFileSync } from "node:fs";
const [inputFile, outputFile, ...variants] = process.argv.slice(2);
writeFileSync("fixture-executed", "yes");
const panels = JSON.parse(readFileSync(inputFile, "utf8"));
function estimate(f, n) {
    let sum = (f(0) + f(1)) / 2;
    for (let i = 1; i < n; i++) sum += f(i / n);
    return sum / n;
}
const result = {};
for (const id of variants) {
    if (id !== "quadratic" && id !== "constant") {
        result[id] = id === "singular"
            ? { id, status: "failed", reason: "Invalid sample" }
            : { id, status: "not-tested", reason: "Not attempted within budget" };
        continue;
    }
    const [f, exact] = id === "quadratic" ? [(x) => x * x, 1 / 3] : [() => 1, 1];
    const [two, four] = panels[id].map((n) => estimate(f, n));
    result[id] = { two, four, exact, "error-two": Math.abs(two - exact), "error-four": Math.abs(four - exact) };
}
writeFileSync(outputFile, JSON.stringify(result));
`;

function codingPacket(f, extraVariants = [], contractToApprove = approvedContract(extraVariants)) {
    f.register(contractToApprove);
    const handoff = join(f.coding, "contract.json");
    writeJson(handoff, exportContract(study, undefined, f.options));
    const { contract, digest } = readJson(handoff);
    const bundle = join(f.coding, "packet");
    const artifactDir = join(bundle, "artifacts");
    const artifacts = [
        { id: "code", path: "source/integrate.mjs" },
        { id: "input", path: "input/scenarios.json" },
        { id: "data", path: "data/observed.json" },
    ];
    const [codeFile, inputFile, dataFile] = artifacts.map(({ path }) => join(artifactDir, path));
    for (const path of [codeFile, inputFile, dataFile]) {
        mkdirSync(dirname(path), { recursive: true });
    }
    writeFileSync(codeFile, program);
    writeFileSync(inputFile, inputBytes);
    const invocation = [
        process.execPath,
        codeFile,
        inputFile,
        dataFile,
        ...contract.variants.map(({ id }) => id),
    ];
    const execution = exercise(invocation.slice(1), f.coding);
    assert.equal(execution.status, 0, execution.stderr);
    assert.ok(existsSync(join(f.coding, "fixture-executed")));
    rmSync(join(f.coding, "fixture-executed"));

    const data = readJson(dataFile);
    const variants = contract.variants.map(({ id }) =>
        data[id].status ? data[id] : ({
            id,
            status: "completed",
            measurements: measureIds.map((measureId) => ({
                measureId,
                value: data[id][measureId],
                unit: "1",
                artifactId: "data",
                locator: `/${id}/${measureId}`,
            })),
            outcomes: [{
                hypothesisId: "refinement",
                status: id === "quadratic" ? "supported" : "inconclusive",
                reason: id === "quadratic"
                    ? "Absolute errors have ratio 4 to tolerance"
                    : "Both errors are zero; 0/0 is undefined",
            }],
        })
    );
    const packet = {
        schemaVersion: 1,
        studyId: contract.studyId,
        revision: contract.revision,
        contractDigest: digest,
        run: {
            status: "complete",
            executor: "coding-worker",
            codeArtifactId: "code",
            outputArtifactIds: ["data"],
            environment: {
                runtime: process.version,
                platform: process.platform,
                details: process.arch,
            },
            invocation,
            inputs: [{ inputId: "scenarios", artifactId: "input" }],
            seeds: [],
            deviations: [],
        },
        artifacts: artifacts.map(({ id, path }) => ({
            id,
            path,
            sha256: sha256(readFileSync(join(artifactDir, path))),
        })),
        variants,
        review: reviewPacket(dataFile, contract),
    };
    writeJson(join(bundle, "result.json"), packet);
    return { bundle, packet, artifactDir, contract, digest };
}

function reviewPacket(dataFile, contract) {
    // Independent numerical check using worked values rather than the worker's trapezoid routine.
    const observed = readJson(dataFile);
    const expected = {
        quadratic: {
            two: 0.375,
            four: 0.34375,
            exact: 1 / 3,
            "error-two": 0.375 - 1 / 3,
            "error-four": 0.34375 - 1 / 3,
        },
        constant: { two: 1, four: 1, exact: 1, "error-two": 0, "error-four": 0 },
        singular: { id: "singular", status: "failed", reason: "Invalid sample" },
        deferred: { id: "deferred", status: "not-tested", reason: "Not attempted within budget" },
    };
    assert.deepEqual(
        observed,
        Object.fromEntries(contract.variants.map(({ id }) => [
            id,
            expected[id],
        ])),
    );
    return {
        reviewer: "coding-reviewer",
        checks: contract.acceptanceCriteria.map(({ id, variantIds: [variant] }) => ({
            criterionId: id,
            verdict: "pass",
            reason: observed[variant].status
                ? "Confirmed the variant disposition against the run output"
                : "Compared each value against the independent worked calculation",
            evidence: observed[variant].status
                ? [{ artifactId: "data", locator: `/${variant}` }]
                : measureIds.map((measure) => ({
                    artifactId: "data",
                    locator: `/${variant}/${measure}`,
                })),
        })),
    };
}

test("initializes a project and freezes an approved structural contract, not the editable source", (t) => {
    const f = fixture(t);
    assert.equal(loadStudy(study, f.options).contract, null);
    assert.throws(() => exportContract(study, undefined, f.options), {
        code: "no-approved-contract",
    });
    const contract = approvedContract();
    contract.structure.formalStatement.uses.push("undefined-symbol");
    writeJson(f.source, contract);
    assert.throws(
        () => registerContract(study, sourceName, { ...f.options, expectedDigest: "0".repeat(64) }),
        { code: "invalid-contract" },
    );
    assert.deepEqual(readdirSync(join(f.directory, "contracts")), []);
    contract.structure.formalStatement.uses.pop();
    writeFileSync(
        f.source,
        JSON.stringify(contract).replace("\"maxRuns\":1", "\"maxRuns\":1.00000000000000001"),
    );
    assert.throws(
        () => registerContract(study, sourceName, { ...f.options, expectedDigest: "0".repeat(64) }),
        { code: "invalid-json" },
    );
    const enrolled = f.register(contract);
    // Frozen by the v1 validator before the TypeScript migration.
    assert.equal(
        enrolled.digest,
        "e875b8eba4a2a3184214187ada14256e6adf5d29bb24a5c6479dcfc80c361cda",
    );
    assert.deepEqual(exportContract(study, undefined, f.options), enrolled);
    assert.deepEqual(exportContract(study, 1, f.options), enrolled);

    // Reordered authoring keys and whitespace do not change a digest in a fresh project.
    const reordered = Object.fromEntries(Object.entries(contract).reverse());
    writeFileSync(join(f.coding, sourceName), JSON.stringify(reordered));
    const other = { cwd: f.coding };
    initStudy(study, other);
    assert.equal(approveSource(other).digest, enrolled.digest);
    writeJson(f.source, { ...contract, mode: "exploratory" });
    assert.throws(() => approveSource(f.options), { code: "revision-conflict" });
    assert.deepEqual(exportContract(study, undefined, f.options), enrolled);
});

test("transfers reviewed trapezoids once, with inert code, units and variant accounting", (t) => {
    const f = fixture(t);
    const { bundle, packet, digest } = codingPacket(f, ["singular", "deferred"]);
    const first = importBundle(study, bundle, f.options);
    assert.equal(first.status, "imported");
    const admitted = loadStudy(study, f.options);
    assert.equal(admitted.digest, digest);
    assert.equal(admitted.resultDigest, first.digest);
    assert.deepEqual(admitted.result, packet);
    assert.equal(admitted.artifacts.get("code").toString(), program);
    assert.equal(admitted.artifacts.get("input").toString(), inputBytes);
    const observed = JSON.parse(admitted.artifacts.get("data"));
    assert.deepEqual([observed.quadratic.two, observed.quadratic.four, observed.quadratic.exact], [
        0.375,
        0.34375,
        1 / 3,
    ]);
    assert.deepEqual([observed.constant["error-two"], observed.constant["error-four"]], [0, 0]);
    const projectEvidence = createEvidenceProjector(admitted.artifacts);
    assert.deepEqual(projectEvidence({ artifactId: "data", locator: "/quadratic/two" }), {
        value: 0.375,
    });
    assert.deepEqual(projectEvidence({ artifactId: "input", locator: "" }), {
        sha256: sha256(inputBytes),
    });
    assert.equal(admitted.result.variants[1].outcomes[0].status, "inconclusive");
    assert.deepEqual(
        loadStudy(study, f.options).result.variants.map(({ id, status }) => ({ id, status })),
        [
            { id: "quadratic", status: "completed" },
            { id: "constant", status: "completed" },
            { id: "singular", status: "failed" },
            { id: "deferred", status: "not-tested" },
        ],
    );
    for (const project of [f.paper, f.coding]) {
        assert.ok(!existsSync(join(project, "fixture-executed")));
    }

    const paths = [
        f.directory,
        admitted.resultDirectory,
        join(admitted.resultDirectory, "result.json"),
    ];
    const mtimes = paths.map((path) => statSync(path, { bigint: true }).mtimeNs);
    writeFileSync(
        join(bundle, "result.json"),
        JSON.stringify(Object.fromEntries(Object.entries(packet).reverse())),
    );
    assert.deepEqual(importBundle(study, bundle, f.options), { ...first, status: "duplicate" });
    assert.deepEqual(paths.map((path) => statSync(path, { bigint: true }).mtimeNs), mtimes);
    assert.deepEqual(readdirSync(join(f.directory, "results")), ["1"]);

    const conflicting = structuredClone(packet);
    conflicting.run.deviations.push("Changed run provenance");
    writeJson(join(bundle, "result.json"), conflicting);
    assert.throws(() => importBundle(study, bundle, f.options), { code: "result-conflict" });
    assert.equal(loadStudy(study, f.options).resultDigest, first.digest);
    writeJson(join(bundle, "result.json"), packet);
    writeFileSync(join(bundle, "artifacts/data/observed.json"), "{}");
    assert.throws(() => importBundle(study, bundle, f.options), { code: "artifact-digest" });
    assert.equal(loadStudy(study, f.options).resultDigest, first.digest);
});

test("new explicit exploratory revision preserves prediction and excludes stale imports", (t) => {
    const f = fixture(t);
    const { bundle, contract, digest } = codingPacket(f);
    const accepted = importBundle(study, bundle, f.options);
    const next = { ...structuredClone(contract), revision: 2, parentDigest: digest };
    writeJson(f.source, next);
    assert.throws(() => approveSource(f.options), { code: "exploratory-required" });
    next.mode = "exploratory";
    next.hypotheses[0].expectedOutcome = "Explore the error at other panel counts";
    const exploratory = f.register(next);
    assert.notEqual(exploratory.digest, digest);
    assert.equal(exportContract(study, undefined, f.options).contract.mode, "exploratory");
    assert.deepEqual(exportContract(study, 1, f.options), { contract, digest });
    assert.equal(loadStudy(study, { ...f.options, revision: 1 }).resultDigest, accepted.digest);
    assert.throws(() => importBundle(study, bundle, f.options), { code: "stale-contract" });
    assert.equal(loadStudy(study, f.options).result, null);
    assert.deepEqual(readdirSync(join(f.directory, "results")), ["1"]);
});

test("rejects invalid and unreviewed packets without publishing any result", async (t) => {
    const f = fixture(t);
    const { bundle, packet } = codingPacket(f);
    const cases = [
        ["wrong digest", "wrong-contract", (p) => {
            p.contractDigest = "0".repeat(64);
        }],
        ["wrong study", "wrong-contract", (p) => {
            p.studyId = "other";
        }],
        ["different revision", "wrong-contract", (p) => {
            p.revision = 2;
        }],
        ["missing variant", "invalid-result", (p) => {
            p.variants.pop();
        }],
        ["missing review criterion", "invalid-review", (p) => {
            p.review.checks.pop();
        }],
        ["duplicate criterion", "invalid-review", (p) => {
            p.review.checks[1] = p.review.checks[0];
        }],
        ["same reviewer", "invalid-review", (p) => {
            p.review.reviewer = " CODING-WORKER ";
        }],
        ["failed review", "invalid-review", (p) => {
            p.review.checks[0].verdict = "fail";
        }],
        ["missing evidence artifact", "invalid-review", (p) => {
            p.review.checks[0].evidence[0].artifactId = "other";
        }],
        ["nonexistent evidence locator", "invalid-review", (p) => {
            p.review.checks[0].evidence[0].locator = "/quadratic/missing";
        }],
        ["unrelated criterion evidence", "invalid-review", (p) => {
            p.review.checks[0].evidence = p.review.checks[1].evidence;
        }],
        ["wrong unit", "invalid-result", (p) => {
            p.variants[0].measurements[0].unit = "s";
        }],
        ["nonmatching measurement", "invalid-result", (p) => {
            p.variants[0].measurements[0].value = 0.34375;
        }],
        ["invalid measurement type", "invalid-result", (p) => {
            p.variants[0].measurements[0].value = "0.375";
        }],
        ["failed variant with evidence", "invalid-result", (p) => {
            p.variants[0].status = "failed";
        }],
        ["unreviewed dispositions without completed variants", "invalid-review", (p) => {
            p.variants = p.variants.map(({ id }) => ({
                id,
                status: "not-tested",
                reason: "Never executed",
            }));
        }],
        ["missing output declaration", "invalid-result", (p) => {
            delete p.run.outputArtifactIds;
        }],
        ["duplicate output", "invalid-result", (p) => {
            p.run.outputArtifactIds.push("data");
        }],
        ["unknown output", "invalid-result", (p) => {
            p.run.outputArtifactIds.push("unknown");
        }],
        ["code declared as output", "invalid-result", (p) => {
            p.run.outputArtifactIds.push("code");
        }],
        ["branch-local run ID", "invalid-result", (p) => {
            p.run.runId = "child-42";
        }],
        ["unapproved input", "invalid-result", (p) => {
            p.run.inputs[0].artifactId = "code";
        }],
        ["path traversal", "unsafe-path", (p) => {
            p.artifacts[2].path = "../observed.json";
        }],
        ["Windows drive", "unsafe-path", (p) => {
            p.artifacts[2].path = "C:/observed.json";
        }],
        ["mixed case directory", "unsafe-path", (p) => {
            p.artifacts[2].path = "Source/data.json";
        }],
        ["escaping symlink at leaf", "unsafe-path", (_p, dir) => {
            rmSync(join(dir, "artifacts/data/observed.json"));
            symlinkSync(
                join(bundle, "artifacts/data/observed.json"),
                join(dir, "artifacts/data/observed.json"),
            );
        }],
        ["escaping symlink directory", "unsafe-path", (_p, dir) => {
            rmSync(join(dir, "artifacts/data"), { recursive: true });
            symlinkSync(join(bundle, "artifacts/data"), join(dir, "artifacts/data"), "dir");
        }],
        [
            "tampered data",
            "artifact-digest",
            (_p, dir) => writeFileSync(join(dir, "artifacts/data/observed.json"), "{}"),
        ],
        [
            "missing data",
            "missing-file",
            (_p, dir) => rmSync(join(dir, "artifacts/data/observed.json")),
        ],
        ["oversized artifact", "size-limit", (_p, dir) => {
            writeFileSync(
                join(dir, "artifacts/data/observed.json"),
                Buffer.alloc(8 * 1024 * 1024 + 1),
            );
        }],
    ];
    for (const [i, [name, code, mutate]] of cases.entries()) {
        await t.test(name, () => {
            const copy = join(f.coding, `invalid-${i}`);
            cpSync(bundle, copy, { recursive: true });
            const hostile = structuredClone(packet);
            mutate(hostile, copy);
            writeJson(join(copy, "result.json"), hostile);
            assert.throws(() => importBundle(study, copy, f.options), { code });
            assert.equal(loadStudy(study, f.options).result, null);
            assert.deepEqual(readdirSync(join(f.directory, "results")), []);
        });
    }
});

test("import rejects measurements rounded by JSON parsing but accepts equivalent decimal forms", (t) => {
    const f = fixture(t);
    const { bundle, packet, artifactDir } = codingPacket(f);
    const manifest = join(bundle, "result.json");
    const output = join(artifactDir, "data/observed.json");
    const original = readFileSync(output, "utf8");
    function writeOutput(bytes) {
        writeFileSync(output, bytes);
        packet.artifacts.find(({ id }) => id === "data").sha256 = sha256(bytes);
        return JSON.stringify(packet);
    }
    for (
        const [field, value, lossy] of [
            ["error-two", "0", "1e-400"],
            ["two", "1", "1.00000000000000001"],
        ]
    ) {
        const changed = original.replace(`"${field}":${value},`, `"${field}":${lossy},`);
        assert.notEqual(changed, original);
        writeFileSync(manifest, writeOutput(changed));
        assert.throws(() => importBundle(study, bundle, f.options), { code: "invalid-result" });

        const result = writeOutput(original);
        const changedResult = result.replace(`"value":${value},`, `"value":${lossy},`);
        assert.notEqual(changedResult, result);
        writeFileSync(manifest, changedResult);
        assert.throws(() => importBundle(study, bundle, f.options), { code: "invalid-json" });
    }
    assert.deepEqual(readdirSync(join(f.directory, "results")), []);

    const result = writeOutput(
        original
            .replace("\"two\":0.375", "\"two\":375e-3")
            .replace("\"two\":1", "\"two\":1.0")
            .replace("\"error-two\":0,", "\"error-two\":-0.00e+2,"),
    );
    writeFileSync(manifest, result.replace("\"value\":1,", "\"value\":1e0,"));
    assert.equal(importBundle(study, bundle, f.options).status, "imported");
    assert.deepEqual(loadStudy(study, f.options).result, packet);
});

test("overlapping criteria cannot borrow another check's evidence for an applicable variant", (t) => {
    const f = fixture(t);
    const contract = approvedContract();
    contract.acceptanceCriteria.push({
        id: "check-comparison",
        requirement: "Cross-check a measurement from both variants",
        variantIds: ["constant", "quadratic"],
    });
    const { bundle, packet } = codingPacket(f, [], contract);
    assert.throws(() => importBundle(study, bundle, f.options), { code: "invalid-review" });
    assert.equal(loadStudy(study, f.options).result, null);
    assert.deepEqual(readdirSync(join(f.directory, "results")), []);

    packet.review.checks[2].evidence.push(packet.review.checks[0].evidence[0]);
    writeJson(join(bundle, "result.json"), packet);
    assert.equal(importBundle(study, bundle, f.options).status, "imported");
});

test("measurements cannot use a prediction from the approved input or a byte-identical copy", (t) => {
    const f = fixture(t);
    const { bundle, packet, artifactDir } = codingPacket(f);
    const manifest = join(bundle, "result.json");
    const prediction = { artifactId: "input", locator: "/predictedQuadratic" };
    function rejectPrediction(attempt, pointer) {
        attempt.variants[0].measurements[0] = {
            ...attempt.variants[0].measurements[0],
            ...pointer,
            value: 0.4,
        };
        attempt.review.checks[0].evidence[0] = pointer;
        writeJson(manifest, attempt);
        assert.throws(() => importBundle(study, bundle, f.options), { code: "invalid-result" });
        assert.equal(loadStudy(study, f.options).result, null);
    }

    rejectPrediction(structuredClone(packet), prediction);
    const relabeled = structuredClone(packet);
    relabeled.run.outputArtifactIds.push("input");
    rejectPrediction(relabeled, prediction);
    const copied = structuredClone(packet);
    const path = "data/copied-input.json";
    cpSync(join(artifactDir, "input/scenarios.json"), join(artifactDir, path));
    copied.artifacts.push({ ...packet.artifacts[1], id: "copied-input", path });
    copied.run.outputArtifactIds.push("copied-input");
    rejectPrediction(copied, { ...prediction, artifactId: "copied-input" });

    writeJson(manifest, packet);
    assert.equal(importBundle(study, bundle, f.options).status, "imported");
});

test("each applicable check needs its own matching output disposition", (t) => {
    const f = fixture(t);
    const extraVariants = ["singular", "deferred"];
    const contract = approvedContract(extraVariants);
    contract.acceptanceCriteria.push({
        id: "check-failure-again",
        requirement: "Independently verify the failed case again",
        variantIds: ["singular"],
    });
    const { bundle, packet } = codingPacket(f, extraVariants, contract);
    const manifest = join(bundle, "result.json");
    for (const locator of ["/quadratic/two", "/deferred", ""]) {
        const attempt = structuredClone(packet);
        attempt.review.checks.at(-1).evidence[0].locator = locator;
        writeJson(manifest, attempt);
        assert.throws(() => importBundle(study, bundle, f.options), { code: "invalid-review" });
        assert.equal(loadStudy(study, f.options).result, null);
    }
    for (const mismatch of [{ status: "not-tested" }, { reason: "Wrong reason" }]) {
        const attempt = structuredClone(packet);
        Object.assign(attempt.variants.find(({ id }) => id === "singular"), mismatch);
        writeJson(manifest, attempt);
        assert.throws(() => importBundle(study, bundle, f.options), { code: "invalid-review" });
    }
    writeJson(manifest, packet);
    assert.equal(importBundle(study, bundle, f.options).status, "imported");
});

test("a complete disposition-only run accounts for variants without observations", (t) => {
    const f = fixture(t);
    const extraVariants = ["singular", "deferred"];
    const { bundle } = codingPacket(f, extraVariants, approvedContract(extraVariants, false));
    assert.equal(importBundle(study, bundle, f.options).status, "imported");
    assert.deepEqual(
        loadStudy(study, f.options).result.variants.map(({ id, status }) => ({ id, status })),
        [
            { id: "singular", status: "failed" },
            { id: "deferred", status: "not-tested" },
        ],
    );
    const { result } = loadStudy(study, f.options);
    assert.deepEqual(result.variants.flatMap(({ measurements = [] }) => measurements), []);
    const report = quality(study, f.options);
    assert.deepEqual(report.variantCounts, {
        completed: 0,
        failed: 1,
        "not-tested": 1,
        unrecorded: 0,
    });
    assert.equal(report.metrics.variantAccounting.numerator, 2);
    assert.equal(report.metrics.variantAccounting.denominator, 2);
});

test("distinguishes failed runs from interrupted publication and re-verifies admitted disk state", (t) => {
    const f = fixture(t);
    const { bundle, packet } = codingPacket(f);
    const manifest = join(bundle, "result.json");
    const { schemaVersion, studyId, revision, contractDigest } = packet;
    for (const status of ["failed", "interrupted"]) {
        writeJson(manifest, {
            schemaVersion,
            studyId,
            revision,
            contractDigest,
            run: { status, reason: "No observation" },
        });
        assert.throws(() => importBundle(study, bundle, f.options), { code: `${status}-run` });
        assert.equal(loadStudy(study, f.options).result, null);
    }
    rmSync(manifest);
    assert.throws(() => importBundle(study, bundle, f.options), { code: "missing-file" });
    writeFileSync(manifest, " ".repeat(256 * 1024 + 1));
    assert.throws(() => importBundle(study, bundle, f.options), { code: "size-limit" });
    assert.deepEqual(readdirSync(join(f.directory, "results")), []);
    // A prior interrupted writer's private staging directory is not an admitted result.
    const stage = join(f.directory, "results", ".stage-interrupted");
    mkdirSync(stage);
    writeJson(join(stage, "result.json"), packet);
    assert.equal(loadStudy(study, f.options).result, null);
    writeJson(manifest, packet);
    importBundle(study, bundle, f.options);
    const admitted = loadStudy(study, f.options);
    const resultPath = join(admitted.resultDirectory, "result.json");
    const stored = readJson(resultPath);
    stored.result.review.checks[0].reason = "Edited after admission";
    writeJson(resultPath, stored);
    assert.throws(() => loadStudy(study, f.options), { code: "result-integrity" });
    const envelope = { result: admitted.result, digest: admitted.resultDigest };
    writeFileSync(
        resultPath,
        JSON.stringify(envelope).replace("\"value\":0,", "\"value\":1e-400,"),
    );
    assert.throws(() => loadStudy(study, f.options), { code: "invalid-json" });
    writeJson(resultPath, envelope);
    writeFileSync(join(admitted.resultDirectory, "artifacts/data/observed.json"), "{}");
    assert.throws(() => loadStudy(study, f.options), { code: "artifact-digest" });

    const contractPath = join(f.directory, "contracts/1/contract.json");
    const approved = readJson(contractPath);
    approved.contract.approval.reason = "Changed after approval";
    writeJson(contractPath, approved);
    assert.throws(() => exportContract(study, undefined, f.options), {
        code: "contract-integrity",
    });
});
