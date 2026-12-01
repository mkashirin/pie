import { createEvidenceProjector } from "./bundle.mjs";
import {
    ARTIFACT_LIMIT,
    BUNDLE_LIMIT,
    JSON_LIMIT,
    jsonDigest,
    parseJson,
    portablePath,
    readBytes,
    ResearchLoopError,
    schema,
    sha256,
} from "./io.mjs";
import { loadStudy } from "./study.mjs";

// v1 reads draft.md and quality.json in the study directory (no writes or rendering).
// See the end-to-end fixture in tests/research-loop-quality.test.mjs. Spans are half-open
// UTF-16 offsets into the exact Markdown, with text. Use unescaped [@work-id] and
// [[figure:figure-id]] markers in ordinary prose, outside literal code. This is not a full
// Markdown parser: v1 recognizes top-level fences, indented code lines and backtick spans
// within a paragraph; use plain paragraphs for markers, not nested Markdown or raw HTML.
// The editor inventories material assertions, required figures and unsupported citation syntax.
// A reference-set review covers its question, exact related-work scope and benchmark work IDs.
// A review is null or {by, digest, findings: {check: {verdict, reason}}}. Verdicts are pass,
// fail or contradicted. CLI reviewDigest values identify what to inspect, not what to approve.
// An approval is a declared judgment, not a signature, and never substitutes for bindings.
// The whole-draft claim score requires a current completeness review. Relocate intact
// spans without redoing their local reviews; update the inventory after any draft or span edit.
const { check, shape, list, text, id, hash, integer, index } = schema("invalid-quality");
const citationPattern = /\[@([a-z][a-z0-9_-]{0,63})\]/g;
const figurePattern = /\[\[figure:([a-z][a-z0-9_-]{0,63})\]\]/g;
const sections = {
    "general-problem": "Explain the general problem and its motivation",
    "prior-work-and-gap": "Synthesize relevant prior work and identify the gap",
    hypotheses: "State hypotheses as predictions, with comparators and decision rules",
    "formal-statement": "Connect the general problem to a precise problem statement",
    "mathematical-framework": "Connect the formal statement to the framework; define its symbols",
    "worked-example": "Work a concrete example and check its assumptions",
    "evaluation-protocol": "Specify the evaluation protocol and observable measures",
    "applied-scenario": "Connect the mathematical setup to the applied scenario",
    "variant-comparison": "Compare planned variants, dispositions and observations vs expectations",
    "uncertainty-and-limits": "Explain uncertainty, scope and limitations",
};

function keyed(items, label) {
    for (const item of list(items, label)) id(item?.id, `${label} ID`);
    return index(items, "id", label);
}

function ids(values, label, min = 0) {
    for (const value of list(values, label, min)) id(value, label);
    check(new Set(values).size === values.length, `${label}: duplicate ID`);
    return values;
}

function readFiles(directory) {
    const files = new Map();
    let remaining = BUNDLE_LIMIT;
    return (path, limit = ARTIFACT_LIMIT) => {
        portablePath(path);
        if (!files.has(path)) {
            try {
                const bytes = readBytes(directory, path, Math.min(remaining, limit));
                remaining -= bytes.length;
                files.set(path, { bytes, sha256: sha256(bytes) });
            } catch (error) {
                if (!(error instanceof ResearchLoopError)) throw error;
                files.set(path, { error: `${error.code}: ${path}` });
            }
        }
        return files.get(path);
    };
}

function verifyReview(review, dependency, required, issues, author) {
    const reviewDigest = jsonDigest(dependency);
    const missing = required.filter((key) => !Object.hasOwn(review?.findings ?? {}, key));
    if (review === null) {
        issues.push("missing-review");
    } else {
        shape(review, ["by", "digest", "findings"], "review");
        text(review.by, "review.by");
        hash(review.digest, "review.digest");
        shape(review.findings, required.filter((key) => !missing.includes(key)), "findings");
        if (review.digest !== reviewDigest) issues.push("stale-review");
        if (author && review.by.trim().toLowerCase() === author.trim().toLowerCase()) {
            issues.push("reviewer-not-independent");
        }
        for (const [key, finding] of Object.entries(review.findings)) {
            shape(finding, ["verdict", "reason"], `finding ${key}`);
            text(finding.reason, `finding ${key} reason`);
            check(["pass", "fail", "contradicted"].includes(finding.verdict), "Invalid verdict");
            if (finding.verdict !== "pass") issues.push(`${finding.verdict}:${key}`);
        }
        for (const key of missing) issues.push(`missing-finding:${key}`);
    }
    return { current: issues.length === 0, reviewDigest, issues, review };
}

