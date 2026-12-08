import { join } from "node:path";
import type { ApprovedContract, Contract } from "./contract.ts";
import {
    ARTIFACT_LIMIT,
    BUNDLE_LIMIT,
    matchesDecimalToken,
    parseJson,
    portablePath,
    readBytes,
    requireThat,
    type ResearchSchema,
    schema,
    sha256,
    type SourceNumbers,
} from "./io.ts";

type Artifact = { id: string; path: string; sha256: string };
export type EvidencePointer = { artifactId: string; locator: string };
export type Measurement = EvidencePointer & { measureId: string; value: number; unit: string };
type Outcome = {
    hypothesisId: string;
    status: "supported" | "contradicted" | "inconclusive" | "not-tested";
    reason: string;
};
type Disposition =
    | { id: string; status: "completed"; measurements: Measurement[]; outcomes: Outcome[] }
    | { id: string; status: "failed" | "not-tested"; reason: string };
type RunMetadata = {
    status: "complete";
    executor: string;
    codeArtifactId: string;
    environment: { runtime: string; platform: string; details: string };
    invocation: string[];
    seeds: { id: string; value: number }[];
    deviations: string[];
};
type Run = RunMetadata & {
    inputs: { inputId: string; artifactId: string }[];
    outputArtifactIds: string[];
};
type Review = {
    reviewer: string;
    checks: {
        criterionId: string;
        verdict: "pass";
        reason: string;
        evidence: EvidencePointer[];
    }[];
};

export interface AdmittedResult {
    schemaVersion: 1;
    studyId: string;
    revision: number;
    contractDigest: string;
    run: Run;
    variants: Disposition[];
    artifacts: Artifact[];
    review: Review;
}

const resultSchema: ResearchSchema = schema("invalid-result");
const { list, index } = resultSchema;
const reviewSchema: ResearchSchema = schema("invalid-review");

function isObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateResult(
    value: unknown,
    { contract, digest }: ApprovedContract,
    directory: string,
) {
    resultSchema.check(isObject(value), "Expected a result object");
    const result = value;
    resultSchema.check(
        result.schemaVersion === contract.resultSchemaVersion,
        "Unsupported result schema version",
    );
    checkIdentity(result, contract, digest);
    const run = validateRun(result.run);
    resultSchema.shape(result, [
        "schemaVersion",
        "studyId",
        "revision",
        "contractDigest",
        "run",
        "variants",
        "artifacts",
        "review",
    ], "result");
    const artifactIndex = validateArtifacts(result.artifacts);
    validateInputs(run, contract, artifactIndex);
    const outputs = validateOutputs(run, contract, artifactIndex);
    const artifacts = new Map<string, Buffer>();
    let remaining = BUNDLE_LIMIT;
    for (const artifact of artifactIndex.values()) {
        const bytes = readBytes(
            join(directory, "artifacts"),
            artifact.path,
            Math.min(ARTIFACT_LIMIT, remaining),
        );
        requireThat(
            sha256(bytes) === artifact.sha256,
            "artifact-digest",
            `SHA-256 mismatch: ${artifact.path}`,
        );
        remaining -= bytes.length;
        artifacts.set(artifact.id, bytes);
    }

    const projectEvidence = createEvidenceProjector(artifacts);
    const variants = validateVariants(result.variants, contract, outputs, projectEvidence);
    validateReview(result.review, run.executor, variants, contract, outputs, projectEvidence);
    // Keep the original validated fields for digesting and persistence.
    return { result: result as unknown as AdmittedResult, artifacts };
}

function checkIdentity(result: Record<string, unknown>, contract: Contract, digest: string) {
    resultSchema.id(result.studyId, "result.studyId");
    resultSchema.integer(result.revision, "result.revision");
    resultSchema.hash(result.contractDigest, "result.contractDigest");
    requireThat(
        result.studyId === contract.studyId,
        "wrong-contract",
        "Bundle belongs to a different study",
    );
    requireThat(
        result.revision >= contract.revision,
        "stale-contract",
        "Bundle revision is no longer current",
    );
    requireThat(
        result.revision === contract.revision && result.contractDigest === digest,
        "wrong-contract",
        "Bundle does not match the approved contract revision and digest",
    );
}

