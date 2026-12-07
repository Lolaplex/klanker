# abi/v1 conformance harness (Wave P0)

This directory is the machine-checkable conformance oracle for
`docs/spec/daemon-abi-v1.md`.  It is **test-only tooling**: nothing here is
imported by shipped `src/klanker` code, and `jsonschema` is deliberately not a
runtime dependency or a `pyproject.toml` dependency.

## Running

Use the same interpreter for installation and tests.  On this Windows clone,
`python` is not on PATH; the measured project interpreter is the Python 3.11
launcher executable:

```powershell
py -3.11 -m pip install "jsonschema>=4.20"   # only if the check below reports it missing
py -3.11 -m pytest tests/abi -q
```

`conftest.py` fails at collection if Python is too old, if `jsonschema` is
missing or too old, or if the normative schema directory does not contain the
expected 12 schema files.  These are broken-environment errors, never skips.

The matrix can also be run directly for debugging:

```powershell
py -3.11 -c "import sys; sys.path.insert(0, 'tests/abi'); from harness.matrix import run_matrix, failure_lines; r=run_matrix(write_receipts=True); print(r['summary']); print('\n'.join(failure_lines(r)))"
```

## Matrix and no-silent-skip invariant

Rows are every `transcripts/*.jsonl` file.  Columns are currently:

- `inproc-fake` — invokes the reference dispatcher in-process.  Explicit
  caller objects are passed through because in-process bindings are the one
  place where the envelope's optional caller field is legitimate input.
- `http-fake` — serves the same dispatcher through the reference stdlib
  HTTP+SSE binding on a random localhost port.  Calls traverse real JSON,
  SSE, binary blob, and Range wire serialization.

A cell outcome is one of `pass`, `fail`, `missing`, `forbidden`, or
`unsupported`.  There is no `skip` outcome.  A transcript/frontmatter exemption
is explicit and reason-bearing, for example:

```json
{"step":"meta","expect":{"http-fake":"missing"},"expect_reason":{"http-fake":"reference HTTP auth derives only operator-ui; this fixture requires a plugin caller"}}
```

This mechanism is used only where the pinned reference transport genuinely
cannot represent the case:

- `caller-not-client-asserted.jsonl` is HTTP-transport-specific and therefore
  explicit-`missing` on `inproc-fake`.
- fixtures requiring a plugin caller are explicit-`missing` on `http-fake`,
  because the pinned reference auth rule accepts `Bearer test-token` as the
  operator credential and requests without it are `unauthorized`.
- `state-host-only-wire.jsonl` is explicit-`missing` on `inproc-fake` because
  it validates the HTTP never-sync boundary rather than local control-plane
  access.

Receipts are written to `tests/abi/receipts/` (ignored by git): a timestamped
file plus `latest.json`, containing commit hash, dirty bit, platform,
interpreter, jsonschema version, per-cell outcomes/durations, and failure
details.

## Transcript format

One JSON object per line.  Supported steps:

- `send` — invoke `envelope`, capture the response envelope, and validate that
  response against `envelope.schema.json#/$defs/response`.
- `expect_response` — recursive partial match against the last response.
- `expect_error` — assert the last response is an error with a specific code;
  an optional additional `match` object can inspect structured details.
- `expect_schema` — validate `last_response` or `last_result` against a
  normative schema def such as `system.schema.json#/$defs/health_result`.
- `subscribe` — open a stream subscription.  Optional runner fields
  `operation_id` and `fault` are harness controls, not ABI envelope fields.
- `expect_event` — wait for `baseline|delta|terminal|error`, validate its
  normative stream schema, then partially match it.
- `close` — close a named subscription.
- `comment` — human documentation, ignored by the runner.
- `meta` — machine-readable frontmatter (currently explicit backend outcome
  declarations), ignored as an execution step.

The matcher is intentionally strict: object keys in `match` must exist and
match recursively; extra target keys are allowed; arrays compare element-wise
only at equal length; scalars compare exactly (numbers use exact JSON numeric
equality, with booleans never coerced into numbers); `"<any>"` matches any
present value; `"<absent>"` asserts object-key absence.  Failures print
path/expected/actual diffs.

## Reference dispatcher semantics

`harness/reference/dispatcher.py` is an executable spec using deterministic
in-memory fixture data.  It implements:

- envelope validation and trace ids on every outcome;
- idempotency replay returning the original operation handle/result;
- system health/describe;
- asynchronous scripted turns, steering, cancellation, terminal `cancelled`
  events, run-lock leases, host-offline simulation, and hop-limit simulation;
- per-topic stream baselines, typed sequenced deltas, terminal events, and
  explicit baseline replacement after an injected sequence gap;
- job catalog/call/get/cancel;
- capability list/resolve/invoke/pin/unpin with `ok`, `missing`, `ambiguous`,
  and `forbidden` outcomes;
- three storage classes, optimistic concurrency, plugin scope attenuation, and
  the host-only plugin prohibition;
- content-addressed blobs and byte ranges;
- plugin lifecycle plus collision-before-side-effects rejection;
- approvals and trigger acceptance.

