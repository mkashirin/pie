import { schema } from "./io.mjs";

const { check, shape, list, text, id, hash, integer, index, references } = schema(
    "invalid-contract",
);

export function validateContract(contract) {
    shape(contract, [
        "schemaVersion",
        "studyId",
        "revision",
        "parentDigest",
        "mode",
        "approval",
        "structure",
        "hypotheses",
        "measures",
        "variants",
        "authorizedInputs",
        "acceptanceCriteria",
        "resourceLimits",
        "resultSchemaVersion",
    ], "contract");
    const { studyId, revision, parentDigest, mode, approval, structure, resourceLimits } = contract;
    check(
        contract.schemaVersion === 1 && contract.resultSchemaVersion === 1,
        "Unsupported schema version",
    );
    id(studyId, "studyId");
    integer(revision, "revision");
    if (revision === 1) check(parentDigest === null, "Initial parentDigest must be null");
    else hash(parentDigest, "parentDigest");
    check(["confirmatory", "exploratory"].includes(mode), "Invalid study mode");
    shape(approval, ["by", "reason"], "approval");
    text(approval.by, "approval.by");
    text(approval.reason, "approval.reason");
    validateStructure(structure);

    const measures = list(contract.measures, "measures", 1);
    for (const measure of measures) {
        shape(measure, ["id", "description", "unit"], "measure");
        id(measure.id, "measure.id");
        text(measure.description, `measure ${measure.id} description`);
        text(measure.unit, `measure ${measure.id} unit`);
        check(
            measure.unit === measure.unit.trim(),
            `measure ${measure.id} unit must not have surrounding spaces`,
        );
    }
    const measureIndex = index(measures, "id", "measures");
    const variants = list(contract.variants, "variants", 1);
    for (const variant of variants) {
        shape(variant, ["id", "scenario", "measureIds"], "variant");
        id(variant.id, "variant.id");
        text(variant.scenario, `variant ${variant.id} scenario`);
        references(variant.measureIds, measureIndex, `variant ${variant.id} measureIds`);
    }
    const variantIndex = index(variants, "id", "variants");
    const hypotheses = list(contract.hypotheses, "hypotheses", 1);
    for (const hypothesis of hypotheses) {
        shape(hypothesis, [
            "id",
            "rationale",
            "expectedOutcome",
            "measureId",
            "comparator",
            "assumptions",
            "variantIds",
            "decisionRule",
            "countsAgainst",
        ], "hypothesis");
        id(hypothesis.id, "hypothesis.id");
        for (
            const field of [
                "rationale",
                "expectedOutcome",
                "comparator",
                "decisionRule",
                "countsAgainst",
            ]
        ) {
            text(hypothesis[field], `hypothesis ${hypothesis.id} ${field}`);
        }
        for (const assumption of list(hypothesis.assumptions, "assumptions", 1)) {
            text(assumption, "hypothesis assumption");
        }
        references(hypothesis.variantIds, variantIndex, `hypothesis ${hypothesis.id} variantIds`);
        for (const variantId of hypothesis.variantIds) {
            check(
                variantIndex.get(variantId).measureIds.includes(hypothesis.measureId),
                `hypothesis ${hypothesis.id} measureId is not observed in variant ${variantId}`,
            );
        }
    }
    index(hypotheses, "id", "hypotheses");
    for (const variant of variants) {
        check(
            hypotheses.some(({ variantIds }) => variantIds.includes(variant.id)),
            `variant ${variant.id} has no hypothesis`,
        );
    }

    const inputs = list(contract.authorizedInputs, "authorizedInputs");
    for (const input of inputs) {
        shape(input, ["id", "description", "sha256"], "authorized input");
        id(input.id, "input.id");
        text(input.description, `input ${input.id} description`);
        hash(input.sha256, `input ${input.id} sha256`);
    }
    index(inputs, "id", "authorizedInputs");
    const criteria = list(contract.acceptanceCriteria, "acceptanceCriteria", 1);
    for (const criterion of criteria) {
        shape(criterion, ["id", "requirement", "variantIds"], "acceptance criterion");
        id(criterion.id, "criterion.id");
        text(criterion.requirement, `criterion ${criterion.id} requirement`);
        references(criterion.variantIds, variantIndex, `criterion ${criterion.id} variantIds`);
    }
    index(criteria, "id", "acceptanceCriteria");
    for (const variant of variants) {
        check(
            criteria.some(({ variantIds }) => variantIds.includes(variant.id)),
            `variant ${variant.id} has no acceptance criterion`,
        );
    }
    shape(resourceLimits, ["maxSeconds", "maxRuns"], "resourceLimits");
    integer(resourceLimits.maxSeconds, "resourceLimits.maxSeconds");
    integer(resourceLimits.maxRuns, "resourceLimits.maxRuns");
    return contract;
}

function validateStructure(structure) {
    const steps = [
        "generalProblem",
        "formalStatement",
        "mathematicalFramework",
        "workedExample",
        "appliedScenario",
    ];
    shape(structure, ["symbols", ...steps], "structure");
    const symbols = list(structure.symbols, "structure.symbols");
    for (const definition of symbols) {
        shape(definition, ["symbol", "definition"], "symbol definition");
        text(definition.symbol, "symbol");
        text(definition.definition, "symbol definition");
    }
    const known = index(symbols, "symbol", "symbols");
    for (const step of steps) {
        const worked = step === "workedExample";
        shape(
            structure[step],
            worked ? ["text", "uses", "assumptionsCheck"] : ["text", "uses"],
            step,
        );
        const part = structure[step];
        text(part.text, `${step}.text`);
        list(part.uses, `${step}.uses`);
        if (part.uses.length) references(part.uses, known, `${step}.uses: undefined symbol`);
        if (worked) text(part.assumptionsCheck, "workedExample.assumptionsCheck");
    }
}
