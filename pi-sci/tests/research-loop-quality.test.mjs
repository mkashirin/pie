import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { quality } from "../src/quality.ts";
import { importBundle, initStudy, inspectContractSource, registerContract } from "../src/study.ts";

const study = "trapezoid";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const json = (path, value) => writeFileSync(path, JSON.stringify(value));
const step = (text, uses = []) => ({ text, uses });
const contract = {
    schemaVersion: 1,
    studyId: study,
    revision: 1,
    parentDigest: null,
    mode: "confirmatory",
    approval: { by: "Paper owner", reason: "Local quadrature study" },
    structure: {
        symbols: [{ symbol: "h", definition: "panel width" }],
        generalProblem: step("Estimate an integral from samples"),
        formalStatement: step("Approximate the integral of a smooth f on [0,1]"),
        mathematicalFramework: step("Use the composite trapezoid rule with fixed spacing h", ["h"]),
        workedExample: {
            ...step("Two panels for x² give 3/8"),
            assumptionsCheck: "x² is smooth and grid spacing is uniform",
        },
        appliedScenario: step("Compare smooth functions with and without curvature"),
    },
    hypotheses: [{
        id: "quadrature",
        rationale: "Trapezoid bias depends on curvature",
        expectedOutcome: "Two panels overestimate x², and integrate 1 exactly",
        measureId: "integral",
        comparator: "Analytic integrals 1/3 and 1",
        assumptions: ["Equal-width panels", "Smooth integrand on the interval"],
        variantIds: ["quadratic", "constant", "singular", "deferred"],
        decisionRule: "For x² check the signed error is positive; for 1 check equality",
        countsAgainst: "Nonpositive error for x² or nonzero error for 1",
    }],
    measures: [{ id: "integral", description: "Two-panel trapezoid estimate", unit: "1" }],
    variants: [
        { id: "quadratic", scenario: "Integrate x² on [0,1]" },
        { id: "constant", scenario: "Integrate 1 on [0,1]" },
        { id: "singular", scenario: "Use a singular integrand in a diagnostic run" },
        { id: "deferred", scenario: "Check a second smooth integrand if budget permits" },
    ].map((variant) => ({ ...variant, measureIds: ["integral"] })),
    authorizedInputs: [],
    acceptanceCriteria: [{
        id: "check-estimates",
        requirement: "Independently verify measurements and dispositions",
        variantIds: ["quadratic"],
    }, {
        id: "check-comparisons",
        requirement: "Independently verify comparison measurements and dispositions",
        variantIds: ["constant", "singular", "deferred"],
    }],
    resourceLimits: { maxRuns: 1, maxSeconds: 30 },
    resultSchemaVersion: 1,
};

const observation = (variantId, value) => ({
    variantId,
    measureId: "integral",
    value,
    unit: "1",
    artifactId: "data",
    locator: `/${variantId}`,
});
const quadratic = observation("quadratic", 0.375);
const constant = observation("constant", 1);

