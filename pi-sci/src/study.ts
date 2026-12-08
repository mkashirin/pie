import {
    mkdirSync,
    mkdtempSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmdirSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type AdmittedResult, validateResult } from "./bundle.ts";
import { type ApprovedContract, validateContract } from "./contract.ts";
import {
    directory,
    inspect,
    JSON_LIMIT,
    jsonDigest,
    portablePath,
    readJson,
    requireThat,
    type ResearchSchema,
    schema,
} from "./io.ts";

export const STUDY_STORAGE = "research-loop";

// Stored envelopes add a digest to the bounded exchange documents.
const ENVELOPE_LIMIT = JSON_LIMIT + 128;
const envelopeSchema: ResearchSchema = schema("invalid-storage");
const studySchema: ResearchSchema = schema("invalid-study");

type Workspace = { cwd: string };

export function validateStudyId(study: unknown) {
    studySchema.id(study, "study ID");
    return portablePath(study);
}

function errorCode(error: unknown) {
    return error instanceof Error && "code" in error ? error.code : undefined;
}

function studyDirectory(cwd: string, study: string) {
    return join(realpathSync(cwd), STUDY_STORAGE, validateStudyId(study));
}

function existingStudy(cwd: string, study: string) {
    const path = studyDirectory(cwd, study);
    const root = dirname(path);
    requireThat(
        inspect(root) && inspect(join(directory(root), study)),
        "study-not-found",
        `Study is not initialized: ${study}`,
    );
    return directory(path);
}

function publishDirectory(target: string, populate: (stage: string) => void) {
    const stage = mkdtempSync(join(dirname(target), ".stage-"));
    try {
        populate(stage);
        renameSync(stage, target);
    } finally {
        rmSync(stage, { recursive: true, force: true });
    }
}

function withWriteLock<T>(study: string, action: () => T): T {
    const lock = join(study, ".write-lock");
    try {
        mkdirSync(lock);
    } catch (error) {
        requireThat(
            errorCode(error) !== "EEXIST",
            "study-locked",
            "Study is locked by a writer; after an interruption confirm no writer remains before clearing .write-lock",
        );
        throw error;
    }
    try {
        return action();
    } finally {
        rmdirSync(lock);
    }
}

function writeJson(path: string, value: unknown) {
    const body = `${JSON.stringify(value)}\n`;
    requireThat(
        Buffer.byteLength(body) <= ENVELOPE_LIMIT,
        "size-limit",
        "Stored metadata exceeds byte limit",
    );
    writeFileSync(path, body, { flag: "wx" });
}

export function initStudy(study: string, { cwd }: Workspace) {
    const path = studyDirectory(cwd, study);
    const root = dirname(path);
    try {
        mkdirSync(root);
    } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
    }
    directory(root);
    if (!inspect(path)) {
        try {
            publishDirectory(path, (stage) => {
                mkdirSync(join(stage, "contracts"));
                mkdirSync(join(stage, "results"));
            });
        } catch (error) {
            const code = errorCode(error);
            if (code !== "EEXIST" && code !== "ENOTEMPTY") throw error;
        }
    }
    directory(path);
    directory(join(path, "contracts"));
    directory(join(path, "results"));
    return { directory: path };
}

function contractsAt(studyDir: string, study: string) {
    const root = directory(join(studyDir, "contracts"));
    const revisions = readdirSync(root).filter((name) => !name.startsWith(".stage-"));
    revisions.sort((a, b) => Number(a) - Number(b));
    const history: ApprovedContract[] = [];
    for (const [i, name] of revisions.entries()) {
        requireThat(
            name === String(i + 1),
            "invalid-storage",
            `Noncontiguous contract history: ${name}`,
        );
        const entry = readJson(root, `${name}/contract.json`, ENVELOPE_LIMIT);
        envelopeSchema.shape(entry, ["contract", "digest"], "approved contract envelope");
        const contract = validateContract(entry.contract);
        const digest = jsonDigest(contract);
        requireThat(
            contract.studyId === study && contract.revision === i + 1
                && contract.parentDigest === (history.at(-1)?.digest ?? null)
                && entry.digest === digest,
            "contract-integrity",
            `Approved contract integrity check failed for revision ${name}`,
        );
        history.push({ contract, digest });
    }
    return history;
}

function selectContract(history: ApprovedContract[], revision?: number) {
    if (revision === undefined) return history.at(-1) ?? null;
    studySchema.integer(revision, "revision");
    const entry = history[revision - 1];
    requireThat(entry, "revision-not-found", `No approved contract at revision ${revision}`);
    return entry;
}

function resultLocation(studyDir: string, revision: number) {
    return join(directory(join(studyDir, "results")), String(revision));
}

type ResultState = {
    result: null;
    resultDigest: null;
    resultDirectory: null;
    artifacts: Map<string, Buffer>;
} | {
    result: AdmittedResult;
    resultDigest: string;
    resultDirectory: string;
    artifacts: Map<string, Buffer>;
};