function passage(span, draft, issues) {
    shape(span, ["start", "end", "text"], "passage");
    integer(span.start, "passage.start", 0);
    integer(span.end, "passage.end");
    text(span.text, "passage.text");
    if (
        !draft || span.end > draft.length || span.end <= span.start
        || draft.slice(span.start, span.end) !== span.text
    ) {
        issues.push("stale-passage");
    }
    return span.text;
}

function includesSpan(outer, inner) {
    return outer.start <= inner.start && inner.end <= outer.end;
}

function markerSpan(match) {
    return { start: match.index, end: match.index + match[0].length };
}

function markersIn(span, markers) {
    return markers.filter((match) => includesSpan(span, markerSpan(match)));
}

function escaped(text, offset) {
    let start = offset;
    while (start > 0 && text[start - 1] === "\\") start--;
    return (offset - start) % 2 !== 0;
}

function maskInlineCode(paragraph) {
    const runs = [...paragraph.matchAll(/`+/g)];
    const nextByLength = new Map();
    const closing = [];
    for (let i = runs.length - 1; i >= 0; i--) {
        const length = runs[i][0].length;
        closing[i] = nextByLength.get(length);
        nextByLength.set(length, i);
    }
    let end = 0;
    const pieces = [];
    for (let i = 0; i < runs.length; i++) {
        const start = runs[i].index;
        const close = closing[i];
        if (close === undefined || escaped(paragraph, start)) continue;
        pieces.push(paragraph.slice(end, start));
        end = runs[close].index + runs[close][0].length;
        pieces.push(" ".repeat(end - start));
        i = close;
    }
    return pieces.join("") + paragraph.slice(end);
}

function proseMarkers(draft) {
    // Mask literals with equal-length spaces so marker offsets still point into the draft.
    let fence;
    const prose = draft.replace(/[^\r\n]+/g, (line) => {
        const delimiter = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
        if (fence) {
            if (
                delimiter && delimiter[1][0] === fence[0] && delimiter[1].length >= fence.length
                && !delimiter[2].trim()
            ) fence = undefined;
        } else if (delimiter && (delimiter[1][0] === "~" || !delimiter[2].includes("`"))) {
            fence = delimiter[1];
        } else if (!/^(?: {4}| {0,3}[\t>])/.test(line)) {
            return line;
        }
        return " ".repeat(line.length);
    }).split(/(\r?\n[ \t]*\r?\n)/).map(maskInlineCode).join("");
    const matches = (pattern) =>
        [...prose.matchAll(pattern)].filter(({ index }) => !escaped(draft, index));
    return { citations: matches(citationPattern), figures: matches(figurePattern) };
}