function project(t, {
    register = true,
    sharedCriterion = false,
    auditLocator = "/result",
    calibrationJson = "\"passed calibration\"",
    mode = contract.mode,
} = {}) {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-research-quality-")));
    t.after(() => rmSync(cwd, { force: true, recursive: true }));
    const options = { cwd };
    const { directory } = initStudy(study, options);
    const write = (path, value) => writeFileSync(join(directory, path), value);
    const bundle = join(cwd, "coding workspace");
    mkdirSync(join(bundle, "artifacts"), { recursive: true });
    const code = `import { writeFileSync } from "node:fs";
const [output, audit] = process.argv.slice(2);
const estimate = (f) => 0.5 * (f(0) / 2 + f(0.5) + f(1) / 2);
writeFileSync(output, JSON.stringify({
    quadratic: estimate((x) => x * x) + Number(process.env.FIXTURE_ESTIMATE_OFFSET),
    constant: estimate(() => 1),
    singular: { id: "singular", status: "failed", reason: "Nonfinite endpoint" },
    deferred: { id: "deferred", status: "not-tested", reason: "Run budget reached" },
}));
writeFileSync(audit, '{"result":' + process.env.FIXTURE_CALIBRATION + '}');
`;
    writeFileSync(join(bundle, "artifacts/script.mjs"), code);
    const plan = { ...contract, mode };
    if (sharedCriterion) {
        plan.acceptanceCriteria = [{
            ...contract.acceptanceCriteria[0],
            variantIds: contract.variants.map(({ id }) => id),
        }];
    }
    let entry;
    function admit(value = 0.375, calibration = calibrationJson) {
        const source = "contract.json";
        json(
            join(cwd, source),
            entry
                ? {
                    ...plan,
                    revision: entry.contract.revision + 1,
                    parentDigest: entry.digest,
                    mode: "exploratory",
                }
                : plan,
        );
        const { digest: expectedDigest } = inspectContractSource(study, source, options);
        entry = registerContract(study, source, { ...options, expectedDigest });
        // Vary one output at a stable invocation so the other variant keeps its review context.
        const invocation = [process.execPath, "script.mjs", "data.json", "audit.json"];
        const execution = spawnSync(invocation[0], invocation.slice(1), {
            cwd: join(bundle, "artifacts"),
            env: {
                ...process.env,
                FIXTURE_ESTIMATE_OFFSET: String(value - 0.375),
                FIXTURE_CALIBRATION: calibration,
            },
            encoding: "utf8",
            timeout: 5000,
        });
        assert.equal(execution.status, 0, execution.stderr);
        const data = readFileSync(join(bundle, "artifacts/data.json"));
        const observed = JSON.parse(data);
        const audit = readFileSync(join(bundle, "artifacts/audit.json"));
        json(join(bundle, "result.json"), {
            schemaVersion: 1,
            studyId: study,
            revision: entry.contract.revision,
            contractDigest: entry.digest,
            run: {
                status: "complete",
                executor: "Fixture operator",
                codeArtifactId: "code",
                environment: { runtime: "Node", platform: "fixture", details: "local" },
                invocation,
                inputs: [],
                outputArtifactIds: ["data"],
                seeds: [],
                deviations: [],
            },
            artifacts: [
                { id: "code", path: "script.mjs", sha256: sha256(code) },
                { id: "data", path: "data.json", sha256: sha256(data) },
                { id: "audit", path: "audit.json", sha256: sha256(audit) },
            ],
            variants: [
                ...[
                    observation("quadratic", observed.quadratic),
                    observation("constant", observed.constant),
                ].map(({ variantId, ...measurement }) => ({
                    id: variantId,
                    status: "completed",
                    measurements: [measurement],
                    outcomes: [{
                        hypothesisId: "quadrature",
                        status: "supported",
                        reason: "Matches the registered sign or equality test",
                    }],
                })),
                observed.singular,
                observed.deferred,
            ],
            review: {
                reviewer: "Numerical reviewer",
                checks: plan.acceptanceCriteria.map(({ id, variantIds }) => ({
                    criterionId: id,
                    verdict: "pass",
                    reason: "Checked values, units and dispositions against fixture records",
                    evidence: [
                        ...variantIds.map((id) => ({ artifactId: "data", locator: `/${id}` })),
                        ...(id === "check-estimates"
                            ? [{ artifactId: "audit", locator: auditLocator }]
                            : []),
                    ],
                })),
            },
        });
        assert.equal(importBundle(study, bundle, options).status, "imported");
    }
    if (register) admit();
    return {
        write,
        admit,
        directory,
        report: () => quality(study, options),
        save: (packet) => json(join(directory, "quality.json"), packet),
    };
}