function validateRun(run: unknown) {
    if (isObject(run) && (run.status === "failed" || run.status === "interrupted")) {
        resultSchema.text(run.reason, "run.reason");
        requireThat(false, `${run.status}-run`, run.reason);
    }
    resultSchema.shape(run, [
        "status",
        "executor",
        "codeArtifactId",
        "outputArtifactIds",
        "environment",
        "invocation",
        "inputs",
        "seeds",
        "deviations",
    ], "run");
    resultSchema.check(run.status === "complete", "Run is not complete");
    resultSchema.text(run.executor, "run.executor");
    resultSchema.id(run.codeArtifactId, "run.codeArtifactId");
    resultSchema.shape(run.environment, ["runtime", "platform", "details"], "run.environment");
    for (const field of ["runtime", "platform", "details"] as const) {
        resultSchema.text(run.environment[field], `environment.${field}`);
    }
    const invocation = list(run.invocation, "run.invocation", 1);
    resultSchema.text(invocation[0], "invocation executable");
    for (const arg of invocation) {
        resultSchema.check(
            typeof arg === "string" && arg.length <= 4000 && !arg.includes("\0"),
            "Invalid invocation argument",
        );
    }
    const seeds = list(run.seeds, "run.seeds").map((seed) => {
        resultSchema.shape(seed, ["id", "value"], "seed");
        resultSchema.id(seed.id, "seed.id");
        resultSchema.integer(seed.value, `seed ${seed.id} value`, 0);
        return { id: seed.id };
    });
    index(seeds, "id", "run.seeds");
    for (const deviation of list(run.deviations, "run.deviations")) {
        resultSchema.text(deviation, "deviation");
    }
    // Input and output artifact links are checked separately against the approved contract.
    return run as RunMetadata & { inputs: unknown; outputArtifactIds: unknown };
}

function validateArtifacts(value: unknown) {
    const paths = new Map<string, { path: string; file: boolean }>();
    const artifacts = list(value, "artifacts", 1).map((artifact) => {
        resultSchema.shape(artifact, ["id", "path", "sha256"], "artifact");
        resultSchema.id(artifact.id, "artifact.id");
        resultSchema.hash(artifact.sha256, `artifact ${artifact.id} sha256`);
        const parts = portablePath(artifact.path).split("/");
        for (let i = 1; i <= parts.length; i++) {
            const path = parts.slice(0, i).join("/");
            const key = path.toLowerCase();
            const file = i === parts.length;
            const prior = paths.get(key);
            requireThat(
                !prior || (!file && !prior.file && prior.path === path),
                "unsafe-path",
                `Conflicting artifact path: ${artifact.path}`,
            );
            paths.set(key, { path, file });
        }
        return artifact as Artifact;
    });
    return index(artifacts, "id", "artifacts");
}

function validateInputs(
    run: ReturnType<typeof validateRun>,
    contract: Contract,
    artifacts: ReadonlyMap<string, Artifact>,
) {
    resultSchema.check(artifacts.has(run.codeArtifactId), "Run code must be a bundled artifact");
    const authorized = new Map(contract.authorizedInputs.map((input) => [input.id, input.sha256]));
    const inputs = list(run.inputs, "run.inputs", authorized.size, authorized.size).map((input) => {
        resultSchema.shape(input, ["inputId", "artifactId"], "used input");
        const expected = typeof input.inputId === "string" && authorized.get(input.inputId);
        resultSchema.check(
            expected && typeof input.artifactId === "string"
                && artifacts.get(input.artifactId)?.sha256 === expected,
            "Run input must match the approved input digest and a bundled artifact",
        );
        return input as Run["inputs"][number];
    });
    index(inputs, "inputId", "run.inputs");
}

function validateOutputs(
    run: ReturnType<typeof validateRun>,
    contract: Contract,
    artifacts: ReadonlyMap<string, Artifact>,
) {
    resultSchema.references(run.outputArtifactIds, artifacts, "run.outputArtifactIds");
    const excludedHashes = new Set(contract.authorizedInputs.map(({ sha256 }) => sha256));
    excludedHashes.add(artifacts.get(run.codeArtifactId)!.sha256);
    for (const id of run.outputArtifactIds) {
        resultSchema.check(
            !excludedHashes.has(artifacts.get(id)!.sha256),
            `Run output ${id} must not be code or an approved input, including byte-identical copies`,
        );
    }
    return new Set(run.outputArtifactIds);
}

type NestedNumberTokens = { [key: string]: string | NestedNumberTokens };
type Projection =
    | { sha256: string; value?: never; numberTokens?: never }
    | { value: unknown; numberTokens?: string | NestedNumberTokens; sha256?: never };

