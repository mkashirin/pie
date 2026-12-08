# Draft, figures and quality records (v1)

In the paper project, place optional `draft.md` and `quality.json` in `research-loop/<study-id>/`.
In the trusted Pi paper session, attach the study and run `/sci quality` for a summary or `/sci
quality --report <new-report.json>` for the full JSON report. The output path is relative to the
project, outside `research-loop/`. Its parent directory must already exist; Sci will not overwrite
an existing path or follow a symlink. These commands do not change the study, approve anything, or
render figures. Use local, inspectable copies of cited sources as permitted. Without writes, return
a proposed draft and record gaps in chat.

## Draft and assertion bindings

`draft.md` is exact UTF-8 Markdown. A span is `{start, end, text}`: zero-based, half-open **UTF-16
code-unit offsets**, as used by JavaScript `draft.slice(start, end)`. Preserve CRLF/BOM if present
when computing offsets; don't use byte or Unicode code-point offsets. Re-anchor after edits; don't
guess offsets for repeated text. Each span's `text` is nonblank and at most 4,000 code units. Use
unescaped `[@work-id]` and `[[figure:figure-id]]` in ordinary prose. v1 masks top-level fences,
indented code, blockquote lines and backtick spans in a paragraph; it is not a full Markdown or
citation parser. Avoid nested constructs and raw HTML for these markers; the editor checks
unsupported syntax separately.

`quality.json` is the closed object `{schemaVersion, inventory, assertions, sources, structure,
figures, referenceSet}` (`schemaVersion: 1`). Keep all keys; use `[]` for not-yet-authored lists,
`null` for absent reviews and for no reference set. Use the portable relative path syntax in
[transfer](transfer.md); paths below resolve relative to the study directory. `draft.md` and
`quality.json` are capped at 256 KiB each, figure/source files at 8 MiB each, and quality-file
reads at 32 MiB total.

- `inventory`: `{requiredFigures, review}`. List required figure IDs. Independently inventory all
  material assertions, including captions. The `completeness` review binds draft bytes, assertion
  IDs and spans, and required figure IDs; Sci cannot detect every omitted claim.
- `sources`: `[{id, workId, version, origin, path}]`. Use a work ID for citations, a source ID for
  an inspected version/file. Record real origin/version; don't treat retrieval summaries as primary
  evidence. Source bytes are hashed.
- `assertions`: `[{id, kind, author, span, sources, evidence, review}]`. Here `sources` is
  `[{sourceId, locator}]` (e.g. section/page/table), possibly `[]`. Every active citation needs a
  current assertion span with a matching available source for the work ID.
- `structure`: `[{id, span, assertionIds, review}]`. Linked assertions must be current and within
  the span. Use the fixed IDs below and substantive passages, not headings.