function admittedResult(studyDir: string, entry: ApprovedContract | null): ResultState {
    const empty = {
        result: null,
        resultDigest: null,
        resultDirectory: null,
        artifacts: new Map<string, Buffer>(),
    };
    if (!entry) return empty;
    const resultDirectory = resultLocation(studyDir, entry.contract.revision);
    if (!inspect(resultDirectory)) return empty;
    const stored = readJson(resultDirectory, "result.json", ENVELOPE_LIMIT);
    envelopeSchema.shape(stored, ["result", "digest"], "admitted result envelope");
    const { result, artifacts } = validateResult(stored.result, entry, resultDirectory);
    const resultDigest = jsonDigest(result);
    requireThat(
        stored.digest === resultDigest,
        "result-integrity",
        "Admitted result digest mismatch",
    );
    return { result, resultDigest, resultDirectory, artifacts };
}

export function loadStudy(study: string, { cwd, revision }: Workspace & { revision?: number }) {
    const path = existingStudy(cwd, study);
    const entry = selectContract(contractsAt(path, study), revision);
    return {
        directory: path,
        contract: entry?.contract ?? null,
        digest: entry?.digest ?? null,
        ...admittedResult(path, entry),
    };
}

export function inspectContractSource(
    study: string,
    source: string,
    { cwd }: Workspace,
): ApprovedContract {
    const contract = validateContract(readJson(realpathSync(cwd), source));
    requireThat(
        contract.studyId === study,
        "wrong-contract",
        "Contract belongs to a different study",
    );
    return { contract, digest: jsonDigest(contract) };
}

export function registerContract(
    study: string,
    source: string,
    options: Workspace & { expectedDigest: string },
) {
    const path = existingStudy(options.cwd, study);
    const entry = inspectContractSource(study, source, options);
    const { contract, digest } = entry;
    requireThat(
        digest === options.expectedDigest,
        "approval-mismatch",
        "Contract digest changed or does not match the approved digest",
    );
    return withWriteLock(path, () => {
        const history = contractsAt(path, study);
        requireThat(
            contract.revision === history.length + 1
                && contract.parentDigest === (history.at(-1)?.digest ?? null),
            "revision-conflict",
            "Register a new revision linked to the latest approved digest",
        );
        if (contract.mode !== "exploratory") {
            const hasOutcomes = history.some(({ contract }) =>
                inspect(resultLocation(path, contract.revision))
            );
            requireThat(
                !hasOutcomes,
                "exploratory-required",
                "After outcomes, the new revision must be explicitly exploratory",
            );
        }
        publishDirectory(join(path, "contracts", String(contract.revision)), (stage) => {
            writeJson(join(stage, "contract.json"), entry);
        });
        return entry;
    });
}

export function exportContract(study: string, revision: number | undefined, { cwd }: Workspace) {
    const path = existingStudy(cwd, study);
    return currentContract(path, study, revision);
}

function currentContract(path: string, study: string, revision?: number) {
    const entry = selectContract(contractsAt(path, study), revision);
    requireThat(entry, "no-approved-contract", "Study has no approved contract");
    return entry;
}

function duplicateResult(studyDir: string, entry: ApprovedContract, digest: string) {
    const previous = admittedResult(studyDir, entry);
    if (previous.result === null) return false;
    requireThat(
        previous.resultDigest === digest,
        "result-conflict",
        "A different result is already admitted for this revision",
    );
    return true;
}

export function importBundle(study: string, bundle: string, { cwd }: Workspace) {
    const path = existingStudy(cwd, study);
    const entry = currentContract(path, study);
    const bundleDir = realpathSync(directory(resolve(cwd, bundle)));
    const { result, artifacts } = validateResult(
        readJson(bundleDir, "result.json"),
        entry,
        bundleDir,
    );
    const digest = jsonDigest(result);
    const revision = entry.contract.revision;
    if (duplicateResult(path, entry, digest)) {
        return { status: "duplicate" as const, revision, digest };
    }
    return withWriteLock(path, () => {
        // Recheck the approved revision after obtaining the writer lock; copy only verified bytes.
        requireThat(
            currentContract(path, study).digest === entry.digest,
            "stale-contract",
            "Approved contract changed during import",
        );
        if (duplicateResult(path, entry, digest)) {
            return { status: "duplicate" as const, revision, digest };
        }
        publishDirectory(resultLocation(path, revision), (stage) => {
            for (const artifact of result.artifacts) {
                const target = join(stage, "artifacts", artifact.path);
                mkdirSync(dirname(target), { recursive: true });
                writeFileSync(target, artifacts.get(artifact.id)!, { flag: "wx" });
            }
            writeJson(join(stage, "result.json"), { result, digest });
        });
        return { status: "imported" as const, revision, digest };
    });
}