// Project pointers against hash-verified artifact bytes, as returned by validateResult.
export function createEvidenceProjector(artifacts: ReadonlyMap<string, Buffer>) {
    const documents = new Map<string, unknown>();
    const hashes = new Map<string, string>();
    const sourceNumbers: SourceNumbers = new WeakMap();
    function nestedNumberTokens(node: unknown): NestedNumberTokens | undefined {
        if (node === null || typeof node !== "object") return undefined;
        const source = sourceNumbers.get(node);
        const entries: [string, string | NestedNumberTokens][] = [];
        for (const key of Object.keys(node)) {
            const token = source?.get(key)
                ?? nestedNumberTokens((node as Record<string, unknown>)[key]);
            if (token !== undefined) entries.push([key, token]);
        }
        return entries.length ? Object.fromEntries(entries) : undefined;
    }
    return (
        { artifactId, locator }: { artifactId: unknown; locator: unknown },
        validation: ResearchSchema = reviewSchema,
        allowWholeFile = true,
    ): Projection => {
        const bytes = typeof artifactId === "string" ? artifacts.get(artifactId) : undefined;
        validation.check(
            bytes && typeof artifactId === "string",
            "Evidence references an unknown artifact",
        );
        validation.check(
            typeof locator === "string" && locator.length <= 1024,
            "Invalid evidence locator",
        );
        if (locator === "" && allowWholeFile) {
            const digest = hashes.get(artifactId) ?? sha256(bytes);
            hashes.set(artifactId, digest);
            return { sha256: digest };
        }
        validation.check(
            locator.startsWith("/") && !/~(?![01])/u.test(locator),
            "Evidence locator must be a JSON Pointer",
        );
        if (!documents.has(artifactId)) {
            documents.set(
                artifactId,
                parseJson(bytes, `artifact ${artifactId}`, sourceNumbers),
            );
        }
        let node = documents.get(artifactId);
        let numberToken: string | undefined;
        for (const part of locator.slice(1).split("/")) {
            const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
            validation.check(
                node !== null && typeof node === "object" && Object.hasOwn(node, key)
                    && (!Array.isArray(node) || /^(0|[1-9]\d*)$/.test(key)),
                `Evidence locator does not exist: ${artifactId} ${locator}`,
            );
            numberToken = sourceNumbers.get(node)?.get(key);
            node = (node as Record<string, unknown>)[key];
        }
        const numberTokens = numberToken ?? nestedNumberTokens(node);
        return numberTokens === undefined ? { value: node } : { value: node, numberTokens };
    };
}

function validateVariants(
    value: unknown,
    contract: Contract,
    outputs: ReadonlySet<string>,
    projectEvidence: ReturnType<typeof createEvidenceProjector>,
): Disposition[] {
    const planned = new Map(contract.variants.map((variant) => [variant.id, variant]));
    const units = new Map(contract.measures.map((measure) => [measure.id, measure.unit]));
    const variants = list(value, "result.variants", planned.size, planned.size).map((variant) => {
        const done = isObject(variant) && variant.status === "completed";
        resultSchema.shape(
            variant,
            done ? ["id", "status", "measurements", "outcomes"] : ["id", "status", "reason"],
            "variant disposition",
        );
        const plan = typeof variant.id === "string" && planned.get(variant.id);
        resultSchema.check(plan, "Result includes an unapproved variant");
        if (!done) {
            resultSchema.check(
                variant.status === "failed" || variant.status === "not-tested",
                "Invalid variant status",
            );
            resultSchema.text(variant.reason, "variant disposition reason");
            return variant as Disposition;
        }
        const expected = plan.measureIds;
        const measurements = list(
            variant.measurements,
            `variant ${variant.id} measurements`,
            expected.length,
            expected.length,
        ).map((measurement) => {
            resultSchema.shape(
                measurement,
                ["measureId", "value", "unit", "artifactId", "locator"],
                "measurement",
            );
            resultSchema.check(
                typeof measurement.measureId === "string"
                    && expected.includes(measurement.measureId)
                    && measurement.unit === units.get(measurement.measureId),
                `Unknown measure or wrong unit in ${variant.id}`,
            );
            resultSchema.check(
                typeof measurement.artifactId === "string" && outputs.has(measurement.artifactId),
                `Measurement must reference a declared output in ${variant.id}/${measurement.measureId}`,
            );
            const { value, numberTokens } = projectEvidence(measurement, resultSchema, false);
            resultSchema.check(
                typeof value === "number" && value === measurement.value
                    && matchesDecimalToken(
                        typeof numberTokens === "string" ? numberTokens : String(value),
                        value,
                    ),
                `Measurement does not match artifact bytes in ${variant.id}/${measurement.measureId}`,
            );
            return measurement as Measurement;
        });
        index(measurements, "measureId", "measurements");
        const applicable = new Set(
            contract.hypotheses.filter((hypothesis) => hypothesis.variantIds.includes(plan.id))
                .map((hypothesis) => hypothesis.id),
        );
        const outcomes = list(variant.outcomes, "outcomes", applicable.size, applicable.size).map(
            (outcome) => {
                resultSchema.shape(outcome, ["hypothesisId", "status", "reason"], "outcome");
                resultSchema.check(
                    typeof outcome.hypothesisId === "string"
                        && applicable.has(outcome.hypothesisId),
                    "Outcome references a non-applicable hypothesis",
                );
                resultSchema.check(
                    typeof outcome.status === "string"
                        && ["supported", "contradicted", "inconclusive", "not-tested"].includes(
                            outcome.status,
                        ),
                    "Invalid hypothesis outcome",
                );
                resultSchema.text(outcome.reason, "outcome.reason");
                return outcome as Outcome;
            },
        );
        index(outcomes, "hypothesisId", "outcomes");
        return variant as Disposition;
    });
    index(variants, "id", "variant dispositions");
    return variants;
}