const prose = {
    general: "We estimate a definite integral from a finite set of samples.",
    intro:
        "The trapezoid rule integrates linear functions exactly [@quadrature-notes]; see the derivation [@quadrature-notes].",
    gap: "Here we isolate the contrast between a curved and a constant function.\n\n"
        + "Literal syntax: ``[@inline-code] `tick`\n[@multiline-code]``.\n\n"
        + "```md\n[@fenced-code] [[figure:example]]\n```\n\n    [@indented-code]",

    hypotheses:
        "We predict an overestimate for x² and equality for 1, tested against 1/3 and 1 respectively.",
    formal: "The problem is to approximate ∫₀¹ f(x) dx for smooth f with fixed sampling.",
    math: "The composite rule sums trapezoid areas with h denoting panel width.",
    worked: "For f(x) = x² the two equal panels give ½(0/2 + 1/4 + 1/2) = 3/8.",
    protocol: "Use two equal panels; compare each observed integral with its analytic comparator.",
    scenario: "The applied case contrasts the effects of nonzero and zero curvature.",
    observed: "The observed estimate for x² was 0.375; for the constant it was 1.",
    compared: "The x² estimate exceeds 1/3 as predicted, and the constant estimate equals 1.",
    dispositions: "The singular case failed and the second smooth case was not tested.",
    limits: "The study does not estimate uncertainty beyond these deterministic fixture cases.",
    caption: "[[figure:estimates]] For x² the observed estimate was 0.375.",
    diagram:
        "[[figure:steps]] The example uses two equal panels before comparison to the exact integral.",
};
const relatedWork = `${prose.intro}\n${prose.gap}`;
const manuscript =
    `# Introduction\n${prose.general}\n${prose.intro}\n${prose.gap}\n${prose.hypotheses}\n`
    + `# Materials and methods\n${prose.formal}\n${prose.math}\n${prose.worked}\n${prose.protocol}\n`
    + `# Results\n${prose.scenario}\n${prose.observed}\n${prose.compared}\n${prose.dispositions}\n${prose.limits}\n${prose.caption}\n${prose.diagram}\n`;

function span(draft, text) {
    const start = draft.indexOf(text);
    assert.notEqual(start, -1, text);
    return { start, end: start + text.length, text };
}

function review(by, digest, findings) {
    return {
        by,
        digest,
        findings: Object.fromEntries(
            Object.entries(findings).map(([id, reason]) => [id, { verdict: "pass", reason }]),
        ),
    };
}

