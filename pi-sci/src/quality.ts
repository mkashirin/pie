import { createEvidenceProjector, type Measurement } from "./bundle.ts";
import type { Contract } from "./contract.ts";
import {
    ARTIFACT_LIMIT,
    BUNDLE_LIMIT,
    JSON_LIMIT,
    jsonDigest,
    parseJson,
    portablePath,
    readBytes,
    ResearchLoopError,
    type ResearchSchema,
    schema,
    sha256,
} from "./io.ts";
import { loadStudy } from "./study.ts";

// v1 reads draft.md and quality.json in the study directory (no writes or rendering).
// See the end-to-end fixture in tests/research-loop-quality.test.mjs. Spans are half-open
// UTF-16 offsets into the exact Markdown, with text. Use unescaped [@work-id] and
// [[figure:figure-id]] markers in ordinary prose, outside literal code. This is not a full
// Markdown parser: v1 recognizes top-level fences, indented code lines and backtick spans
// within a paragraph; use plain paragraphs for markers, not nested Markdown or raw HTML.
// The editor inventories material assertions, required figures and unsupported citation syntax.
// A reference-set review covers its question, exact related-work scope and benchmark work IDs.
// A review is null or {by, digest, findings: {check: {verdict, reason}}}. Verdicts are pass,
// fail or contradicted. Report digests identify what to inspect, not what to approve.
// An approval is a declared judgment, not a signature, and never substitutes for bindings.
// The whole-draft claim score requires a current completeness review. Relocate intact
// spans without redoing their local reviews; update the inventory after any draft or span edit.
const qualitySchema: ResearchSchema = schema("invalid-quality");
const { list, index } = qualitySchema;

type Span = { start: number; end: number; text: string };
type Bounds = Pick<Span, "start" | "end">;
type Review = {
    by: string;
    digest: string;
    findings: Record<string, { verdict: "pass" | "fail" | "contradicted"; reason: string }>;
};
type ObservationRef = Measurement & { variantId: string };
type Observation = { reference: ObservationRef; hypotheses: string[]; dependency: string };
type StudyState = ReturnType<typeof loadStudy>;
type VariantSummary =
    | Pick<NonNullable<StudyState["result"]>["variants"][number], "id" | "status">
    | {
        id: string;
        status: "unrecorded";
    };
type FileRead = { bytes?: Buffer; sha256?: string; error?: string };
type Axis = { label: string; unit: string | null };
type FigureAsset = { path: string; sha256: string | null };
type KeyedItem = { id: string } & Record<string, unknown>;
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

function keyed(items: unknown, label: string) {
    const entries = list(items, label).map((item) => {
        const entry = item as Record<string, unknown> | null;
        qualitySchema.id(entry?.id, `${label} ID`);
        return entry as KeyedItem;
    });
    return index(entries, "id", label);
}

function ids(values: unknown, label: string, min = 0) {
    const entries = list(values, label, min).map((value) => {
        qualitySchema.id(value, label);
        return value;
    });
    qualitySchema.check(new Set(entries).size === entries.length, `${label}: duplicate ID`);
    return entries;
}

function readFiles(directory: string) {
    const files = new Map<string, FileRead>();
    let remaining = BUNDLE_LIMIT;
    return (path: string, limit = ARTIFACT_LIMIT): FileRead => {
        const cached = files.get(path);
        if (cached) return cached;
        let file: FileRead;
        try {
            const bytes = readBytes(directory, path, Math.min(remaining, limit));
            remaining -= bytes.length;
            file = { bytes, sha256: sha256(bytes) };
        } catch (error) {
            if (!(error instanceof ResearchLoopError)) throw error;
            file = { error: `${error.code}: ${path}` };
        }
        files.set(path, file);
        return file;
    };
}

