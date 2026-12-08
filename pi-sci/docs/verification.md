# Verify the workflow

## Runnable fixtures (no model, account or browser)

From the bundle checkout root (Node 22.19+), run:

```sh
npm run check --workspace pi-sci
```

[The transfer fixture](../tests/research-loop-transfer.test.mjs#L101-L278) creates temporary paper
and coding workspaces, runs its small local program and independently compares known values, then
imports the result through Sci's real TypeScript storage and validation code.
[The quality fixture](../tests/research-loop-quality.test.mjs#L257-L471) provides a complete
three-section manuscript, data/diagram asset examples and review packet. These are authoring
examples in the checkout, not runtime dependencies of pi-sci.
[The extension suite](../tests/extension.test.mjs) loads Sci through Pi, exercises `/sci` against
real project files, and checks delegation through Subagents with a deterministic provider. These
fixtures do not prove that live search worked, a reviewer was independent, or a figure was legible.

An optional live smoke test uses a signed-in Antigravity CLI and a synthetic paper workspace. It
commissions `/sci draft` and checks that the actual Gemini writer can read, write, verify, and
submit a valid report through Pi. Choose an exact model ID from `agy models`, and run from the
bundle root only when live calls and quota use are authorized:

```sh
PI_SCI_TEST_AGY_MODEL=gemini-4-neon-high node --test --test-name-pattern 'live agy model' pi-sci/tests/extension.test.mjs
```

## Manual acceptance (opt in with authorized tools and budget)

Use disposable project directories separate from the bundle and any real manuscript. Use
[the opt-in pi-sci package](../../docs/installation.md#opt-in-research-workflow) with the existing
Subagents installation; avoid duplicate registrations. Check that `/subagents models` lists
`pi-sci:writer`, `pi-sci:editor`, and `pi-sci:visualizer`. Check effective trust, model
availability and tool policy separately in each session. Start real model calls only with
permission and budget; never send unpublished data as test input.

1. In the **paper session**, choose `trapezoid` as the example study: predict the error reduction
   on `x²` under equal-width refinement, with a constant as a zero-error comparison. Follow the
   [optional public literature and independent validation workflow](workflow.md#study-stages) for a
   relevant source claim if search is authorized. Check both specialists' settled reports and their
   own successful searches; otherwise record the literature verification as blocked. Review
   assumptions, symbols, worked example and criteria as the human. Get the full digest with `/sci
   inspect <contract.json>`. In a narrow menu, check that the digest wraps in groups and that
   cancel or submitting a prefix registers nothing. In a disposable copy, replace the source after
   inspection and submit the old full digest; expect rejection and no frozen revision. Review the
   intended source again, register with its complete digest, and locate the receipt with `/sci
   export`. Move the approved input bytes separately.
2. Check that the paper session rejects `/sci coding <receipt.json>`, including after `/sci close`
   and `/tree` to a branch without a selection. Check that a fresh Pi session in the paper
   workspace rejects even a renamed copy for the same study. In a **separate coding session and
   workspace**, give the master the receipt and inputs and check that `/sci coding <receipt.json>`
   and `/sci handoff` validate the carried receipt without starting a model. Use the
   [transfer protocol](transfer.md#coding-master-receives-executes-reviews-returns) to dispatch a
   scoped worker and then an independent reviewer with the actual settled coding-branch worker ID.
   Compare against hand-worked values, not the worker's formula output alone. Inspect the local
   criterion checks, the byte-level locators, the differences from predictions, and any budget or
   deviations before taking the bundle back. Neither session may use the other's Pi run/evidence
   IDs as task `inputs`; the human hands over project files, IDs and digests.

   | Integrand on `[0,1]` | 2 panels | 4 panels  | Exact | Absolute errors (2, 4) and ratio                                 |
   | -------------------- | -------- | --------- | ----- | ---------------------------------------------------------------- |
   | `x²`                 | `0.375`  | `0.34375` | `1/3` | `1/24`, `1/96`; ratio `4` within tolerance                       |
   | `1`                  | `1`      | `1`       | `1`   | `0`, `0`; `0/0` undefined, not evidence for fourfold improvement |

3. Back in the paper session, import the reviewed bundle and inspect identity, stored evidence and
   dispositions. Import again for `duplicate`. Use separate copies for
   tamper/wrong-contract/interrupted-run checks and require rejection with no replacement of
   admitted state. Don't alter an admitted artifact in place. If you also exercise `failed` and
   `not-tested` variants, verify their reviewed reasons and that neither supplies observations.
4. Have the writer produce three sections and a variant table, the visualizer prepare editable and
   rendered empirical and conceptual figures, and the editor review the linked outputs. Run
   [quality](quality.md) with the actual judgments. Open the **returned renderings** locally in a
   trusted viewer; compare labels, units, scales, marks, legend, intervals when applicable, caption
   and diagram relationships to the editable assets and draft at intended reading size. Record who
   looked and what was checked; if a specialist cannot see the rendering, ask the human instead of
   marking visual checks passed. No Desktop graph or figure is needed.
5. From a Results sentence and plotted point, trace the bound observation to the exact reviewed
   output and frozen hypothesis/decision rule, identifying prediction versus measurement. In a
   disposable copy, test swapping a y-axis unit and presenting a prediction as observed (change a
   binding too to exercise Sci's checks; prose-only deception needs editorial judgment). Require
   located findings; Sci must not accept wrong observation/axis bindings even if a digest is
   refreshed. To check staleness, approve a linked exploratory revision with changed observed
   output and independent review, then run `/sci quality --report <new-report.json>` against the
   earlier manuscript packet. The dependent Results assertion, caption and empirical figure should
   lose approval while unchanged, unrelated Introduction support stays current. Compare actual
   digest/issues before repairing.

Finish by reporting which parts were exercised, any unrun live search or rendering checks, actual
blockers and the next human decision. A fixture pass is not the manual two-session/rendered
acceptance and neither is publication approval.