function manuscriptFixture(t, options) {
    const f = project(t, options);
    f.write("draft.md", manuscript);
    f.write(
        "notes.txt",
        "§2. Exactness for affine functions: the area under a line segment is exactly the corresponding trapezoid area.\n",
    );
    f.write("plot.txt", "x²=0.375; constant=1; horizontal: integrand; vertical: integral (1)\n");
    f.write(
        "plot.svg",
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"240\" height=\"140\"><text x=\"5\" y=\"14\">Integral (1): x² 0.375, constant 1</text><rect x=\"20\" y=\"82\" width=\"20\" height=\"38\"/><rect x=\"100\" y=\"20\" width=\"20\" height=\"100\"/></svg>",
    );
    f.write(
        "steps.txt",
        "sample: sample on the grid; compare: compare estimate and exact integral; sample -> compare\n",
    );
    f.write(
        "steps.svg",
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"240\" height=\"60\"><text x=\"2\" y=\"24\">Sample → compare</text></svg>",
    );
    const assertion = (id, kind, text, evidence, sources = []) => ({
        id,
        kind,
        author: "Manuscript author",
        span: span(manuscript, text),
        sources,
        evidence,
        review: null,
    });
    const outline = (id, text, assertionIds = []) => ({
        id,
        span: span(manuscript, text),
        assertionIds,
        review: null,
    });
    const derivation = {
        assumptions: ["f is smooth", "Two equal panels on [0,1]"],
        steps: [
            "Evaluate f at 0, 1/2, 1",
            "Weight the outer endpoints by 1/2",
            "Multiply the sum by the panel width",
        ],
    };
    const figure = (id, kind, name, caption, assertionIds, data) => ({
        id,
        kind,
        editable: `${name}.txt`,
        rendered: `${name}.svg`,
        caption: span(manuscript, caption),
        assertionIds,
        data,
        review: null,
    });
    const series = (id, label, y) => ({
        id,
        label,
        points: [{ x: y.variantId, y, interval: null }],
        review: null,
    });
    const packet = {
        schemaVersion: 1,
        inventory: { requiredFigures: ["estimates", "steps"], review: null },
        sources: [{
            id: "notes",
            workId: "quadrature-notes",
            version: "fixture v1",
            origin: "Local quadrature notes",
            path: "notes.txt",
        }],
        assertions: [
            assertion("intro", "literature", prose.intro, null, [{
                sourceId: "notes",
                locator: "§2, Exactness for affine functions",
            }]),
            assertion("worked", "derivation", prose.worked, derivation),
            assertion("estimated", "result", prose.observed, [quadratic, constant]),
            assertion("compared", "result", prose.compared, [quadratic, constant]),
            assertion(
                "limits",
                "limitation",
                prose.limits,
                "No stochastic replications; generalization is not asserted",
            ),
            assertion("plot-caption", "result", prose.caption, [quadratic]),
            assertion("steps-caption", "derivation", prose.diagram, derivation),
        ],
        structure: [
            outline("general-problem", prose.general),
            outline("prior-work-and-gap", relatedWork, ["intro"]),
            outline("hypotheses", prose.hypotheses),
            outline("formal-statement", prose.formal),
            outline("mathematical-framework", prose.math),
            outline("worked-example", prose.worked, ["worked"]),
            outline("evaluation-protocol", prose.protocol),
            outline("applied-scenario", prose.scenario),
            outline(
                "variant-comparison",
                `${prose.observed}\n${prose.compared}\n${prose.dispositions}`,
                ["estimated", "compared"],
            ),
            outline("uncertainty-and-limits", prose.limits, ["limits"]),
        ],
        figures: [
            figure("estimates", "plot", "plot", prose.caption, ["plot-caption"], {
                x: { label: "Integrand", unit: null },
                y: { label: "Integral", unit: "1" },
                series: [
                    series("quadratic", "x²", quadratic),
                    series("constant", "constant", constant),
                ],
            }),
            figure("steps", "conceptual", "steps", prose.diagram, ["steps-caption"], {
                nodes: [
                    { id: "sample", definition: "Evaluate the integrand on the panel grid" },
                    { id: "compare", definition: "Compare the estimate to the exact integral" },
                ],
                links: [{
                    id: "sequence",
                    from: "sample",
                    to: "compare",
                    relationship: "The samples determine the estimate for comparison",
                }],
            }),
        ],
        referenceSet: {
            question: "What prior works establish trapezoid exactness and its bounds?",
            scope: span(manuscript, relatedWork),
            workIds: ["quadrature-notes", "error-bound", "error-bound"],
            review: null,
        },
    };
    // Explicit, fixture-specific review judgments. Digests come from the tool to avoid
    // duplicating its projection algorithm; they are not themselves judgments or expectations.
    f.save(packet);
    let report = f.report();
    const inventory = (report) =>
        review("Inventory editor", report.inventory.reviewDigest, {
            completeness:
                "Read the whole draft including captions; inventoried the scientific findings and both figures. Predictions, procedural outline and disposition reporting are checked in the structure review.",
        });
    packet.inventory.review = inventory(report);
    const support = [
        "Independently inspected §2 of the local version: affine interpolation is exact so its trapezoid area is the exact integral.",
        "Checked the uniform-grid assumptions and the independent arithmetic 1/8 + 1/4 = 3/8.",
        "Checked both admitted integral observations at /quadratic and /constant, not the predictions.",
        "Checked the observed values against their registered comparators: 3/8 > 1/3 and 1 = 1.",
        "The fixture runs are deterministic and neither repeated sampling nor broader validity is claimed.",
        "The caption reports the reviewed 3/8 value from /quadratic, in the same context as the draft.",
        "Under equal spacing on [0,1], two panels precede the integral comparison in the stated protocol.",
    ];
    packet.assertions.forEach((claim, i) => {
        claim.review = review("Scientific checker", report.assertions[i].reviewDigest, {
            support: support[i],
        });
    });
    packet.referenceSet.review = review(
        "Bibliography reviewer",
        report.metrics.citation.reference.reviewDigest,
        {
            "reference-set":
                "The reviewed related-work passage addresses this question; the benchmark includes exactness and a separate error-bound work.",
        },
    );
    f.save(packet);
    report = f.report();
    const obligations = [
        "Problem is finite-sample definite integration.",
        "Exactness context is tied to the source and motivates the curvature contrast.",
        "Qualifies the predicted sign and equality with analytic comparators, not an observation.",
        "Names the integral, interval and smoothness for the finite-sample problem.",
        "Connects the problem to summing trapezoid areas and defines h.",
        "Checks two equal panels and works the endpoint-weighted arithmetic.",
        "Both variants use the specified two panels with analytic comparators.",
        "Connects the numerical method to the curved and constant test cases.",
        "Checks both observations against their predictions and records failure and deferral separately.",
        "Treats uncertainty and generalizability as limited to deterministic cases.",
    ];
    packet.structure.forEach((entry, i) => {
        entry.review = review("Structure reviewer", report.structure[i].reviewDigest, {
            obligation: obligations[i],
        });
    });
    packet.figures[0].data.series.forEach((entry, i) => {
        entry.review = review("Plot reviewer", report.figures[0].series[i].reviewDigest, {
            data: `Compared source and rendering for ${entry.label} to the verified row ${
                entry.points[0].y.locator
            }.`,
        });
    });
    f.save(packet);
    report = f.report();
    packet.figures[0].review = review("Figure editor", report.figures[0].reviewDigest, {
        text: "Integrands and two-panel estimates agree with the Results text.",
        visual: "The fixture SVG contains visible labels and separate marks.",
        caption: "Identifies the quadratic estimate without a performance claim.",
        numeric: "Both bars are drawn at the scale of their labeled observations.",
        units: "Both estimates are dimensionless; axis unit is 1.",
        transforms: "No numeric transformation used.",
        uncertainty: "No intervals in these deterministic fixture examples.",
        legend: "Bar identities are named in the visible label.",
    });
    packet.figures[1].review = review("Figure editor", report.figures[1].reviewDigest, {
        text: "Matches the order of steps in the protocol.",
        visual: "Two labeled steps and a directional link are legible in the fixture.",
        caption: "Describes the sequencing and two equal panels as in the draft.",
        nodes: "Sample and compare are the two protocol steps represented.",
        relationships: "The directional link expresses precedence, not causal inference.",
        definitions: "Each term has a protocol-specific definition in the editable record.",
    });
    f.save(packet);
    return { ...f, packet, inventory };
}

