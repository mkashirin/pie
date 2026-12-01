# Study and two-session transfer (v1)

Use the manual offline [`cli.mjs`](../src/research/cli.mjs) with Node 22.19.0 or later from the
**paper project** as the human or an authorized, scoped `worker`. This does not start Pi or invoke
a model. In the commands below, `CLI` is the absolute path to that script; substitute project names
and paths as needed.

```sh
node "$CLI" init trapezoid
node "$CLI" register trapezoid approved-contract.json
node "$CLI" export trapezoid                 # optionally append a revision number
node "$CLI" status trapezoid
node "$CLI" import trapezoid /path/to/returned-packet
node "$CLI" quality trapezoid
```

State lives in `research-loop/<study-id>/`. `register` takes a **bare contract** and freezes it in
`contracts/<revision>/contract.json`. Both `register` and `export` print the exact `{contract,
digest}` envelope. Save the export locally if useful; it does not copy approved inputs. Send that
receipt and exact authorized input files through the human. Export can inspect history, but import
only admits against the current revision. On successful import, `results/<revision>/result.json`
stores `{result, digest}` alongside copied `artifacts/`. The same verified packet is `duplicate`
(no-op); a different one for that revision is a conflict. Rejections exit 1 with `{code, message}`
on stderr and do not enter admitted history; retain diagnostics separately. A stopped writer may
leave `.write-lock`; don't clear it without confirming no writer remains. `status` and `quality`
inspect state without writes.

## Author the approved contract

All shapes below are closed objects; use the named fields only. Arrays contain the listed record
shapes. Domain IDs match `[a-z][a-z0-9_-]{0,63}`; use unique IDs and real cross-references. Hashes
are lowercase 64-digit SHA-256. Envelope digests cover canonical JSON (sorted object keys,
preserved array order); artifact hashes cover **raw file bytes**. Copy CLI digests; don't hash
pretty-printed JSON as a substitute.

- `schemaVersion` and `resultSchemaVersion`: both `1`.
- `studyId`, `revision`, `parentDigest`, `mode`: study ID, consecutive positive integer, `null` at
  revision 1 or previous digest, and `confirmatory` or `exploratory`. After observing outcomes, use
  an explicitly approved exploratory revision; the CLI enforces this after an import.
- `approval`: `{by, reason}`; record actual human approval.
- `structure`: `symbols: [{symbol, definition}]` plus `generalProblem`, `formalStatement`,
  `mathematicalFramework`, `workedExample`, `appliedScenario`. Each step is `{text, uses}` with
  `uses` listing defined symbols (possibly `[]`); `workedExample` adds `assumptionsCheck`.
- `hypotheses`: `[{id, rationale, expectedOutcome, measureId, comparator, assumptions, variantIds,
  decisionRule, countsAgainst}]`; `assumptions` is a nonempty string list. Each hypothesis's
  measure must be planned in each of its variants.
- `measures`: `[{id, description, unit}]`; exact trimmed unit string, e.g. `"1"` for dimensionless.
- `variants`: `[{id, scenario, measureIds}]`; every variant needs a hypothesis and a criterion.
- `authorizedInputs`: `[{id, description, sha256}]`, possibly `[]`. Hash the approved input bytes.
- `acceptanceCriteria`: `[{id, requirement, variantIds}]`; each criterion has an observable
  requirement and a nonempty variant ID list.
- `resourceLimits`: `{maxSeconds, maxRuns}`, positive safe integers; agreed limits for
  humans/agents, not enforced by the transfer CLI.