function evidenceKey({ artifactId, locator }: { artifactId: unknown; locator: unknown }) {
    return JSON.stringify([artifactId, locator]);
}

function validateReview(
    review: unknown,
    executor: string,
    variants: Disposition[],
    contract: Contract,
    outputs: ReadonlySet<string>,
    projectEvidence: ReturnType<typeof createEvidenceProjector>,
) {
    reviewSchema.shape(review, ["reviewer", "checks"], "review");
    reviewSchema.text(review.reviewer, "review.reviewer");
    reviewSchema.check(
        review.reviewer.trim().toLowerCase() !== executor.trim().toLowerCase(),
        "Reviewer and executor must be distinct according to the packet",
    );
    const criteria = new Map(
        contract.acceptanceCriteria.map((criterion) => [criterion.id, criterion]),
    );
    const completed = variants.filter((variant) => variant.status === "completed");
    const coverage = new Map(completed.map(({ id }) => [id, new Set<string>()]));
    const checks = reviewSchema.list(review.checks, "review.checks", criteria.size, criteria.size)
        .map((entry) => {
            reviewSchema.shape(
                entry,
                ["criterionId", "verdict", "reason", "evidence"],
                "review check",
            );
            const criterion = typeof entry.criterionId === "string"
                && criteria.get(entry.criterionId);
            reviewSchema.check(criterion, "Review references an unapproved criterion");
            reviewSchema.text(entry.reason, "check.reason");
            reviewSchema.check(
                entry.verdict === "pass",
                `Criterion ${entry.criterionId} did not pass: ${entry.reason}`,
            );
            const pointers = new Set();
            const outputRecords: unknown[] = [];
            for (const evidence of reviewSchema.list(entry.evidence, "check.evidence", 1)) {
                reviewSchema.shape(evidence, ["artifactId", "locator"], "criterion evidence");
                const { value } = projectEvidence(evidence);
                pointers.add(evidenceKey(evidence));
                if (typeof evidence.artifactId === "string" && outputs.has(evidence.artifactId)) {
                    outputRecords.push(value);
                }
            }
            for (const variant of variants) {
                if (!criterion.variantIds.includes(variant.id)) continue;
                if (variant.status !== "completed") {
                    reviewSchema.check(
                        outputRecords.some((record) =>
                            isObject(record) && record.id === variant.id
                            && record.status === variant.status
                            && record.reason === variant.reason
                        ),
                        `Criterion ${criterion.id} lacks matching output disposition for ${variant.id}`,
                    );
                    continue;
                }
                const matches = variant.measurements.map(evidenceKey).filter((key) =>
                    pointers.has(key)
                );
                reviewSchema.check(
                    matches.length,
                    `Criterion ${criterion.id} lacks evidence for ${variant.id}`,
                );
                for (const key of matches) coverage.get(variant.id)!.add(key);
            }
            return { criterionId: criterion.id };
        });
    reviewSchema.index(checks, "criterionId", "review.checks");
    for (const variant of completed) {
        for (const measurement of variant.measurements) {
            reviewSchema.check(
                coverage.get(variant.id)!.has(evidenceKey(measurement)),
                `No applicable review evidence for ${variant.id}/${measurement.measureId}`,
            );
        }
    }
}