const metric = (numerator, denominator, failingIds = [], revision = 1) => ({
    numerator,
    denominator,
    failingIds,
    revision,
    value: denominator ? numerator / denominator : null,
});
const byId = (rows, id) => rows.find((row) => row.id === id);

test("quality report includes dedicated ratios and passes a current reviewed draft, not publication approval", (t) => {
    const f = manuscriptFixture(t);
    const report = f.report();
    assert.deepEqual(report.blockers, []);
    assert.equal(report.status, "ready-for-human-review");
    assert.equal(report.draftDigest, sha256(manuscript));
    // Existing v1 review judgments bind the same draft and source dependencies.
    assert.equal(
        report.inventory.reviewDigest,
        "e92fe8709ba92bcf17c8eeff0a6dc5efecbaf3b0b9e6f43ed9b48d0d85061e1e",
    );
    assert.equal(
        byId(report.assertions, "intro").reviewDigest,
        "9da4872db6b0796a27e513c34467d089aea43649ed788149ebf22f1373f85609",
    );
    assert.deepEqual(report.metrics.claimSupport, metric(7, 7));
    assert.deepEqual(report.metrics.structureCoverage, metric(10, 10));
    assert.deepEqual(report.metrics.variantAccounting, metric(4, 4));
    assert.deepEqual(report.variantCounts, {
        completed: 2,
        failed: 1,
        "not-tested": 1,
        unrecorded: 0,
    });
    assert.equal(byId(report.variants, "singular").reason, "Nonfinite endpoint");
    assert.deepEqual(report.metrics.figureFidelity, metric(2, 2));
    assert.deepEqual(report.metrics.citation.precision, metric(1, 1));
    assert.deepEqual(report.metrics.citation.recall, metric(1, 2, ["error-bound"]));
    assert.deepEqual(report.metrics.citation.f1, metric(2, 3, ["error-bound"]));
    assert.equal(report.figures[1].current, true);

    // A real citation outside the reviewed passage is still a document gap, but not a false positive.
    f.write("draft.md", `${manuscript}[@outside-benchmark]\n`);
    let expanded = f.report();
    assert.deepEqual(expanded.metrics.citation.precision, metric(1, 1));
    assert.deepEqual(expanded.metrics.citation.f1, metric(2, 3, ["error-bound"]));
    assert.deepEqual(expanded.citationGaps, ["outside-benchmark"]);

    const updatedWork = `${prose.intro} [@irrelevant] [@irrelevant]\n${prose.gap}`;
    const updatedDraft = manuscript.replace(relatedWork, updatedWork);
    f.write("draft.md", updatedDraft);
    f.packet.referenceSet.scope = span(updatedDraft, updatedWork);
    f.save(f.packet);
    expanded = f.report();
    assert.deepEqual(expanded.metrics.citation.reference.issues, ["stale-review"]);
    assert.deepEqual(expanded.metrics.citation.f1, metric(0, 0));
    f.packet.referenceSet.review.digest = expanded.metrics.citation.reference.reviewDigest;
    f.save(f.packet);
    expanded = f.report();
    assert.deepEqual(expanded.metrics.citation.precision, metric(1, 2, ["irrelevant"]));
    assert.deepEqual(expanded.metrics.citation.f1, metric(2, 4, ["irrelevant", "error-bound"]));
    assert.deepEqual(expanded.citationGaps, ["irrelevant"]);

    f.packet.referenceSet = null;
    f.save(f.packet);
    assert.deepEqual(f.report().metrics.citation.f1, metric(0, 0));
});

