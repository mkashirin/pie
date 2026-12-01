import { join } from "node:path";
import {
    ARTIFACT_LIMIT,
    BUNDLE_LIMIT,
    matchesDecimalToken,
    parseJson,
    portablePath,
    readBytes,
    requireThat,
    schema,
    sha256,
} from "./io.mjs";

const resultSchema = schema("invalid-result");
const { check, shape, list, text, id, hash, integer, index } = resultSchema;
const reviewSchema = schema("invalid-review");

export function validateResult(result, { contract, digest }, directory) {
    check(
        result !== null && typeof result === "object" && !Array.isArray(result),
        "Expected a result object",
    );
    check(
        result.schemaVersion === contract.resultSchemaVersion,
        "Unsupported result schema version",
    );
    checkIdentity(result, contract, digest);
    validateRun(result.run);
    shape(result, [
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
    validateInputs(result.run, contract, artifactIndex);
    const outputs = validateOutputs(result.run, contract, artifactIndex);
    const artifacts = new Map();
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
    validateVariants(result.variants, contract, outputs, projectEvidence);
    validateReview(
        result.review,
        result.run.executor,
        result.variants,
        contract,
        outputs,
        projectEvidence,
    );
    return artifacts;
}

function checkIdentity(result, contract, digest) {
    id(result.studyId, "result.studyId");
    integer(result.revision, "result.revision");
    hash(result.contractDigest, "result.contractDigest");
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

function validateRun(run) {
    if (run?.status === "failed" || run?.status === "interrupted") {
        text(run.reason, "run.reason");
        requireThat(false, `${run.status}-run`, run.reason);
    }
    shape(run, [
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
    check(run.status === "complete", "Run is not complete");
    text(run.executor, "run.executor");
    id(run.codeArtifactId, "run.codeArtifactId");
    shape(run.environment, ["runtime", "platform", "details"], "run.environment");
    for (const field of ["runtime", "platform", "details"]) {
        text(run.environment[field], `environment.${field}`);
    }
    list(run.invocation, "run.invocation", 1);
    text(run.invocation[0], "invocation executable");
    for (const arg of run.invocation) {
        check(
            typeof arg === "string" && arg.length <= 4000 && !arg.includes("\0"),
            "Invalid invocation argument",
        );
    }
    for (const seed of list(run.seeds, "run.seeds")) {
        shape(seed, ["id", "value"], "seed");
        id(seed.id, "seed.id");
        integer(seed.value, `seed ${seed.id} value`, 0);
    }
    index(run.seeds, "id", "run.seeds");
    for (const deviation of list(run.deviations, "run.deviations")) text(deviation, "deviation");
}

function validateArtifacts(value) {
    const artifacts = list(value, "artifacts", 1);
    const paths = new Map();
    for (const artifact of artifacts) {
        shape(artifact, ["id", "path", "sha256"], "artifact");
        id(artifact.id, "artifact.id");
        hash(artifact.sha256, `artifact ${artifact.id} sha256`);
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
    }
    return index(artifacts, "id", "artifacts");
}

function validateInputs(run, contract, artifacts) {
    check(artifacts.has(run.codeArtifactId), "Run code must be a bundled artifact");
    const authorized = new Map(contract.authorizedInputs.map((input) => [input.id, input.sha256]));
    const inputs = list(run.inputs, "run.inputs", authorized.size, authorized.size);
    for (const input of inputs) {
        shape(input, ["inputId", "artifactId"], "used input");
        const expected = authorized.get(input.inputId);
        check(
            expected && artifacts.get(input.artifactId)?.sha256 === expected,
            "Run input must match the approved input digest and a bundled artifact",
        );
    }
    index(inputs, "inputId", "run.inputs");
}

function validateOutputs(run, contract, artifacts) {
    resultSchema.references(run.outputArtifactIds, artifacts, "run.outputArtifactIds");
    const excludedHashes = new Set(contract.authorizedInputs.map(({ sha256 }) => sha256));
    excludedHashes.add(artifacts.get(run.codeArtifactId).sha256);
    for (const id of run.outputArtifactIds) {
        check(
            !excludedHashes.has(artifacts.get(id).sha256),
            `Run output ${id} must not be code or an approved input, including byte-identical copies`,
        );
    }
    return new Set(run.outputArtifactIds);
}

// Project pointers against hash-verified artifact bytes, as returned by validateResult.
export function createEvidenceProjector(artifacts) {
    const documents = new Map();
    const hashes = new Map();
    const sourceNumbers = new WeakMap();
    function nestedNumberTokens(node) {
        if (node === null || typeof node !== "object") return undefined;
        const source = sourceNumbers.get(node);
        const entries = [];
        for (const key of Object.keys(node)) {
            const token = source?.get(key) ?? nestedNumberTokens(node[key]);
            if (token !== undefined) entries.push([key, token]);
        }
        return entries.length ? Object.fromEntries(entries) : undefined;
    }
    return ({ artifactId, locator }, { check } = reviewSchema, allowWholeFile = true) => {
        check(artifacts.has(artifactId), "Evidence references an unknown artifact");
        check(typeof locator === "string" && locator.length <= 1024, "Invalid evidence locator");
        if (locator === "" && allowWholeFile) {
            if (!hashes.has(artifactId)) hashes.set(artifactId, sha256(artifacts.get(artifactId)));
            return { sha256: hashes.get(artifactId) };
        }
        check(
            locator.startsWith("/") && !/~(?![01])/u.test(locator),
            "Evidence locator must be a JSON Pointer",
        );
        if (!documents.has(artifactId)) {
            documents.set(
                artifactId,
                parseJson(artifacts.get(artifactId), `artifact ${artifactId}`, sourceNumbers),
            );
        }
        let node = documents.get(artifactId);
        let numberToken;
        for (const part of locator.slice(1).split("/")) {
            const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
            check(
                node !== null && typeof node === "object" && Object.hasOwn(node, key)
                    && (!Array.isArray(node) || /^(0|[1-9]\d*)$/.test(key)),
                `Evidence locator does not exist: ${artifactId} ${locator}`,
            );
            numberToken = sourceNumbers.get(node)?.get(key);
            node = node[key];
        }
        const numberTokens = numberToken ?? nestedNumberTokens(node);
        return numberTokens === undefined ? { value: node } : { value: node, numberTokens };
    };
}

function validateVariants(value, contract, outputs, projectEvidence) {
    const planned = new Map(contract.variants.map((variant) => [variant.id, variant]));
    const units = new Map(contract.measures.map((measure) => [measure.id, measure.unit]));
    const variants = list(value, "result.variants", planned.size, planned.size);
    for (const variant of variants) {
        const done = variant?.status === "completed";
        shape(
            variant,
            done ? ["id", "status", "measurements", "outcomes"] : ["id", "status", "reason"],
            "variant disposition",
        );
        check(planned.has(variant.id), "Result includes an unapproved variant");
        if (!done) {
            check(["failed", "not-tested"].includes(variant.status), "Invalid variant status");
            text(variant.reason, "variant disposition reason");
            continue;
        }
        const expected = planned.get(variant.id).measureIds;
        const measurements = list(
            variant.measurements,
            `variant ${variant.id} measurements`,
            expected.length,
            expected.length,
        );
        for (const measurement of measurements) {
            shape(
                measurement,
                ["measureId", "value", "unit", "artifactId", "locator"],
                "measurement",
            );
            check(
                expected.includes(measurement.measureId)
                    && measurement.unit === units.get(measurement.measureId),
                `Unknown measure or wrong unit in ${variant.id}`,
            );
            check(
                outputs.has(measurement.artifactId),
                `Measurement must reference a declared output in ${variant.id}/${measurement.measureId}`,
            );
            const { value, numberTokens } = projectEvidence(measurement, resultSchema, false);
            check(
                value === measurement.value
                    && matchesDecimalToken(numberTokens ?? String(value), measurement.value),
                `Measurement does not match artifact bytes in ${variant.id}/${measurement.measureId}`,
            );
        }
        index(measurements, "measureId", "measurements");
        const applicable = new Set(
            contract.hypotheses.filter((hypothesis) => hypothesis.variantIds.includes(variant.id))
                .map((hypothesis) => hypothesis.id),
        );
        const outcomes = list(variant.outcomes, "outcomes", applicable.size, applicable.size);
        for (const outcome of outcomes) {
            shape(outcome, ["hypothesisId", "status", "reason"], "outcome");
            check(
                applicable.has(outcome.hypothesisId),
                "Outcome references a non-applicable hypothesis",
            );
            check(
                ["supported", "contradicted", "inconclusive", "not-tested"].includes(
                    outcome.status,
                ),
                "Invalid hypothesis outcome",
            );
            text(outcome.reason, "outcome.reason");
        }
        index(outcomes, "hypothesisId", "outcomes");
    }
    index(variants, "id", "variant dispositions");
}

function evidenceKey({ artifactId, locator }) {
    return JSON.stringify([artifactId, locator]);
}

function validateReview(review, executor, variants, contract, outputs, projectEvidence) {
    const { check, shape, text, index, list } = reviewSchema;
    shape(review, ["reviewer", "checks"], "review");
    text(review.reviewer, "review.reviewer");
    check(
        review.reviewer.trim().toLowerCase() !== executor.trim().toLowerCase(),
        "Reviewer and executor must be distinct according to the packet",
    );
    const criteria = new Map(
        contract.acceptanceCriteria.map((criterion) => [criterion.id, criterion]),
    );
    const checks = list(review.checks, "review.checks", criteria.size, criteria.size);
    const completed = variants.filter(({ status }) => status === "completed");
    const coverage = new Map(completed.map(({ id }) => [id, new Set()]));
    for (const entry of checks) {
        shape(entry, ["criterionId", "verdict", "reason", "evidence"], "review check");
        const criterion = criteria.get(entry.criterionId);
        check(criterion, "Review references an unapproved criterion");
        text(entry.reason, "check.reason");
        check(
            entry.verdict === "pass",
            `Criterion ${entry.criterionId} did not pass: ${entry.reason}`,
        );
        const pointers = new Set();
        const outputRecords = [];
        for (const evidence of list(entry.evidence, "check.evidence", 1)) {
            shape(evidence, ["artifactId", "locator"], "criterion evidence");
            const { value } = projectEvidence(evidence);
            pointers.add(evidenceKey(evidence));
            if (outputs.has(evidence.artifactId)) outputRecords.push(value);
        }
        for (const variant of variants) {
            if (!criterion.variantIds.includes(variant.id)) continue;
            if (variant.status !== "completed") {
                check(
                    outputRecords.some((record) =>
                        record?.id === variant.id && record.status === variant.status
                        && record.reason === variant.reason
                    ),
                    `Criterion ${criterion.id} lacks matching output disposition for ${variant.id}`,
                );
                continue;
            }
            const matches = variant.measurements.map(evidenceKey).filter((key) =>
                pointers.has(key)
            );
            check(matches.length, `Criterion ${criterion.id} lacks evidence for ${variant.id}`);
            for (const key of matches) coverage.get(variant.id).add(key);
        }
    }
    index(checks, "criterionId", "review.checks");
    for (const variant of completed) {
        for (const measurement of variant.measurements) {
            check(
                coverage.get(variant.id).has(evidenceKey(measurement)),
                `No applicable review evidence for ${variant.id}/${measurement.measureId}`,
            );
        }
    }
}