// loadStudy verifies measurements and criterion pointers against actual artifact bytes.
// All evidence in a criterion is shared by the variants it covers (including supplemental
// calibration); observations under separate criteria need not share table bytes or a revision.
function observations({ contract, result, artifacts }) {
    const observed = new Map();
    const completed = result?.variants.filter(({ status }) => status === "completed") ?? [];
    if (!completed.length) return observed;
    const { run, review } = result;
    const completedIds = new Set(completed.map(({ id }) => id));
    const projectEvidence = createEvidenceProjector(artifacts);
    const applicable = contract.acceptanceCriteria.filter(({ variantIds }) =>
        variantIds.some((id) => completedIds.has(id))
    );
    const criteria = new Map(applicable.map((criterion) => {
        const { reason, evidence } = review.checks.find(({ criterionId }) =>
            criterionId === criterion.id
        );
        return [
            criterion.id,
            jsonDigest({
                criterion,
                reason,
                evidence: evidence.map((pointer) => ({ ...pointer, ...projectEvidence(pointer) })),
            }),
        ];
    }));
    const artifactHashes = new Map(result.artifacts.map(({ id, sha256 }) => [id, sha256]));
    const runContext = jsonDigest({
        ...run,
        codeHash: artifactHashes.get(run.codeArtifactId),
        inputHashes: run.inputs.map(({ artifactId }) => artifactHashes.get(artifactId)),
        authorizedInputs: contract.authorizedInputs,
    });
    for (const variant of completed) {
        const { scenario } = contract.variants.find(({ id }) => id === variant.id);
        const hypotheses = contract.hypotheses.filter(({ variantIds }) =>
            variantIds.includes(variant.id)
        ).map(({ variantIds, ...hypothesis }) => hypothesis);
        const applicableCriteria = applicable.filter(({ variantIds }) =>
            variantIds.includes(variant.id)
        ).map(({ id }) => criteria.get(id));
        for (const measurement of variant.measurements) {
            const reference = { variantId: variant.id, ...measurement };
            observed.set(`${variant.id}/${measurement.measureId}`, {
                reference,
                hypotheses: hypotheses.map(({ id }) => id),
                dependency: jsonDigest({
                    reference,
                    scenario,
                    measure: contract.measures.find(({ id }) => id === measurement.measureId),
                    hypotheses,
                    outcomes: variant.outcomes,
                    runContext,
                    reviewer: review.reviewer,
                    criteria: applicableCriteria,
                }),
            });
        }
    }
    return observed;
}

function verifyObservation(ref, observed, issues) {
    shape(ref, ["variantId", "measureId", "value", "unit", "artifactId", "locator"], "observation");
    for (const field of ["variantId", "measureId", "artifactId"]) id(ref[field], field);
    for (const field of ["unit", "locator"]) text(ref[field], field);
    check(Number.isFinite(ref.value), "Observation value must be finite");
    const key = `${ref.variantId}/${ref.measureId}`;
    const actual = observed.get(key);
    if (!actual) issues.push(`no-reviewed-observation:${key}`);
    else if (!Object.keys(ref).every((key) => ref[key] === actual.reference[key])) {
        issues.push(`observation-mismatch:${key}`);
    }
    return actual ?? null;
}

function sourceBindings(sources, read) {
    return new Map([...keyed(sources, "sources")].map(([sourceId, source]) => {
        shape(source, ["id", "workId", "version", "origin", "path"], "source");
        text(source.version, "source.version");
        text(source.origin, "source.origin");
        id(source.workId, "source.workId");
        const { bytes, sha256, error } = read(source.path);
        return [sourceId, {
            ...source,
            sha256: sha256 ?? null,
            error: error ?? (!bytes?.length ? "empty-source" : null),
        }];
    }));
}

function assertionsOf(items, draft, sources, observed, markers) {
    const assertions = new Map();
    for (const [id, assertion] of keyed(items, "assertions")) {
        const { kind, author, span, sources: links, evidence, review } = assertion;
        shape(
            assertion,
            ["id", "kind", "author", "span", "sources", "evidence", "review"],
            "assertion",
        );
        text(author, "assertion.author");
        const issues = [];
        const prose = passage(span, draft, issues);
        const citations = markersIn(span, markers).map((match) => match[1]);
        const linked = list(links, "assertion.sources").map((link) => {
            shape(link, ["sourceId", "locator"], "source link");
            check(typeof link.sourceId === "string", "Invalid source link ID");
            text(link.locator, "source locator");
            const source = sources.get(link.sourceId);
            if (!source || source.error) issues.push(`unavailable-source:${link.sourceId}`);
            return { link, source: source ?? null };
        });
        for (const workId of new Set(citations)) {
            if (!linked.some(({ source }) => source?.workId === workId && !source.error)) {
                issues.push(`unbound-citation:${workId}`);
            }
        }
        let observations = [];
        switch (kind) {
            case "literature":
                check(evidence === null, "Literature evidence belongs in source links");
                if (!linked.length || !citations.length) issues.push("missing-literature-support");
                break;
            case "result":
                observations = list(evidence, "result observations").map((ref) =>
                    verifyObservation(ref, observed, issues)
                );
                if (!observations.length) issues.push("missing-observation");
                break;
            case "derivation":
                shape(evidence, ["assumptions", "steps"], "derivation evidence");
                for (const field of ["assumptions", "steps"]) {
                    const entries = list(evidence[field], `derivation ${field}`);
                    if (!entries.length) issues.push(`missing-${field}`);
                    for (const entry of entries) text(entry, `derivation ${field}`);
                }
                break;
            case "limitation":
                text(evidence, "explicit limitation rationale");
                break;
            default:
                check(false, "Unknown assertion kind");
        }
        const dependency = { id, kind, author, prose, linked, evidence, observations };
        const status = verifyReview(review, dependency, ["support"], issues, author);
        assertions.set(id, {
            id,
            kind,
            ...status,
            sources: linked,
            observations: observations.filter(Boolean),
        });
    }
    return assertions;
}