test("empty metrics are N/A; a manuscript without a review packet is just draft-available", (t) => {
    const f = project(t, { register: false });
    const { status, metrics } = f.report();
    assert.equal(status, "blocked/partial");
    assert.deepEqual(metrics.claimSupport, metric(null, null, [], null));
    for (
        const name of [
            "listedAssertionSupport",
            "structureCoverage",
            "variantAccounting",
            "figureFidelity",
        ]
    ) {
        assert.deepEqual(metrics[name], metric(0, 0, [], null));
    }
    assert.deepEqual(metrics.citation.f1, metric(0, 0, [], null));
    f.write("draft.md", "An unreviewed snippet.\n");
    assert.equal(f.report().status, "draft-available");
});

test("an exploratory observation change stales only dependent assertions, captions and series", (t) => {
    const f = manuscriptFixture(t);
    const before = f.report();
    assert.equal(before.status, "ready-for-human-review");
    f.admit(0.376);
    const changed = f.report();
    assert.equal(changed.revision, 2);
    assert.equal(changed.status, "blocked/partial");
    assert.deepEqual(
        changed.metrics.claimSupport,
        metric(4, 7, ["estimated", "compared", "plot-caption"], 2),
    );
    assert.deepEqual(changed.metrics.figureFidelity, metric(1, 2, ["estimates/quadratic"], 2));
    const estimated = byId(changed.assertions, "estimated");
    assert.ok(estimated.issues.includes("stale-review"));
    assert.ok(estimated.issues.includes("observation-mismatch:quadratic/integral"));
    assert.equal(estimated.observations[0].reference.value, 0.376);
    assert.equal(
        byId(changed.assertions, "intro").reviewDigest,
        byId(before.assertions, "intro").reviewDigest,
    );
    assert.equal(byId(changed.assertions, "intro").current, true);
    assert.equal(byId(changed.figures, "steps").current, true);
    assert.ok(
        byId(changed.figures, "estimates").issues.includes(
            "unverified-assertion-link:plot-caption",
        ),
    );

    f.write("draft.md", manuscript.replace("0.375", "0.376"));
    const edited = f.report();
    assert.ok(edited.inventory.issues.includes("stale-review"));
    assert.ok(byId(edited.assertions, "estimated").issues.includes("stale-passage"));
    assert.equal(byId(edited.assertions, "intro").current, true);
});

