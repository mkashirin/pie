import { type ResearchSchema, schema } from "./io.ts";

type StructureStep = { text: string; uses: string[] };
type Measure = { id: string; description: string; unit: string };
type Variant = { id: string; scenario: string; measureIds: string[] };
type Hypothesis = {
    id: string;
    rationale: string;
    expectedOutcome: string;
    measureId: string;
    comparator: string;
    assumptions: string[];
    variantIds: string[];
    decisionRule: string;
    countsAgainst: string;
};
type Criterion = { id: string; requirement: string; variantIds: string[] };

export interface Contract {
    schemaVersion: 1;
    studyId: string;
    revision: number;
    parentDigest: string | null;
    mode: "confirmatory" | "exploratory";
    approval: { by: string; reason: string };
    structure: {
        symbols: { symbol: string; definition: string }[];
        generalProblem: StructureStep;
        formalStatement: StructureStep;
        mathematicalFramework: StructureStep;
        workedExample: StructureStep & { assumptionsCheck: string };
        appliedScenario: StructureStep;
    };
    hypotheses: Hypothesis[];
    measures: Measure[];
    variants: Variant[];
    authorizedInputs: { id: string; description: string; sha256: string }[];
    acceptanceCriteria: Criterion[];
    resourceLimits: { maxSeconds: number; maxRuns: number };
    resultSchemaVersion: 1;
}

export interface ApprovedContract {
    contract: Contract;
    digest: string;
}

const contractSchema: ResearchSchema = schema("invalid-contract");
const { list, index } = contractSchema;

export function validateContract(contract: unknown): Contract {
    contractSchema.shape(contract, [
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
    contractSchema.check(
        contract.schemaVersion === 1 && contract.resultSchemaVersion === 1,
        "Unsupported schema version",
    );
    contractSchema.id(studyId, "studyId");
    contractSchema.integer(revision, "revision");
    if (revision === 1) {
        contractSchema.check(parentDigest === null, "Initial parentDigest must be null");
    } else contractSchema.hash(parentDigest, "parentDigest");
    contractSchema.check(mode === "confirmatory" || mode === "exploratory", "Invalid study mode");
    contractSchema.shape(approval, ["by", "reason"], "approval");
    contractSchema.text(approval.by, "approval.by");
    contractSchema.text(approval.reason, "approval.reason");
    validateStructure(structure);

    const measures = list(contract.measures, "measures", 1).map((measure) => {
        contractSchema.shape(measure, ["id", "description", "unit"], "measure");
        contractSchema.id(measure.id, "measure.id");
        contractSchema.text(measure.description, `measure ${measure.id} description`);
        contractSchema.text(measure.unit, `measure ${measure.id} unit`);
        contractSchema.check(
            measure.unit === measure.unit.trim(),
            `measure ${measure.id} unit must not have surrounding spaces`,
        );
        return measure as Measure;
    });
    const measureIndex = index(measures, "id", "measures");
    const variants = list(contract.variants, "variants", 1).map((variant) => {
        contractSchema.shape(variant, ["id", "scenario", "measureIds"], "variant");
        contractSchema.id(variant.id, "variant.id");
        contractSchema.text(variant.scenario, `variant ${variant.id} scenario`);
        contractSchema.references(
            variant.measureIds,
            measureIndex,
            `variant ${variant.id} measureIds`,
        );
        return variant as Variant;
    });
    const variantIndex = index(variants, "id", "variants");
    const hypotheses = list(contract.hypotheses, "hypotheses", 1).map((hypothesis) => {
        contractSchema.shape(hypothesis, [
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
        contractSchema.id(hypothesis.id, "hypothesis.id");
        for (
            const field of [
                "rationale",
                "expectedOutcome",
                "comparator",
                "decisionRule",
                "countsAgainst",
            ] as const
        ) {
            contractSchema.text(hypothesis[field], `hypothesis ${hypothesis.id} ${field}`);
        }
        for (const assumption of list(hypothesis.assumptions, "assumptions", 1)) {
            contractSchema.text(assumption, "hypothesis assumption");
        }
        contractSchema.references(
            hypothesis.variantIds,
            variantIndex,
            `hypothesis ${hypothesis.id} variantIds`,
        );
        for (const variantId of hypothesis.variantIds) {
            contractSchema.check(
                typeof hypothesis.measureId === "string"
                    && variantIndex.get(variantId)?.measureIds.includes(hypothesis.measureId),
                `hypothesis ${hypothesis.id} measureId is not observed in variant ${variantId}`,
            );
        }
        return hypothesis as Hypothesis;
    });
    index(hypotheses, "id", "hypotheses");
    for (const variant of variants) {
        contractSchema.check(
            hypotheses.some(({ variantIds }) => variantIds.includes(variant.id)),
            `variant ${variant.id} has no hypothesis`,
        );
    }

    const inputs = list(contract.authorizedInputs, "authorizedInputs").map((input) => {
        contractSchema.shape(input, ["id", "description", "sha256"], "authorized input");
        contractSchema.id(input.id, "input.id");
        contractSchema.text(input.description, `input ${input.id} description`);
        contractSchema.hash(input.sha256, `input ${input.id} sha256`);
        return { id: input.id };
    });
    index(inputs, "id", "authorizedInputs");
    const criteria = list(contract.acceptanceCriteria, "acceptanceCriteria", 1).map((criterion) => {
        contractSchema.shape(
            criterion,
            ["id", "requirement", "variantIds"],
            "acceptance criterion",
        );
        contractSchema.id(criterion.id, "criterion.id");
        contractSchema.text(criterion.requirement, `criterion ${criterion.id} requirement`);
        contractSchema.references(
            criterion.variantIds,
            variantIndex,
            `criterion ${criterion.id} variantIds`,
        );
        return criterion as Criterion;
    });
    index(criteria, "id", "acceptanceCriteria");
    for (const variant of variants) {
        contractSchema.check(
            criteria.some(({ variantIds }) => variantIds.includes(variant.id)),
            `variant ${variant.id} has no acceptance criterion`,
        );
    }
    contractSchema.shape(resourceLimits, ["maxSeconds", "maxRuns"], "resourceLimits");
    contractSchema.integer(resourceLimits.maxSeconds, "resourceLimits.maxSeconds");
    contractSchema.integer(resourceLimits.maxRuns, "resourceLimits.maxRuns");
    // Checks validate the original object; do not rebuild or normalize fields used by the digest.
    return contract as Contract;
}

function validateStructure(structure: unknown) {
    const steps = [
        "generalProblem",
        "formalStatement",
        "mathematicalFramework",
        "workedExample",
        "appliedScenario",
    ] as const;
    contractSchema.shape(structure, ["symbols", ...steps], "structure");
    const symbols = list(structure.symbols, "structure.symbols").map((definition) => {
        contractSchema.shape(definition, ["symbol", "definition"], "symbol definition");
        contractSchema.text(definition.symbol, "symbol");
        contractSchema.text(definition.definition, "symbol definition");
        return { symbol: definition.symbol };
    });
    const known = index(symbols, "symbol", "symbols");
    for (const step of steps) {
        const worked = step === "workedExample";
        const part: unknown = structure[step];
        contractSchema.shape(
            part,
            worked ? ["text", "uses", "assumptionsCheck"] : ["text", "uses"],
            step,
        );
        contractSchema.text(part.text, `${step}.text`);
        if (list(part.uses, `${step}.uses`).length) {
            contractSchema.references(part.uses, known, `${step}.uses: undefined symbol`);
        }
        if (worked) contractSchema.text(part.assumptionsCheck, "workedExample.assumptionsCheck");
    }
}