function assertionLinks(values, span, itemIndex, assertions, issues) {
    return ids(values, "assertion links").map((id) => {
        const claim = assertions.get(id);
        if (!claim?.current || !includesSpan(span, itemIndex.get(id).span)) {
            issues.push(`unverified-assertion-link:${id}`);
        }
        return claim
            ? { id, digest: claim.reviewDigest, review: itemIndex.get(id).review }
            : { id };
    });
}

function outline(items, draft, contract, variants, itemIndex, assertions) {
    const records = keyed(items, "structure");
    for (const id of records.keys()) {
        check(Object.hasOwn(sections, id), "Unknown structure obligation");
    }
    if (!contract) return [];
    const plan = contract.structure;
    const contexts = {
        "general-problem": plan.generalProblem,
        "prior-work-and-gap": null,
        hypotheses: [contract.mode, contract.hypotheses],
        "formal-statement": [plan.formalStatement, plan.symbols],
        "mathematical-framework": [plan.mathematicalFramework, plan.symbols],
        "worked-example": [plan.workedExample, plan.symbols],
        "evaluation-protocol": [contract.measures, contract.variants, contract.acceptanceCriteria],
        "applied-scenario": [plan.appliedScenario, contract.variants],
        "variant-comparison": [variants, contract.mode, contract.hypotheses],
        "uncertainty-and-limits": null,
    };
    return Object.entries(sections).map(([id, requirement]) => {
        const entry = records.get(id);
        if (!entry) return { id, requirement, current: false, issues: ["missing-obligation"] };
        shape(entry, ["id", "span", "assertionIds", "review"], "structure obligation");
        const issues = [];
        const prose = passage(entry.span, draft, issues);
        const lines = prose.trim().split(/\r?\n/);
        if (
            lines.every((line) => !line.trim() || /^\s*#/.test(line))
            || (lines.length === 2 && /^\s*(?:=+|-+)\s*$/.test(lines[1]))
        ) {
            issues.push("heading-only");
        }
        const links = assertionLinks(entry.assertionIds, entry.span, itemIndex, assertions, issues);
        const bound = entry.assertionIds.map((id) => assertions.get(id));
        const kind = {
            "prior-work-and-gap": "literature",
            "worked-example": "derivation",
            "uncertainty-and-limits": "limitation",
        }[id];
        if (kind && !bound.some((claim) => claim?.kind === kind)) {
            issues.push(`missing-${kind}-link`);
        }
        if (id === "variant-comparison") {
            const reported = new Set(
                bound.flatMap((claim) =>
                    claim?.observations.map(({ reference }) => reference.variantId) ?? []
                ),
            );
            for (const variant of variants) {
                if (
                    variant.status === "unrecorded"
                    || (variant.status === "completed" && !reported.has(variant.id))
                ) {
                    issues.push(`missing-variant-comparison:${variant.id}`);
                }
            }
        }
        return {
            id,
            requirement,
            ...verifyReview(entry.review, { id, prose, links, context: contexts[id] }, [
                "obligation",
            ], issues),
        };
    });
}

function verifySeries(figureId, series, axes, assets, observed) {
    const rows = [];
    for (const [id, entry] of keyed(series, "series")) {
        shape(entry, ["id", "label", "points", "review"], "series");
        text(entry.label, "series label");
        const issues = [];
        const points = list(entry.points, "series points", 1).map((point) => {
            shape(point, ["x", "y", "interval"], "series point");
            const bind = (ref, unit, axis) => {
                const observation = verifyObservation(ref, observed, issues);
                if (ref.unit !== unit || (observation && observation.reference.unit !== unit)) {
                    issues.push(`axis-unit-mismatch:${axis}`);
                }
                return observation;
            };
            const y = bind(point.y, axes.y.unit, "y");
            const sameVariant = (variantId, component) => {
                if (variantId !== point.y.variantId) {
                    issues.push(`point-context-mismatch:${component}`);
                }
            };
            let x = point.x;
            if (axes.x.unit === null) {
                text(x, "categorical x variant ID");
                sameVariant(x, "x");
            } else {
                x = bind(point.x, axes.x.unit, "x");
                sameVariant(point.x.variantId, "x");
            }
            let interval = null;
            if (point.interval !== null) {
                shape(point.interval, ["low", "high"], "uncertainty interval");
                const { low, high } = point.interval;
                interval = [bind(low, axes.y.unit, "y"), bind(high, axes.y.unit, "y")];
                sameVariant(low.variantId, "interval-low");
                sameVariant(high.variantId, "interval-high");
                if (!(low.value <= point.y.value && point.y.value <= high.value)) {
                    issues.push("invalid-uncertainty-interval");
                }
            }
            return { point, x, y, interval };
        });
        if (assets.some(({ sha256 }) => !sha256)) issues.push("unverified-figure-bytes");
        const dependency = { figureId, id, label: entry.label, axes, assets, points };
        rows.push({ id, ...verifyReview(entry.review, dependency, ["data"], issues) });
    }
    return rows;
}

function diagram(data, issues) {
    shape(data, ["nodes", "links"], "diagram");
    const nodes = keyed(data.nodes, "diagram nodes");
    if (!nodes.size || !data.links?.length) issues.push("missing-diagram-nodes-or-links");
    for (const node of nodes.values()) {
        shape(node, ["id", "definition"], "diagram node");
        text(node.definition, "node definition");
    }
    for (const link of keyed(data.links, "diagram links").values()) {
        shape(link, ["id", "from", "to", "relationship"], "diagram link");
        text(link.relationship, "relationship");
        if (!nodes.has(link.from) || !nodes.has(link.to)) {
            issues.push(`unknown-link-endpoint:${link.id}`);
        }
    }
}

function figuresOf(items, draft, read, observed, itemIndex, assertions, markers) {
    return [...keyed(items, "figures")].map(([id, item]) => {
        shape(item, [
            "id",
            "kind",
            "editable",
            "rendered",
            "caption",
            "assertionIds",
            "data",
            "review",
        ], "figure");
        const issues = [];
        const caption = passage(item.caption, draft, issues);
        if (markersIn(item.caption, markers).map((match) => match[1]).join() !== id) {
            issues.push("missing-or-ambiguous-figure-caption-marker");
        }
        const links = assertionLinks(
            item.assertionIds,
            item.caption,
            itemIndex,
            assertions,
            issues,
        );
        if (!links.length) issues.push("missing-caption-assertions");
        if (
            portablePath(item.editable).toLowerCase() === portablePath(item.rendered).toLowerCase()
        ) {
            issues.push("same-figure-path");
        }
        const assets = [item.editable, item.rendered].map((path) => {
            const { bytes, sha256, error } = read(path);
            if (error || !bytes?.length) issues.push(error ?? `empty-figure-file:${path}`);
            return { path, sha256: bytes?.length ? sha256 : null };
        });
        const series = [];
        let checks = ["text", "visual", "caption"];
        if (item.kind === "plot") {
            shape(item.data, ["x", "y", "series"], "plot data");
            const { x, y } = item.data;
            for (const axis of [x, y]) {
                shape(axis, ["label", "unit"], "plot axis");
                text(axis.label, "axis label");
                if (axis !== x || axis.unit !== null) text(axis.unit, "axis unit");
            }
            // v1 only supports identity transforms: plot the observed numbers as recorded.
            series.push(...verifySeries(id, item.data.series, { x, y }, assets, observed));
            if (!series.length) issues.push("missing-plot-series");
            for (const row of series) if (!row.current) issues.push(`unverified-series:${row.id}`);
            checks.push("numeric", "units", "transforms", "uncertainty", "legend");
        } else {
            check(item.kind === "conceptual", "Unknown figure kind");
            diagram(item.data, issues);
            checks.push("nodes", "relationships", "definitions");
        }
        const dependency = { id, kind: item.kind, caption, links, assets, data: item.data, series };
        return {
            id,
            kind: item.kind,
            assets,
            series,
            ...verifyReview(item.review, dependency, checks, issues),
        };
    });
}

function ratio(numerator, denominator, failingIds, revision) {
    return {
        numerator,
        denominator,
        failingIds,
        revision,
        value: denominator ? numerator / denominator : null,
    };
}

function citationScores(referenceSet, draft, citations, revision) {
    let reference = null;
    let tp = 0;
    let fp = [];
    let fn = [];
    if (referenceSet !== null) {
        shape(referenceSet, ["question", "scope", "workIds", "review"], "reference set");
        const { question, scope } = referenceSet;
        text(question, "reference-set question");
        const issues = [];
        const prose = passage(scope, draft, issues);
        const expected = new Set(list(referenceSet.workIds, "reference works"));
        for (const workId of expected) id(workId, "reference work ID");
        const occurrences = markersIn(scope, citations).map((match) => ({
            workId: match[1],
            offset: match.index - scope.start,
        }));
        const dependency = { question, prose, occurrences, workIds: [...expected].sort() };
        reference = verifyReview(referenceSet.review, dependency, ["reference-set"], issues);
        if (reference.current) {
            const cited = new Set(occurrences.map(({ workId }) => workId));
            tp = [...expected].filter((id) => cited.has(id)).length;
            fp = [...cited].filter((id) => !expected.has(id));
            fn = [...expected].filter((id) => !cited.has(id));
        }
    }
    return {
        reference,
        precision: ratio(tp, tp + fp.length, fp, revision),
        recall: ratio(tp, tp + fn.length, fn, revision),
        f1: ratio(2 * tp, 2 * tp + fp.length + fn.length, [...fp, ...fn], revision),
    };
}

export function quality(study, options) {
    const state = loadStudy(study, options);
    const { directory, contract, result } = state;
    const revision = contract?.revision ?? null;
    const read = readFiles(directory);
    const file = read("draft.md", JSON_LIMIT);
    let draft;
    if (file.bytes?.length) {
        try {
            draft = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.bytes);
        } catch {
            file.error = "invalid-utf8: draft.md";
        }
    }
    const input = read("quality.json", JSON_LIMIT);
    const supplied = Boolean(input.bytes);
    const packet = supplied ? parseJson(input.bytes, "quality.json") : {
        schemaVersion: 1,
        inventory: { requiredFigures: [], review: null },
        assertions: [],
        sources: [],
        structure: [],
        figures: [],
        referenceSet: null,
    };
    shape(packet, [
        "schemaVersion",
        "inventory",
        "assertions",
        "sources",
        "structure",
        "figures",
        "referenceSet",
    ], "quality packet");
    check(packet.schemaVersion === 1, "Unsupported quality schema version");
    shape(packet.inventory, ["requiredFigures", "review"], "inventory");
    const requiredFigures = new Set(ids(packet.inventory.requiredFigures, "required figure IDs"));
    const itemIndex = keyed(packet.assertions, "assertions");
    const observed = observations(state);
    const markers = proseMarkers(draft ?? "");
    const assertions = assertionsOf(
        packet.assertions,
        draft,
        sourceBindings(packet.sources, read),
        observed,
        markers.citations,
    );
    const inventory = verifyReview(
        packet.inventory.review,
        {
            draftDigest: file.sha256 ?? null,
            assertions: packet.assertions.map(({ id, span }) => ({ id, span })),
            requiredFigures: [...requiredFigures],
        },
        ["completeness"],
        draft?.trim() ? [] : ["no-draft"],
    );
    const variants = (contract?.variants ?? []).map(({ id }) => {
        const actual = result?.variants.find((variant) => variant.id === id);
        return actual
            ? {
                id,
                status: actual.status,
                ...(actual.status === "completed"
                    ? { outcomes: actual.outcomes }
                    : { reason: actual.reason }),
            }
            : { id, status: "unrecorded" };
    });
    const structure = outline(packet.structure, draft, contract, variants, itemIndex, assertions);
    const figures = figuresOf(
        packet.figures,
        draft,
        read,
        observed,
        itemIndex,
        assertions,
        markers.figures,
    );
    const approvedSpans = packet.assertions.filter(({ id }) => assertions.get(id).current).map((
        { span },
    ) => span);
    const citationGaps = [
        ...new Set(
            markers.citations.filter((match) =>
                !approvedSpans.some((span) => includesSpan(span, markerSpan(match)))
            ).map((match) => match[1]),
        ),
    ];
    const figureById = keyed(packet.figures, "figures");
    const missingFigures = new Set([...requiredFigures].filter((id) => !figureById.has(id)));
    for (const match of markers.figures) {
        const definition = figureById.get(match[1]);
        if (!definition || !includesSpan(definition.caption, markerSpan(match))) {
            missingFigures.add(match[1]);
        }
    }
    const failed = (items) => items.filter(({ current }) => !current).map(({ id }) => id);
    const missingClaims = failed([...assertions.values()]);
    const missingStructure = failed(structure);
    const missingVariants = variants.filter(({ status }) => status === "unrecorded").map(({ id }) =>
        id
    );
    const series = figures.flatMap((figure) =>
        figure.series.map((row) => ({ ...row, id: `${figure.id}/${row.id}` }))
    );
    const missingSeries = failed(series);
    const blockers = [
        ...(!draft?.trim() ? [file.error ?? "no-draft"] : []),
        ...(!supplied ? [input.error ?? "no-quality-packet"] : []),
        ...(!contract ? ["no-approved-contract"] : []),
        ...(!inventory.current ? ["inventory"] : []),
        ...(!assertions.size ? ["empty-assertion-inventory"] : []),
        ...missingClaims.map((id) => `assertion:${id}`),
        ...missingStructure.map((id) => `structure:${id}`),
        ...missingVariants.map((id) => `variant:${id}`),
        ...citationGaps.map((id) => `citation:${id}`),
        ...new Set([...missingFigures, ...failed(figures)].map((id) => `figure:${id}`)),
    ];
    const score = (total, missing) => ratio(total - missing.length, total, missing, revision);
    return {
        revision,
        draftDigest: file.sha256 ?? null,
        // Draft available = readable, nonempty draft without a review packet. Attempted
        // reviews with any required gap (or no draft) are blocked/partial, never ready.
        status: !blockers.length
            ? "ready-for-human-review"
            : draft?.trim() && input.error === "missing-file: quality.json"
            ? "draft-available"
            : "blocked/partial",
        blockers,
        inventory,
        assertions: [...assertions.values()],
        structure,
        variants,
        variantCounts: Object.fromEntries(["completed", "failed", "not-tested", "unrecorded"].map(
            (status) => [status, variants.filter((variant) => variant.status === status).length],
        )),
        citationGaps,
        figures,
        metrics: {
            claimSupport: inventory.current
                ? score(assertions.size, missingClaims)
                : ratio(null, null, [], revision),
            listedAssertionSupport: score(assertions.size, missingClaims),
            structureCoverage: score(structure.length, missingStructure),
            variantAccounting: score(variants.length, missingVariants),
            citation: citationScores(packet.referenceSet, draft, markers.citations, revision),
            figureFidelity: score(series.length, missingSeries),
        },
    };
}