function verifyReview(
    review: unknown,
    dependency: unknown,
    required: string[],
    issues: string[],
    author?: string,
) {
    const reviewDigest = jsonDigest(dependency);
    if (review === null) {
        issues.push("missing-review");
    } else {
        qualitySchema.shape(review, ["by", "digest", "findings"], "review");
        qualitySchema.text(review.by, "review.by");
        qualitySchema.hash(review.digest, "review.digest");
        const missing = required.filter((key) => !Object.hasOwn(review.findings ?? {}, key));
        qualitySchema.shape(
            review.findings,
            required.filter((key) => !missing.includes(key)),
            "findings",
        );
        if (review.digest !== reviewDigest) issues.push("stale-review");
        if (author && review.by.trim().toLowerCase() === author.trim().toLowerCase()) {
            issues.push("reviewer-not-independent");
        }
        for (const [key, finding] of Object.entries(review.findings)) {
            qualitySchema.shape(finding, ["verdict", "reason"], `finding ${key}`);
            qualitySchema.text(finding.reason, `finding ${key} reason`);
            qualitySchema.check(
                finding.verdict === "pass" || finding.verdict === "fail"
                    || finding.verdict === "contradicted",
                "Invalid verdict",
            );
            if (finding.verdict !== "pass") issues.push(`${finding.verdict}:${key}`);
        }
        for (const key of missing) issues.push(`missing-finding:${key}`);
    }
    return { current: issues.length === 0, reviewDigest, issues, review: review as Review | null };
}

function passage(span: unknown, draft: string | undefined, issues: string[]): Span {
    qualitySchema.shape(span, ["start", "end", "text"], "passage");
    qualitySchema.integer(span.start, "passage.start", 0);
    qualitySchema.integer(span.end, "passage.end");
    qualitySchema.text(span.text, "passage.text");
    if (
        !draft || span.end > draft.length || span.end <= span.start
        || draft.slice(span.start, span.end) !== span.text
    ) {
        issues.push("stale-passage");
    }
    return span as Span;
}

function includesSpan(outer: Bounds, inner: Bounds) {
    return outer.start <= inner.start && inner.end <= outer.end;
}

function markerSpan(match: RegExpExecArray) {
    return { start: match.index, end: match.index + match[0].length };
}

function markersIn(span: Bounds, markers: RegExpExecArray[]) {
    return markers.filter((match) => includesSpan(span, markerSpan(match)));
}

function escaped(text: string, offset: number) {
    let start = offset;
    while (start > 0 && text[start - 1] === "\\") start--;
    return (offset - start) % 2 !== 0;
}