Reference auth on HTTP follows the pinned test rule: `Bearer test-token`
derives operator class; absence or a wrong token is `unauthorized`.  The
reference operator ceiling is deliberately finite
(`operator:control-plane`, `state:synced-store`) rather than a wildcard, because
a wildcard credential would make it impossible to measure whether client-asserted
extra grants elevate beyond the transport credential.  Any wire-supplied
`caller` object is overwritten before dispatch.  `caller-not-client-asserted.jsonl`
proves this by asserting a `plugin-t1` caller with self-granted wildcard and
`cap:test.restricted` privileges: if the assertion were honored the invoke would
succeed; the observed `forbidden` is exactly the non-maximal credential-derived
operator ceiling.

## Deliberate reference-level choices where Rev 1 is silent

These are not presented as additional normative requirements; they are the
smallest deterministic choices needed to make the oracle executable:

1. Unknown kernel verbs produce `invalid_request`.  The taxonomy defines that
   code for schema/semantic rejection, while `missing_capability` concerns
   provider resolution.
2. The hop limit is 8; `hop_count > 8` yields `hop_limit`.
3. In-process absence of `caller` denotes a local CLI principal, because the
   envelope schema makes the field optional.  Fixtures pass callers explicitly
   except when testing HTTP derivation.
4. Stream subscriptions always open each selected topic with a baseline, even
   when a cursor is supplied.  This is the conservative reading of §8 and makes
   expired/foreign cursors safe.
5. The turn topic snapshot shape is reference-level (`turns` keyed by turn id)
   because Rev 1 specifies baseline/delta envelopes but not domain snapshot
   payload shapes.  `job_end` is carried on the same operation-bearing `turn`
   topic because the topic enum has no `jobs` value while the stream schema's
   operation filter explicitly covers operations/turns/jobs.
6. `blob.put`/`blob.get` use `data_base64` in the JSON verb projection.  On the
   HTTP backend the adapter maps those verbs onto the canonical binary
   `PUT /v1/abi/blobs` and `GET /v1/abi/blobs/{sha256}` routes and projects the
   binary result back into the uniform backend interface.  `http_status` and
   `content_range` in the result are conformance projections used to assert
   200/206 behavior.
7. Host-only state fails closed on the HTTP reference binding for every caller
   class.  The Rev 1 table's “strictly forbidden across the wire” language is
   security-critical and ambiguous enough that the reference chooses denial;
   in-process local control-plane callers can still exercise the class so plugin
   attenuation is measurable.
8. Stream gap injection is a test-control field on the harness step/reference
   server (`fault: "gap"` / `_fault=gap`), not ABI surface.
9. Turn input prefixes `HOLD` and `HOLD-UNTIL-STEER` are deterministic reference
   scripts used to remove timing races around cancellation/steering.  They are
   executable-spec fixture semantics, not reserved ABI input syntax.

## Rev 1 schema/spec gaps surfaced by this harness — Rev 1.1 resolution status

Building this harness surfaced the following spec defects. Items 1–5 are **fixed
in the spec/schemas at Rev 1.1** (do not regress them); item 6 tracks the
remaining deliberate reference choices:

1. ~~`state.schema.json` write params unusable (`allOf` + `additionalProperties`
   contradiction)~~ — **fixed** with the `unevaluatedProperties: false` pattern;
   proven by the jsonschema probe (correct writes validate, extra keys reject).
   The dispatcher keeps explicit parameter validation as defense in depth.
2. ~~`blob.schema.json` missing `put_params`/`get_result`~~ — **fixed**;
   base64 JSON projection is now normative schema, the binary HTTP binding
   remains canonical wire truth.
3. ~~416 had no error-code projection~~ — **fixed** as a binding-level
   refinement: unsatisfiable blob ranges answer HTTP 416 carrying the
   `invalid_request` envelope with `details.range`.
4. ~~Response schema did not encode the success/error invariant~~ — **fixed**
   with `if/then` in `envelope.schema.json`; hybrids (result+error) are
   schema-rejected. The harness keeps the explicit check as defense in depth.
5. ~~Terminal events lacked topic/sequencing, no `jobs` topic~~ — **fixed**:
   terminals ride their owning topic (`turn_end`→`turn`, `job_end`→`jobs`) and
   carry `generation`/`seq`/`cursor`; a dedicated probe proves gap detection
   covers terminals.
6. Still reference-level choices not yet normative: grant-name vocabulary and
   operator grant ceiling (A1/A2 work), absent-inproc-caller meaning,
   absent-state revision zero baseline, idempotent-replay trace-id behavior,
   plugin-collision error code (`invalid_request` — the incoming declaration is
   semantically invalid). Hop limit is now pinned at 8 in spec §7.1.

## Adding fixtures

Keep fixtures deterministic.  The reference dispatcher uses predictable ids
(`turn-1`, `op-turn-1`, `job-1`, `approval-1`) inside a fresh dispatcher for
every cell, so transcripts can assert handles exactly.  Do not weaken a match
just because a backend is wrong: either fix the backend/dispatcher, encode a
normative error expectation, or declare a reason-bearing explicit non-pass
outcome.  Never copy schemas into this tree; reference defs in
`docs/spec/schemas/abi-v1/` directly.