for (
    const [label, auditLocator, sharedCriterion, calibrationJson, changedCalibration, unrelated]
        of [
            ["pointer", "/result", true, undefined, "\"failed calibration\""],
            ["whole-file", "", false, undefined, "\"failed calibration\""],
            [
                "nested numeric pointer",
                "/result/calibration",
                false,
                "{\"calibration\":{\"nested\":[1760000000000000000]},\"other\":0}",
                "{\"calibration\":{\"nested\":[1760000000000000001]},\"other\":1}",
                "{\"calibration\":{\"nested\":[1760000000000000000]},\"other\":1}",
            ],
        ]
) {
    test(`a new bundle stales reviews when ${label} calibration evidence changes`, (t) => {
        const f = manuscriptFixture(t, {
            auditLocator,
            sharedCriterion,
            calibrationJson,
            mode: "exploratory",
        });
        const before = f.report();
        assert.equal(before.status, "ready-for-human-review");
        if (unrelated) {
            f.admit(0.375, unrelated);
            assert.equal(f.report().status, "ready-for-human-review");
        }
        f.admit(0.375, changedCalibration);
        const changed = f.report();
        assert.equal(changed.revision, unrelated ? 3 : 2);
        assert.equal(changed.status, "blocked/partial");
        const estimated = byId(changed.assertions, "estimated");
        assert.deepEqual(estimated.observations.map(({ reference }) => reference), [
            quadratic,
            constant,
        ]);
        assert.deepEqual(estimated.issues, ["stale-review"]);
        assert.deepEqual(byId(changed.assertions, "plot-caption").issues, ["stale-review"]);
        const plot = byId(changed.figures, "estimates");
        assert.ok(plot.issues.includes("stale-review"));
        assert.deepEqual(byId(plot.series, "quadratic").issues, ["stale-review"]);
        assert.equal(byId(plot.series, "constant").current, !sharedCriterion);
        assert.deepEqual(byId(changed.assertions, "intro"), byId(before.assertions, "intro"));
        assert.equal(byId(changed.figures, "steps").current, true);
    });
}

test("quality blocks missing evidence, contradictions, predictions, and required structure or figure gaps", (t) => {
    const f = manuscriptFixture(t);
    const { packet } = f;
    byId(packet.assertions, "intro").review.findings.support.verdict = "contradicted";
    byId(packet.assertions, "limits").review = null;
    const estimate = byId(packet.assertions, "estimated");
    estimate.evidence = [observation("quadratic", 1 / 3), observation("deferred", 0.4)];
    packet.structure = packet.structure.filter(({ id }) => id !== "worked-example");
    byId(packet.structure, "formal-statement").span = span(manuscript, "# Materials and methods");
    packet.figures.pop();
    f.save(packet);
    let report = f.report();
    assert.equal(report.status, "blocked/partial");
    assert.ok(byId(report.assertions, "intro").issues.includes("contradicted:support"));
    assert.ok(byId(report.assertions, "limits").issues.includes("missing-review"));
    assert.ok(
        byId(report.assertions, "estimated").issues.includes(
            "observation-mismatch:quadratic/integral",
        ),
    );
    assert.ok(
        byId(report.assertions, "estimated").issues.includes(
            "no-reviewed-observation:deferred/integral",
        ),
    );
    assert.ok(report.blockers.includes("structure:worked-example"));
    assert.ok(byId(report.structure, "formal-statement").issues.includes("heading-only"));
    assert.ok(report.blockers.includes("figure:steps"));

    // No reviewer can approve the prediction as an observation by accepting a new digest.
    estimate.review = review(
        "Scientific checker",
        byId(report.assertions, "estimated").reviewDigest,
        {
            support:
                "Purported observation; the checker must reject the binding regardless of this label.",
        },
    );
    byId(packet.assertions, "intro").sources = [];
    f.save(packet);
    report = f.report();
    assert.ok(byId(report.assertions, "intro").issues.includes("missing-literature-support"));
    assert.ok(report.blockers.includes("citation:quadrature-notes"));
    assert.equal(byId(report.assertions, "estimated").current, false);
});