function maskInlineCode(paragraph: string) {
    const runs = [...paragraph.matchAll(/`+/g)];
    const nextByLength = new Map<number, number>();
    const closing: (number | undefined)[] = [];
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

function proseMarkers(draft: string) {
    // Mask literals with equal-length spaces so marker offsets still point into the draft.
    let fence: string | undefined;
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
    const matches = (pattern: RegExp) =>
        [...prose.matchAll(pattern)].filter(({ index }) => !escaped(draft, index));
    return { citations: matches(citationPattern), figures: matches(figurePattern) };
}

// loadStudy verifies measurements and criterion pointers against actual artifact bytes.
// All evidence in a criterion is shared by the variants it covers (including supplemental
// calibration); observations under separate criteria need not share table bytes or a revision.
function observations({ contract, result, artifacts }: StudyState) {
    const observed = new Map<string, Observation>();
    if (!contract || !result) return observed;
    const completed = result.variants.filter((variant) => variant.status === "completed");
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
        )!;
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
        const { scenario } = contract.variants.find(({ id }) => id === variant.id)!;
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

function observationRef(ref: unknown): ObservationRef {
    qualitySchema.shape(
        ref,
        ["variantId", "measureId", "value", "unit", "artifactId", "locator"],
        "observation",
    );
    for (const field of ["variantId", "measureId", "artifactId"] as const) {
        qualitySchema.id(ref[field], field);
    }
    for (const field of ["unit", "locator"] as const) qualitySchema.text(ref[field], field);
    qualitySchema.check(
        typeof ref.value === "number" && Number.isFinite(ref.value),
        "Observation value must be finite",
    );
    return ref as ObservationRef;
}

function verifyObservation(
    ref: ObservationRef,
    observed: ReadonlyMap<string, Observation>,
    issues: string[],
) {
    const key = `${ref.variantId}/${ref.measureId}`;
    const actual = observed.get(key);
    if (!actual) issues.push(`no-reviewed-observation:${key}`);
    else if (
        !(Object.keys(ref) as (keyof ObservationRef)[]).every((key) =>
            ref[key] === actual.reference[key]
        )
    ) {
        issues.push(`observation-mismatch:${key}`);
    }
    return actual ?? null;
}

type SourceBinding = {
    id: string;
    workId: string;
    version: string;
    origin: string;
    path: string;
    sha256: string | null;
    error: string | null;
};

function sourceBindings(sources: unknown, read: ReturnType<typeof readFiles>) {
    return new Map<string, SourceBinding>(
        [...keyed(sources, "sources")].map(([sourceId, source]) => {
            qualitySchema.shape(source, ["id", "workId", "version", "origin", "path"], "source");
            qualitySchema.text(source.version, "source.version");
            qualitySchema.text(source.origin, "source.origin");
            qualitySchema.id(source.workId, "source.workId");
            const path = portablePath(source.path);
            const { bytes, sha256, error } = read(path);
            return [sourceId, {
                id: sourceId,
                workId: source.workId,
                version: source.version,
                origin: source.origin,
                path,
                sha256: sha256 ?? null,
                error: error ?? (!bytes?.length ? "empty-source" : null),
            }];
        }),
    );
}

type AssertionCheck = ReturnType<typeof verifyReview> & {
    id: string;
    kind: "literature" | "result" | "derivation" | "limitation";
    span: Span;
    sources: { link: { sourceId: string; locator: string }; source: SourceBinding | null }[];
    observations: Observation[];
};

function assertionsOf(
    items: unknown,
    draft: string | undefined,
    sources: ReturnType<typeof sourceBindings>,
    observed: ReadonlyMap<string, Observation>,
    markers: RegExpExecArray[],
) {
    const assertions = new Map<string, AssertionCheck>();
    for (const [id, assertion] of keyed(items, "assertions")) {
        qualitySchema.shape(
            assertion,
            ["id", "kind", "author", "span", "sources", "evidence", "review"],
            "assertion",
        );
        const { kind, author, sources: links, evidence, review } = assertion;
        qualitySchema.text(author, "assertion.author");
        const issues: string[] = [];
        const span = passage(assertion.span, draft, issues);
        const citations = markersIn(span, markers).map((match) => match[1]);
        const linked = list(links, "assertion.sources").map((link) => {
            qualitySchema.shape(link, ["sourceId", "locator"], "source link");
            qualitySchema.check(typeof link.sourceId === "string", "Invalid source link ID");
            qualitySchema.text(link.locator, "source locator");
            const source = sources.get(link.sourceId);
            if (!source || source.error) issues.push(`unavailable-source:${link.sourceId}`);
            return {
                link: { sourceId: link.sourceId, locator: link.locator },
                source: source ?? null,
            };
        });
        for (const workId of new Set(citations)) {
            if (!linked.some(({ source }) => source?.workId === workId && !source.error)) {
                issues.push(`unbound-citation:${workId}`);
            }
        }
        let observations: (Observation | null)[] = [];
        switch (kind) {
            case "literature":
                qualitySchema.check(
                    evidence === null,
                    "Literature evidence belongs in source links",
                );
                if (!linked.length || !citations.length) issues.push("missing-literature-support");
                break;
            case "result":
                observations = list(evidence, "result observations").map((ref) =>
                    verifyObservation(observationRef(ref), observed, issues)
                );
                if (!observations.length) issues.push("missing-observation");
                break;
            case "derivation":
                qualitySchema.shape(evidence, ["assumptions", "steps"], "derivation evidence");
                for (const field of ["assumptions", "steps"] as const) {
                    const entries = list(evidence[field], `derivation ${field}`);
                    if (!entries.length) issues.push(`missing-${field}`);
                    for (const entry of entries) qualitySchema.text(entry, `derivation ${field}`);
                }
                break;
            case "limitation":
                qualitySchema.text(evidence, "explicit limitation rationale");
                break;
            default:
                qualitySchema.check(false, "Unknown assertion kind");
        }
        const dependency = { id, kind, author, prose: span.text, linked, evidence, observations };
        const status = verifyReview(review, dependency, ["support"], issues, author);
        assertions.set(id, {
            id,
            kind,
            span,
            ...status,
            sources: linked,
            observations: observations.filter((entry) => entry !== null),
        });
    }
    return assertions;
}

function assertionLinks(
    values: unknown,
    span: Span,
    assertions: ReadonlyMap<string, AssertionCheck>,
    issues: string[],
) {
    return ids(values, "assertion links").map((id) => {
        const claim = assertions.get(id);
        if (!claim?.current || !includesSpan(span, claim.span)) {
            issues.push(`unverified-assertion-link:${id}`);
        }
        return claim ? { id, digest: claim.reviewDigest, review: claim.review } : { id };
    });
}

function outline(
    items: unknown,
    draft: string | undefined,
    contract: Contract | null,
    variants: VariantSummary[],
    assertions: ReadonlyMap<string, AssertionCheck>,
) {
    const records = keyed(items, "structure");
    for (const id of records.keys()) {
        qualitySchema.check(Object.hasOwn(sections, id), "Unknown structure obligation");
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
    return (Object.keys(sections) as (keyof typeof sections)[]).map((id) => {
        const requirement = sections[id];
        const entry = records.get(id);
        if (!entry) return { id, requirement, current: false, issues: ["missing-obligation"] };
        qualitySchema.shape(
            entry,
            ["id", "span", "assertionIds", "review"],
            "structure obligation",
        );
        const issues: string[] = [];
        const span = passage(entry.span, draft, issues);
        const lines = span.text.trim().split(/\r?\n/);
        if (
            lines.every((line) => !line.trim() || /^\s*#/.test(line))
            || (lines.length === 2 && /^\s*(?:=+|-+)\s*$/.test(lines[1]))
        ) {
            issues.push("heading-only");
        }
        const links = assertionLinks(entry.assertionIds, span, assertions, issues);
        const bound = links.map(({ id }) => assertions.get(id));
        const requiredKinds: Partial<Record<keyof typeof sections, AssertionCheck["kind"]>> = {
            "prior-work-and-gap": "literature",
            "worked-example": "derivation",
            "uncertainty-and-limits": "limitation",
        };
        const kind = requiredKinds[id];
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
            ...verifyReview(entry.review, { id, prose: span.text, links, context: contexts[id] }, [
                "obligation",
            ], issues),
        };
    });
}

function verifySeries(
    figureId: string,
    series: unknown,
    axes: { x: Axis; y: Axis },
    assets: FigureAsset[],
    observed: ReadonlyMap<string, Observation>,
) {
    return [...keyed(series, "series")].map(([id, entry]) => {
        qualitySchema.shape(entry, ["id", "label", "points", "review"], "series");
        qualitySchema.text(entry.label, "series label");
        const issues: string[] = [];
        const points = list(entry.points, "series points", 1).map((point) => {
            qualitySchema.shape(point, ["x", "y", "interval"], "series point");
            const bind = (ref: ObservationRef, unit: string | null, axis: "x" | "y") => {
                const observation = verifyObservation(ref, observed, issues);
                if (ref.unit !== unit || (observation && observation.reference.unit !== unit)) {
                    issues.push(`axis-unit-mismatch:${axis}`);
                }
                return observation;
            };
            const yRef = observationRef(point.y);
            const y = bind(yRef, axes.y.unit, "y");
            const sameVariant = (variantId: string, component: string) => {
                if (variantId !== yRef.variantId) {
                    issues.push(`point-context-mismatch:${component}`);
                }
            };
            let x: string | Observation | null;
            if (axes.x.unit === null) {
                qualitySchema.text(point.x, "categorical x variant ID");
                x = point.x;
                sameVariant(x, "x");
            } else {
                const xRef = observationRef(point.x);
                x = bind(xRef, axes.x.unit, "x");
                sameVariant(xRef.variantId, "x");
            }
            let interval = null;
            if (point.interval !== null) {
                qualitySchema.shape(point.interval, ["low", "high"], "uncertainty interval");
                const low = observationRef(point.interval.low);
                const high = observationRef(point.interval.high);
                interval = [bind(low, axes.y.unit, "y"), bind(high, axes.y.unit, "y")];
                sameVariant(low.variantId, "interval-low");
                sameVariant(high.variantId, "interval-high");
                if (!(low.value <= yRef.value && yRef.value <= high.value)) {
                    issues.push("invalid-uncertainty-interval");
                }
            }
            return { point, x, y, interval };
        });
        if (assets.some(({ sha256 }) => !sha256)) issues.push("unverified-figure-bytes");
        const dependency = { figureId, id, label: entry.label, axes, assets, points };
        return { id, ...verifyReview(entry.review, dependency, ["data"], issues) };
    });
}

function diagram(data: unknown, issues: string[]) {
    qualitySchema.shape(data, ["nodes", "links"], "diagram");
    const nodes = keyed(data.nodes, "diagram nodes");
    if (!nodes.size || !Array.isArray(data.links) || !data.links.length) {
        issues.push("missing-diagram-nodes-or-links");
    }
    for (const node of nodes.values()) {
        qualitySchema.shape(node, ["id", "definition"], "diagram node");
        qualitySchema.text(node.definition, "node definition");
    }
    for (const link of keyed(data.links, "diagram links").values()) {
        qualitySchema.shape(link, ["id", "from", "to", "relationship"], "diagram link");
        qualitySchema.text(link.relationship, "relationship");
        if (
            typeof link.from !== "string" || typeof link.to !== "string"
            || !nodes.has(link.from) || !nodes.has(link.to)
        ) {
            issues.push(`unknown-link-endpoint:${link.id}`);
        }
    }
}

function plotAxis(value: unknown, categorical: boolean): Axis {
    qualitySchema.shape(value, ["label", "unit"], "plot axis");
    qualitySchema.text(value.label, "axis label");
    if (!categorical || value.unit !== null) qualitySchema.text(value.unit, "axis unit");
    return { label: value.label, unit: value.unit };
}

function figuresOf(
    items: unknown,
    draft: string | undefined,
    read: ReturnType<typeof readFiles>,
    observed: ReadonlyMap<string, Observation>,
    assertions: ReadonlyMap<string, AssertionCheck>,
    markers: RegExpExecArray[],
) {
    return [...keyed(items, "figures")].map(([id, item]) => {
        qualitySchema.shape(item, [
            "id",
            "kind",
            "editable",
            "rendered",
            "caption",
            "assertionIds",
            "data",
            "review",
        ], "figure");
        const issues: string[] = [];
        const caption = passage(item.caption, draft, issues);
        if (markersIn(caption, markers).map((match) => match[1]).join() !== id) {
            issues.push("missing-or-ambiguous-figure-caption-marker");
        }
        const links = assertionLinks(item.assertionIds, caption, assertions, issues);
        if (!links.length) issues.push("missing-caption-assertions");
        const editable = portablePath(item.editable);
        const rendered = portablePath(item.rendered);
        if (editable.toLowerCase() === rendered.toLowerCase()) issues.push("same-figure-path");
        const assets = [editable, rendered].map((path): FigureAsset => {
            const { bytes, sha256, error } = read(path);
            if (error || !bytes?.length) issues.push(error ?? `empty-figure-file:${path}`);
            return { path, sha256: bytes?.length ? (sha256 ?? null) : null };
        });
        let series: ReturnType<typeof verifySeries> = [];
        const checks = ["text", "visual", "caption"];
        if (item.kind === "plot") {
            qualitySchema.shape(item.data, ["x", "y", "series"], "plot data");
            const x = plotAxis(item.data.x, true);
            const y = plotAxis(item.data.y, false);
            // v1 only supports identity transforms: plot the observed numbers as recorded.
            series = verifySeries(id, item.data.series, { x, y }, assets, observed);
            if (!series.length) issues.push("missing-plot-series");
            for (const row of series) if (!row.current) issues.push(`unverified-series:${row.id}`);
            checks.push("numeric", "units", "transforms", "uncertainty", "legend");
        } else {
            qualitySchema.check(item.kind === "conceptual", "Unknown figure kind");
            diagram(item.data, issues);
            checks.push("nodes", "relationships", "definitions");
        }
        const dependency = {
            id,
            kind: item.kind,
            caption: caption.text,
            links,
            assets,
            data: item.data,
            series,
        };
        return {
            id,
            kind: item.kind,
            captionSpan: caption,
            assets,
            series,
            ...verifyReview(item.review, dependency, checks, issues),
        };
    });
}

function ratio(
    numerator: number | null,
    denominator: number | null,
    failingIds: string[],
    revision: number | null,
) {
    return {
        numerator,
        denominator,
        failingIds,
        revision,
        value: numerator !== null && denominator ? numerator / denominator : null,
    };
}

function citationScores(
    referenceSet: unknown,
    draft: string | undefined,
    citations: RegExpExecArray[],
    revision: number | null,
) {
    let reference = null;
    let tp = 0;
    let fp: string[] = [];
    let fn: string[] = [];
    if (referenceSet !== null) {
        qualitySchema.shape(
            referenceSet,
            ["question", "scope", "workIds", "review"],
            "reference set",
        );
        const { question } = referenceSet;
        qualitySchema.text(question, "reference-set question");
        const issues: string[] = [];
        const scope = passage(referenceSet.scope, draft, issues);
        const expected = new Set(
            list(referenceSet.workIds, "reference works").map((workId) => {
                qualitySchema.id(workId, "reference work ID");
                return workId;
            }),
        );
        const occurrences = markersIn(scope, citations).map((match) => ({
            workId: match[1],
            offset: match.index - scope.start,
        }));
        const dependency = {
            question,
            prose: scope.text,
            occurrences,
            workIds: [...expected].sort(),
        };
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

export function quality(study: string, options: Parameters<typeof loadStudy>[1]) {
    const state = loadStudy(study, options);
    const { directory, contract, result } = state;
    const revision = contract?.revision ?? null;
    const read = readFiles(directory);
    const file = read("draft.md", JSON_LIMIT);
    let draft: string | undefined;
    if (file.bytes?.length) {
        try {
            draft = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file.bytes);
        } catch {
            file.error = "invalid-utf8: draft.md";
        }
    }
    const input = read("quality.json", JSON_LIMIT);
    const supplied = Boolean(input.bytes);
    const packet = input.bytes ? parseJson(input.bytes, "quality.json") : {
        schemaVersion: 1,
        inventory: { requiredFigures: [], review: null },
        assertions: [],
        sources: [],
        structure: [],
        figures: [],
        referenceSet: null,
    };
    qualitySchema.shape(packet, [
        "schemaVersion",
        "inventory",
        "assertions",
        "sources",
        "structure",
        "figures",
        "referenceSet",
    ], "quality packet");
    qualitySchema.check(packet.schemaVersion === 1, "Unsupported quality schema version");
    qualitySchema.shape(packet.inventory, ["requiredFigures", "review"], "inventory");
    const requiredFigures = new Set(ids(packet.inventory.requiredFigures, "required figure IDs"));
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
            assertions: [...assertions.values()].map(({ id, span }) => ({ id, span })),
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
            : { id, status: "unrecorded" as const };
    });
    const structure = outline(packet.structure, draft, contract, variants, assertions);
    const figures = figuresOf(
        packet.figures,
        draft,
        read,
        observed,
        assertions,
        markers.figures,
    );
    const approvedSpans = [...assertions.values()].filter(({ current }) => current).map((
        { span },
    ) => span);
    const citationGaps = [
        ...new Set(
            markers.citations.filter((match) =>
                !approvedSpans.some((span) => includesSpan(span, markerSpan(match)))
            ).map((match) => match[1]),
        ),
    ];
    const figureById = new Map(figures.map((figure) => [figure.id, figure]));
    const missingFigures = new Set([...requiredFigures].filter((id) => !figureById.has(id)));
    for (const match of markers.figures) {
        const definition = figureById.get(match[1]);
        if (!definition || !includesSpan(definition.captionSpan, markerSpan(match))) {
            missingFigures.add(match[1]);
        }
    }
    const failed = (items: { current: boolean; id: string }[]) =>
        items.filter(({ current }) => !current).map(({ id }) => id);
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
    const score = (total: number, missing: string[]) =>
        ratio(total - missing.length, total, missing, revision);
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
        assertions: [...assertions.values()].map(({ span: _span, ...assertion }) => assertion),
        structure,
        variants,
        variantCounts: Object.fromEntries(["completed", "failed", "not-tested", "unrecorded"].map(
            (status) => [status, variants.filter((variant) => variant.status === status).length],
        )),
        citationGaps,
        figures: figures.map(({ captionSpan: _caption, ...figure }) => figure),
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