See the [runnable contract and receipt example](../tests/research-loop-transfer.test.mjs#L37-L94)
(`approvedContract`) and
[receipt-to-packet fixture](../tests/research-loop-transfer.test.mjs#L157-L238) (`codingPacket`).

## Coding master receives, executes, reviews, returns

Start a separate Pi session in a trusted coding workspace. Read the human-carried receipt and
record the study ID, revision, digest and accessible inputs. Don't start a second master as a
child. The coding foreground maps frozen criteria to the `worker` task's `acceptance`
(`requirement` becomes observable `assertion`); batch/split with explicit coverage if needed.
Example later-call sequence for the trapezoid contract (substitute actual approved paths,
descriptions and ID):

```json
{
    "tasks": [{
        "agent": "worker",
        "task": "Use contract.json and approved-inputs/scenarios.json. Run the study and stage code, inputs, outputs and manifest under packet/ for review.",
        "tools": ["read", "write", "bash"],
        "writePaths": ["packet"],
        "acceptance": [{
            "id": "check-quadratic",
            "assertion": "x² values, units and exact output pointers agree with independent calculations."
        }, {
            "id": "check-constant",
            "assertion": "Both constant estimates equal 1; both errors are zero and 0/0 is undefined."
        }]
    }]
}
```

```json
{
    "tasks": [{
        "agent": "reviewer",
        "task": "Independently check the frozen contract, packet and issued criteria. Return per-criterion findings and artifact/JSON pointers. Check run provenance and deviations. Do not repair files.",
        "tools": ["read"],
        "inputs": ["ACTUAL-SETTLED-CODING-WORKER-ID"]
    }]
}
```

Only request `bash` when already callable and explicitly authorized; if not, the human must run the
approved invocation or the run remains blocked. Supply `read` plus an explicitly authorized execute
tool to a coding reviewer only if safe independent execution is needed; do not imply an unrun check
passed. The reviewer's `agent_report` uses the settled local worker run ID as `checks.target` and
issued ID as `checks.criterion`. A repair is another scoped worker task followed by fresh
independent review against settled local IDs; include relevant negative findings in that branch.
Keep rejected cases visible. The human or a scoped worker transcribes actual independent findings
into `review` without modifying reviewed artifact bytes or promoting blocked/insufficient verdicts.
Re-review changes to checked content. Move only the reviewed bundle directory via the human; use
project IDs/digests for cross-session identity. If included as notes, foreign Pi run/evidence IDs
are provenance only, never `subagents_run.inputs`.

## Author the result bundle

Return a directory with **bare** `result.json` and `artifacts/<artifact.path>` files (not the
stored envelope). `result.json` has precisely `{schemaVersion, studyId, revision, contractDigest,
run, variants, artifacts, review}`. Copy identity from the export (`schemaVersion: 1`,
`contractDigest: digest`). The full packet and
[independent worked-value review](../tests/research-loop-transfer.test.mjs#L240-L278)
(`reviewPacket`) are runnable in the root transfer test.

- `run` is `{status, executor, codeArtifactId, outputArtifactIds, environment, invocation, inputs,
  seeds, deviations}`. Use `status: "complete"`, a nonempty executor identity, `{runtime, platform,
  details}` for environment, exact argv string array for `invocation`, `[{inputId, artifactId}]`
  covering all authorized inputs, `[{id, value}]` for nonnegative integer seeds, and string
  `deviations` (use empty arrays where appropriate). Include enough context to reproduce, including
  working directory and relevant environment or settings in details. Failed/interrupted run
  diagnostics use `run.status: "failed"`/`"interrupted"` with `reason`; they aren't admitted.
- `artifacts` is `[{id, path, sha256}]`; include actual code, input, and output bytes.
  `outputArtifactIds` is a nonempty, distinct list of known artifact IDs. Outputs cannot be code,
  approved inputs, or byte-identical copies of either. A prediction given a different ID is not a
  measurement; the check does not prove that newly authored bytes came from execution.
- `variants` contains exactly one record per planned variant. Completed: `{id, status: "completed",
  measurements: [{measureId, value, unit, artifactId, locator}], outcomes: [{hypothesisId, status,
  reason}]}`. Cover every planned measure and applicable hypothesis exactly once. Each finite
  measurement and exact contract unit must match a numeric node in a declared output via a
  **nonempty JSON Pointer**. Outcome status is `supported`, `contradicted`, `inconclusive` or
  `not-tested`. Noncompleted: `{id, status: "failed" | "not-tested", reason}` only; no fabricated
  measurements. A complete run may return only reviewed noncompleted dispositions.
- `review` is `{reviewer, checks: [{criterionId, verdict, reason, evidence: [{artifactId,
  locator}]}]}`. The reviewer identity must differ from the executor (ignoring case and surrounding
  spaces). Each contract criterion needs exactly one `"pass"` and nonempty evidence. For every
  applicable completed variant, that check must cite at least one of its exact measurement
  pointers; the union of applicable checks must cover all its measurements. For every applicable
  failed/not-tested variant, **that same check** needs a pointer to a matching record in declared
  output (ID, status and reason must all match). Passing a disposition check is not passing a
  hypothesis.

In the transfer fixture, artifact `data` contains a `quadratic` object with `"two": 0.375` and a
`singular` record `{ "id": "singular", "status": "failed", "reason": "Invalid sample" }`. The
`quadratic` measurement `{ "measureId": "two", "value": 0.375, "unit": "1", "artifactId": "data",
"locator": "/quadratic/two" }` belongs in that variant's measurements. `check-quadratic` cites `{
"artifactId": "data", "locator": "/quadratic/two" }` (and its other covered values);
`check-singular` cites `{ "artifactId": "data", "locator": "/singular" }`. Use `/...` pointers with
`~0` for `~` and `~1` for `/`; array indices are zero-based, and locators are at most 1024
characters. `locator: ""` means **whole file** for supplemental review evidence (e.g. logs), not a
root JSON value, and cannot satisfy measurement or disposition binding.

Numeric tokens in JSON metadata and at measurement output pointers must denote the same decimal
value as the finite JavaScript number's shortest decimal spelling. Equivalent spellings such as
`1.0`, `1e0`, and signed zero are allowed; nonzero underflow and rounded-away digits are rejected.
Supplemental JSON evidence may contain higher-precision numbers. A pointer's review dependencies
retain exact number tokens within the selected value; unrelated rows are not included. Whole-file
evidence depends on the raw file bytes.

Portable artifact paths are relative, slash-separated (240 characters max, 80 per segment; letters,
digits, `_`, `-`, and interior dots). No traversal, symlinks in the artifact tree, special files,
reserved names, or case-colliding paths. Reads are bounded: contract and result exchange JSON are
at most 256 KiB each, artifacts 8 MiB each and 32 MiB total. Import verifies identity, exact
role/coverage/byte references and paths, preserves prior revisions, and never executes imported
bytes. Import from a private transfer directory that is not being modified during import. The path
and file checks are not a sandbox against concurrent changes by other writers. Import neither signs
reviewers nor authenticates who ran the experiment, verifies scientific validity, or enforces
isolation or compute budgets.