test("axis units and on-disk source and figure bytes are checked, not inferred from approval", (t) => {
    const f = manuscriptFixture(t);
    const plot = byId(f.packet.figures, "estimates");
    plot.data.y.unit = "s";
    f.save(f.packet);
    let report = f.report();
    assert.equal(report.status, "blocked/partial");
    assert.deepEqual(
        report.metrics.figureFidelity,
        metric(0, 2, ["estimates/quadratic", "estimates/constant"]),
    );
    assert.ok(
        report.figures[0].series.every(({ issues }) => issues.includes("axis-unit-mismatch:y")),
    );
    assert.equal(byId(report.assertions, "estimated").current, true);

    plot.data.y.unit = "1";
    f.save(f.packet);
    f.write(
        "plot.svg",
        "<svg xmlns=\"http://www.w3.org/2000/svg\"><text>Changed rendering</text></svg>",
    );
    f.write("notes.txt", "A replacement whose actual content no longer states exactness.\n");
    report = f.report();
    assert.ok(byId(report.assertions, "intro").issues.includes("stale-review"));
    assert.ok(byId(report.figures, "estimates").issues.includes("stale-review"));
    assert.equal(byId(report.figures, "steps").current, true);

    f.write("steps.txt", "New editable bytes even though rendering did not change.\n");
    report = f.report();
    assert.ok(byId(report.figures, "steps").issues.includes("stale-review"));
});

for (
    const [label, issue, change] of [
        ["categorical x", "x", (_data, point) => {
            point.x = "constant";
        }],
        ["numeric x", "x", (data, point) => {
            data.x.unit = "1";
            byId(data.series, "constant").points[0].x = constant;
            point.x = constant;
        }],
        ["interval endpoint", "interval-high", (_data, point) => {
            point.interval = { low: quadratic, high: constant };
        }],
    ]
) {
    test(`a cross-variant ${label} stays blocked after refreshing the review digests`, (t) => {
        const f = manuscriptFixture(t);
        const plot = byId(f.packet.figures, "estimates");
        const row = byId(plot.data.series, "quadratic");
        change(plot.data, row.points[0]);
        f.save(f.packet);
        let report = f.report();
        for (const series of plot.data.series) {
            series.review.digest =
                byId(byId(report.figures, "estimates").series, series.id).reviewDigest;
        }
        f.save(f.packet);
        report = f.report();
        plot.review.digest = byId(report.figures, "estimates").reviewDigest;
        f.save(f.packet);
        report = f.report();
        assert.equal(report.status, "blocked/partial");
        assert.deepEqual(report.blockers, ["figure:estimates"]);
        assert.deepEqual(byId(report.figures, "estimates").issues, ["unverified-series:quadratic"]);
        assert.deepEqual(byId(byId(report.figures, "estimates").series, "quadratic").issues, [
            `point-context-mismatch:${issue}`,
        ]);
    });
}

test("an editor must attest to the current whole draft even when every listed passage is unchanged", (t) => {
    const f = manuscriptFixture(t);
    f.write("draft.md", `${manuscript}\nAn unlisted material assertion.\n`);
    const report = f.report();
    assert.equal(report.status, "blocked/partial");
    assert.deepEqual(report.blockers, ["inventory"]);
    assert.deepEqual(report.metrics.claimSupport, metric(null, null));
    assert.deepEqual(report.metrics.listedAssertionSupport, metric(7, 7));
    assert.deepEqual(report.inventory.issues, ["stale-review"]);

    f.packet.inventory.review = null;
    f.save(f.packet);
    const missing = f.report();
    assert.deepEqual(missing.blockers, ["inventory"]);
    assert.deepEqual(missing.metrics.claimSupport, metric(null, null));
    assert.deepEqual(missing.metrics.listedAssertionSupport, metric(7, 7));

    // Offset changes do not discard any local review when the same text is correctly re-anchored.
    const preface = "\n";
    f.write("draft.md", `${preface}${manuscript}`);
    const spans = [...f.packet.assertions, ...f.packet.structure].map(({ span }) => span);
    spans.push(...f.packet.figures.map(({ caption }) => caption), f.packet.referenceSet.scope);
    for (const span of spans) {
        span.start += preface.length;
        span.end += preface.length;
    }
    f.save(f.packet);
    const relocated = f.report();
    assert.deepEqual(relocated.blockers, ["inventory"]);
    f.packet.inventory.review = f.inventory(relocated);
    f.save(f.packet);
    assert.equal(f.report().status, "ready-for-human-review");
});