- `figures`: see [figure bindings](#figure-bindings).
- `referenceSet`: `null` or `{question, scope, workIds, review}`. `scope` is the exact related-work
  span. Review the question, scope and benchmark work IDs before using citation ratios.

Assertion `kind` selects `evidence`:

- `literature`: `null`, with inspected source links and actual citations in the span. Check scope,
  qualifiers and counterevidence via the research loop.
- `result`: a nonempty list of observation refs `{variantId, measureId, value, unit, artifactId,
  locator}`. Copy all fields from the current admitted completed variant and measurement, never
  from the registered prediction. Read the actual byte-bound pointer and the review reason before
  judging whether it supports the sentence.
- `derivation`: `{assumptions, steps}` (nonempty string lists). Independently check the worked
  steps under the stated assumptions.
- `limitation`: nonempty rationale string explaining a genuine limit or gap. Rewrite unsupported
  findings as explicit limitations or leave them blocked; don't relabel an asserted finding.

Use these outline IDs, in order by section:

- **Introduction:** `general-problem`, `prior-work-and-gap` (link literature), `hypotheses`.
- **Materials and methods:** `formal-statement`, `mathematical-framework`, `worked-example` (link
  derivation), `evaluation-protocol`.
- **Results:** `applied-scenario`, `variant-comparison` (link observations for each completed
  variant and discuss dispositions), `uncertainty-and-limits` (link limitation).

Build a side-by-side Results table with variant, hypothesis ID, expected outcome/comparator, actual
estimate and unit, outcome or failed/not-tested reason, and exact artifact/locator. To audit a
result, take its passage or caption span → assertion ID → observation ref → admitted revision's
variant, measurement and criterion evidence → frozen hypothesis, measure, scenario and decision
rule. Check its recorded outcome against the prediction and actual execution context; an expected
value is not independent evidence. For an empirical figure follow its series and points as well as
the caption's assertion IDs. For a conceptual figure trace nodes, links and definitions to its
reviewed caption and framework.

For example, in the [transfer fixture](transfer.md#author-the-result-bundle), a sentence or point
reporting the two-panel `x²` estimate binds the `quadratic` variant's `two` measurement (`0.375`,
unit `"1"`) at `data:/quadratic/two`. Follow `check-quadratic` to the same output value, then to
the other measurements used to assess `refinement`. The analytic exact integral is `1/3`, used to
compute both absolute errors. The frozen comparator is the two-panel absolute error (`error-two`),
and the decision rule checks whether the observed `error-two / error-four` equals `4` within
`1e-12`. The ratio meets that rule for the quadratic; the two-panel estimate alone does not
establish the reduction.

## Figure bindings

Each figure is `{id, kind, editable, rendered, caption, assertionIds, data, review}`. `editable`
and `rendered` are distinct paths (even ignoring case) to nonempty local files. Keep them inert:
e.g. plain editable plot data/design and a static SVG/PNG rendering, no active file code, scripts,
external loads or macros. Sci binds bytes, not file type or visual fidelity. Compare the rendering
with the editable source and prose at intended reading size. `caption` is a span containing exactly
its own `[[figure:id]]` marker and its linked current assertion spans; include at least one caption
assertion. Keep figures referenced/inventoried by ID; unbound markers or missing required figures
block readiness.

- `kind: "plot"`: `data: {x, y, series}`. Axes are `{label, unit}`; `y.unit` is an exact
  observation unit; `x.unit` is `null` for categorical x or an exact observation unit for numeric
  x. Series are `[{id, label, points, review}]`; each point is `{x, y, interval}`. `y` is an
  observation ref; categorical `x` is **that same variant ID**, numeric `x` is a same-variant
  observation ref. `interval` is `null` or `{low, high}`, both same-variant observation refs in the
  y unit bracketing `y.value`. Identity transforms only (recorded numeric values, not calculated
  ratios or rescaled axes); any derived quantity to plot needs its own declared reviewed measure.
  Don't fabricate an interval for a deterministic check. Unit or point-context mismatches block
  even with refreshed review digests.
- `kind: "conceptual"`: `data: {nodes, links}` with `nodes: [{id, definition}]` and `links: [{id,
  from, to, relationship}]`. Supply both nonempty lists and real node endpoints; review the diagram
  semantics rather than claiming plotted-series fidelity.

## Record reviews in dependency order

A review is `null` or `{by, digest, findings: {<check>: {verdict, reason}}}`. Start with `null`,
export a fresh report with `/sci quality --report` and use its `reviewDigest` for the exact item
inspected. Write actual independent judgments with reasons: `pass`, `fail`, or `contradicted`.
Leave a missing judgment unapproved; don't copy Pi run verdicts mechanically into these domain
records (e.g. Pi `insufficient` is not a quality enum). Assertion reviewer `by` must differ from
its `author`; independence for other items is a workflow obligation. The read-only editor supplies
findings; the human or authorized scoped worker records them with original attribution. Record all
applicable keys, even an uncertainty check that passes because a reasoned explanation shows no
interval is applicable.

1. Review and save the inventory (`completeness`), assertions (`support`) and reference set
   (`reference-set`).
2. Rerun, then review and save structure (`obligation` per outline record) and plotted series
   (`data` per series).
3. Rerun, then review the figure and rendering. All figures need `text`, `visual`, `caption`; plots
   also need `numeric`, `units`, `transforms`, `uncertainty`, `legend`; conceptual figures also
   need `nodes`, `relationships`, `definitions`.

Rerun after recording the figure review; don't stamp newly emitted digests over old findings.
Observation dependencies include referenced value/unit/pointer, scenario, measure, hypotheses,
outcomes, shared run provenance (including code and authorized input hashes), reviewer and
applicable criteria with reasons and verified evidence projections. JSON Pointer evidence binds the
projected value; whole-file evidence binds raw SHA-256. A changed calibration can stale a
measurement review **even when the measurement didn't change**. All evidence in a shared criterion
is shared across its variants. Separate criteria can leave unrelated rows current; changing shared
run provenance can stale many observations. Draft edits stale inventory; re-anchoring unchanged
prose may preserve local passage approvals. Changing figure source or rendered bytes stales
affected figure/series reviews. A new accepted revision does not automatically stale unrelated
local assertions. The digest is change detection, not a signature, scientific proof, completeness
audit, or parser for figure content. Human and independent checks still matter.

## Read the report

Each ratio reports `numerator`, `denominator`, `value`, `failingIds` and `revision`. Display `null`
values as N/A (not a passing requirement), retain all blockers and do not average scores:

- **Claim support:** current supported material assertions / all inventoried material assertions,
  available only with current completeness. Otherwise numerator, denominator and value are null;
  `listedAssertionSupport` is a separate diagnostic for the supplied list, not whole-draft
  coverage.
- **Structure coverage:** current substantive obligations / required obligations. **Variant
  accounting:** recorded dispositions / planned variants; inspect `variantCounts` for `completed`,
  `failed`, `not-tested` and `unrecorded`. Full accounting is not full execution.
- **Citation P/R/F1:** `TP/(TP+FP)`, `TP/(TP+FN)`, `2TP/(2TP+FP+FN)` on deduplicated work IDs in
  the current reviewed related-work scope (code literals and out-of-scope markers excluded). An
  absent/stale reference review gives N/A ratios, not fabricated recall. Document-wide
  `citationGaps` still require support regardless of the diagnostic ratio.
- **Figure fidelity:** current verified series / plotted series. Conceptual diagrams use per-figure
  checks instead. A bad caption, axis or rendering can block a figure even with a passing series
  ratio. Keep editorial ratings for clarity, synthesis and notation diagnostic, located and
  reasoned.

`draft-available` is a nonempty draft without `quality.json`; `blocked/partial` means no draft or
unresolved required checks in attempted review; `ready-for-human-review` means no required packet
blockers, not publication approval. A saved report can still contain blockers; inspect `status` and
`blockers`. Malformed packets can fail with a diagnostic instead of a report.

See the
[runnable manuscript and packet authoring fixture](../tests/research-loop-quality.test.mjs#L207-L471)
(`manuscriptFixture`), including real staged digest reads, an empirical plot and a conceptual
diagram. See [targeted review regressions](../tests/research-loop-quality.test.mjs#L548-L759) for
stale observations/calibration, expectations miscast as observations, units, point context, and
stale completeness.
