# Changelog

## 6.0.0 - 2026-12-13

A major release. It adds inline `base64` inputs, PDF page selection
(`--pages`), `inspect`, and the read-only MCP tools `ocr_inspect`, `ocr_status`,
and `ocr_doctor`. It also removes `--force-unlock`, the v1 resume fingerprint
fallback, and the legacy `Gemini*` engine aliases. Scripts that still pass
`--force-unlock`, and resumes of batches whose state still carries the old
mtime fingerprint, need attention; review the breaking section first. The
GitHub Action's moving major tag is now `v6`; `v5` stays on 5.0.0.

### Added
- **PDF page selection (`--pages` / `extraction.pages`)**: Select 1-based page
  numbers and ranges (for example `1-3,5`, up to 50 pages per document,
  advertised in `capabilities.limits.selectedPdfPages`) across `simple`,
  `template`, and `agentic` modes, validated during `--dry-run`, covered by
  resume fingerprints, and reported as `selectedPages`.
- **Inline `base64` inputs**: Protocol v2 (`run`) and MCP tools (`ocr_extract`,
  `ocr_run_agentic`, `ocr_inspect`) accept `{ "type": "base64", "data",
  "mimeType", "name?" }` payloads up to **5 MB decoded** (7,000,000 characters;
  `capabilities.limits.inlineBase64Bytes`).
- **`open-ocr-cli inspect <inputs...> --json`**: Local, credential-free file
  inspection reporting MIME type, byte size, EXIF-oriented image dimensions, PDF
  page count, SHA-256 hash, and validity.
- **Read-only MCP tools**: Added `ocr_inspect`, `ocr_status` (defaults to the
  latest `.open-ocr-results/<runId>` directory), and `ocr_doctor`, all confined
  to the server working directory with strict output schemas and secret
  scrubbing.
- **Universal instructions & structured Web OCR**: `--instruction` /
  `extraction.instructions` now works across `simple`, `template`, `agentic`,
  and `web`; `web` and `ocr_web` now support `--schema` / `schema` /
  `schemaPath` and `--max-tokens`.

### Changed (breaking / removed)
- Removed `--force-unlock` (stale batch locks from dead or reused PIDs are
  reclaimed automatically with a warning).
- Removed legacy v1 mtime resume fingerprint upgrade fallback (SHA-256 content
  fingerprints are the sole resume format).
- Removed legacy `Gemini*` runtime aliases and the process-global default
  `ProviderExecutionContext`; every engine client config and runtime helper now
  requires an explicit per-job `ProviderExecutionContext`.
- Raised the `run --request` envelope limit to **8 MB** (to accommodate 5 MB
  decoded inline base64 payloads) and the MCP stdio read buffer to **32 MiB** so
  oversized caller payloads return a clean validation error instead of dropping
  the connection.

### Fixed
- **pdf.js CJK & standard fonts**: Pass `cMapUrl`, `cMapPacked: true`, and
  `standardFontDataUrl` alongside `wasmUrl` to `pdfjs.getDocument`, preventing
  blank renders on PDFs with non-embedded CJK or standard fonts.
- **Streaming EXIF auto-orientation**: Replaced full-bitmap `.rotate().raw()`
  decoding with single-pipeline `sharp().autoOrient().extract()` so EXIF-rotated
  crops match visual coordinates without allocating gigabytes on large photos.
- **Per-document base64 failure isolation**: One malformed or invalid base64
  input fails only its own document record instead of aborting sibling inputs;
  base64 input names are validated in the request and MCP schemas.
- **Strict `--pages` region crops**: Agentic `re_ocr_region` crops against
  selected PDF pages now match only the requested original page number and
  reject unselected pages instead of cropping the wrong page or full PDF.
- **OpenAI-compatible network retries**: Retry `EPIPE`, `ENOTFOUND`,
  `UND_ERR_CLOSED`, and `TypeError` `"fetch failed"` drops instead of aborting
  on the first unrecognized error code in the cause chain.
- **Untrusted document framing**: Framed document/web text and agent follow-up
  extracted values (`<extracted_data>`) as untrusted data across extraction
  prompts.
- **Early agent stop cancellation**: Disposing `createAgentDeadline` when a
  consumer exits the agent generator early now aborts the run signal immediately
  so in-flight turns cannot continue making paid calls.
- **Web `--max-tokens`, prototype-safe prices, and hardening**: Replaced the
  `32768` sentinel in `web.ts` with explicit `maxTokensExplicit` tracking,
  guarded price and reasoning lookups with `Object.hasOwn`, prevented FIFO/device
  hangs on regular file reads, hardened SSRF/redaction/CSV formula escaping, and
  lazy-loaded heavy CLI dependencies (`sharp`, `@napi-rs/canvas`, `@clack/prompts`,
  and subcommand modules).

### Security
- Runtime dependencies now require patched `glob` 14.0.9+ (unbounded `ignore`
  brace expansion and absolute `ignore` bypass when `cwd` contains braces) and
  `minimatch` 11.0.13+ (quadratic wildcard compile time, unbounded pattern
  cache, and inexact `escape()`). The lockfile also picks up patched
  `cross-spawn`, `ws`, and `protobufjs` in development and provider SDK
  dependencies.

[Full comparison](https://github.com/cyanxxy/open-ocr-cli-mcp/compare/v5.0.0...v6.0.0)

## 5.0.0 - 2026-11-22

A major release: Node.js 20 is no longer supported (it reached end of life on
2026-04-30), and the CLI requires Node.js 22.13+ or 24+. It also carries the
fixes from the [2026-11-21 codebase audit](docs/codebase-audit.md#codebase-audit-2026-11-21).
Some of them change results or refuse setups that ran before: configuration
files that switch provider, OpenRouter reasoning on unlisted models, agentic
field names, and template signs. Review the first section before upgrading.
The GitHub Action's moving major tag is now `v5`; `v4` stays on 4.4.0.

### Changed (review before upgrading)

- Node.js 20 is no longer supported: it reached end of life on 2026-04-30.
  The CLI now requires Node.js 22.13+ or 24+, and npm refuses to install it
  on Node.js 20 (`engines`). CI tests Node.js 22.13.0, 24 and 26. This is a
  breaking change, so the next release is 5.0.0.
- Configuration files are no longer merged key by key across a provider
  switch. A higher layer (project `.open-ocr-cli.json`, `--config`, or an MCP
  `configPath`) that sets another `provider` drops the lower layers' `model`,
  `thinking`, `baseUrl`, `apiKeyEnv`, `cloudflareProvider`, BYOK settings,
  `maxTokens`, and prices. Another `gateway` drops `baseUrl` and the BYOK
  settings; another `model` drops `thinking`, `maxTokens`, and prices. A
  project that sets `provider: kimi` over a Gemini user config now uses Kimi's
  endpoint and `MOONSHOT_API_KEY` instead of sending Kimi requests to Google
  with `GEMINI_API_KEY`. `init` says which endpoint and key variable a new
  project config will use.
- OpenRouter: a route with no known reasoning contract (a model outside
  `models --provider openrouter`, Kimi K3 routes aside) is sent `reasoning`
  only when a level was chosen with `--thinking`, `extraction.thinking`,
  `OPEN_OCR_THINKING`, or a config `thinking` for that model. Preset, schema,
  and agentic requests, which require every parameter, can now route to
  vision models that do not reason, such as `openai/gpt-4o`. `init --yes` no
  longer writes a default `thinking` for such a route.
- Gemini adds `gemini-4-carbon`, `gemini-4-hydrogen`, and `gemini-4-neon`
  (also as `google/` routes on OpenRouter, whose catalog could not be
  re-checked). Hydrogen and Neon accept `--thinking xhigh` and default to
  `high`; Carbon takes `low`, `medium` (default), or `high`. Every Gemini
  model's levels come from one table, and a model missing from it fails
  closed. Cost estimates per million tokens, checked 2026-11-21 against
  secondary sources because ai.google.dev could not be reached: Hydrogen
  $1.50 / $0.075 cached / $7.50, Neon $3 / $0.15 / $15, and Carbon
  $2 / $0.10 / $10 through 2026-11-30, then $4 / $0.20 / $20 from 2026-12-01
  (UTC).
- OpenRouter suggests `anthropic/claude-fable-5.2`, with Anthropic's list
  price ($8 / $0.20 cached / $40) as the fallback estimate; OpenRouter's
  reported cost still takes precedence. Fable 5.1 stays available.
- `--max-cost` across resumed runs: once a run in the output directory sent a
  paid request that reported no usage, a capped rerun starts no new paid work
  and says why. Raising the cap does not reopen it; rerun with `--overwrite`
  to start a new total, or without `--max-cost`. Under `--max-cost`, spend is
  also written to the manifest as each paid response arrives, so a killed run
  loses at most about a second of it.
- Agentic: invoice `amount_due`, receipt `transaction_time`, and resume
  `certifications` are separate optional fields. They used to be aliases that
  overwrote `total_amount`, `transaction_date`, and `education`.
- Template money values: a `-` or `(` that is not next to the amount no longer
  makes it negative (`Sub-total: 1,250.00`, `50.00 - Visa`, and
  `(approx. $27.00)` were read as negative); a warning says how the value was
  read. `-$5`, `USD-5.00`, `5.00-`, and `(27.00)` stay negative.
- MCP: the `OPEN_OCR_MCP_CONFIRM` prompt counts only the documents the run
  would send and says how many are already complete in the output directory.
  A request that would send nothing (every valid document resumed, or the
  recorded spend already at the ceiling) runs without a prompt.
- MCP: an `OPEN_OCR_MCP_CONFIRM` approval now binds the run to the documents
  it listed. A document that appears in the folder after the plan (between
  approval and the run, or before a run planned to send nothing) fails as
  `CANCELLED` instead of being sent unasked; re-run to confirm it.
- `interactive` passes `--thinking` only for a level the person picked or one
  the configuration or environment set. Accepting the offered default on an
  unlisted OpenRouter route now sends no `reasoning` field, as the CLI does.
- `run --no-config` refuses a request that names `configPath`
  (`CONFIG_INVALID`), as documented; it used to load that file. Ambient
  `OPEN_OCR_NO_CONFIG=1` still allows one explicit file.
- An exported but empty `OPEN_OCR_PROVIDER`, `OPEN_OCR_GATEWAY`,
  `OPEN_OCR_MODEL`, `OPEN_OCR_THINKING`, `CLOUDFLARE_ACCOUNT_ID`, or
  `CLOUDFLARE_AI_GATEWAY_ID` counts as unset, and a blank numeric option such
  as `--retries ""` fails with `CONFIG_INVALID` instead of meaning 0.
- A result, event, or capabilities document that fails the CLI's own schema is
  reported as `INTERNAL` (exit 1) instead of `SCHEMA_INVALID` (exit 2).

### Security

- MCP: an operator's `apiKeyEnv` could be sent to whatever provider a caller's
  `configPath` switched to, for example as a bearer token over plain HTTP to
  `http://localhost:11434/v1`. The configuration change above closes it.
- MCP: the glob `..` guard checks the compiled pattern, so braces
  (`.{.,}/`), classes (`.[.]`), and escapes (`\.\./`) can no longer walk
  outside the working directory. Every match is also checked against the
  working directory before discovery stats or opens it, so a spelling the
  guard does not know still cannot read an outside file. A match outside is
  refused without naming the file, so the error no longer reveals which
  outside files exist. `minimatch` is now a direct dependency.
- MCP on Windows: a UNC or device path to another host is refused from its
  spelling, before a filesystem call could open an SMB connection and leak an
  NTLM hash.
- MCP: the confirmation prompt escapes and shortens the model ID, and a model
  ID over 256 characters or holding control, line-separator, or
  bidirectional-formatting characters is refused from any source, so it
  cannot forge the ceiling or destination a person approves.
- URL fetches treat IPv4-compatible IPv6 literals (`[::127.0.0.1]`,
  `[::a9fe:a9fe]`) as non-public and refuse them.
- Gemini requests ignore the ambient `GOOGLE_GEMINI_BASE_URL`,
  `GOOGLE_GENAI_USE_VERTEXAI`, `GOOGLE_GENAI_USE_ENTERPRISE`, and
  `GOOGLE_GENAI_API_VERSION`, which could send the key and documents to a host
  other than the one reported and confirmed. A configured `baseUrl`,
  Cloudflare included, still applies.
- A hostile page can no longer stall the MCP server: HTML is converted to text
  on a worker thread with its own stack and heap limits and a 15-second
  budget, and cancelling the call stops it. Deeply nested markup converts on
  the worker's larger stack, and a page that still cannot be converted fails
  as `INPUT_INVALID` instead of overflowing the server's stack.
- A FIFO, device, or directory named `.env` is skipped with a warning instead
  of blocking the server, and a `.env` over 1 MB is refused.
- Redirect and error response bodies are no longer read after the fetch
  settles; an endless body used to keep its socket busy indefinitely.
- Template Markdown escapes the model's summary, and template and agentic
  Markdown escape square brackets in values, so model text cannot forge a
  section, inject HTML, or embed a link or remote image.
- Region crops render at most 32 megapixels and stop when the run is
  cancelled; a 433-byte PDF declaring a huge page cost about 1 GiB and 12 s
  per crop.
- The container image pins Node.js 24.22.3, the 2026-11-10 security release,
  by tag and digest (the earlier digest was Node.js 24.18.0). Dependabot now
  proposes base-image updates on the Node.js 24 line, and CI warns when a
  newer security release exists.

### Fixed

- URL extraction with Kimi, Muse, OpenRouter, and OpenAI-compatible endpoints
  works for host names: the pinned DNS lookup answered Node's all-addresses
  request with a single address, so every host-name URL failed as
  `CONFIG_INVALID` "Invalid IP address".
- Web: an SVG URL keeps its title, description, and text instead of failing
  with no readable text. A body cut off mid-transfer fails at once as a
  retryable error instead of waiting for the 120-second deadline. DNS,
  connection, TLS, and redirect failures are typed `INPUT_INVALID` (retryable
  only for transient network failures) instead of `CONFIG_INVALID` or
  `PROVIDER_FAILURE`.
- URL requests on `run` and MCP `ocr_web` no longer fail over a config file's
  `mode`, `preset`, `schema`, or `csv`/`all` format; they read it the way the
  `web` command does.
- Provider requests are no longer cut at 300 seconds by Node.js fetch's own
  header and body timeouts, which made slow non-streaming completions fail
  and be re-sent and re-billed. Only `--timeout` bounds a request, and a
  local transport timeout is never retried. Adds the `undici` dependency.
- Cost accounting: OpenRouter BYOK responses add the reported upstream
  inference cost to OpenRouter's fee (the fee alone let a $5 cap allow about
  $100), and a BYOK response without it is counted at least at the local
  estimate. Gemini URL-context page tokens are priced as input. A stream that
  started generating and then failed or was cut off counts as unreported
  usage under `--max-cost`.
- Gemini Interactions (agentic and web runs) sends one request per attempt.
  The SDK's four hidden retries re-sent terminal quota errors and bypassed
  `--requests-per-minute` and `usage.requests`. Interactions 429s keep the
  server's `RetryInfo` delay.
- Engine errors are classified by type, not by digits in their message, so a
  JSON parse error at position 403 no longer ends a Gemini run as an invalid
  key, and `--retries` retries `OUTPUT_INVALID` on every provider.
- A stream that hits `max_tokens` or a content filter after reasoning only is
  reported as truncated or filtered, not as an empty response.
- Gemini `CONTINUATION` and Interactions `requires_continuation` stops are
  reported as the model's per-request output limit, with a hint to lower the
  thinking level or split the document. The hint no longer suggests a larger
  `--max-tokens`, which cannot help.
- Error messages are never empty. A provider error with a blank message used
  to fail the whole run as `SCHEMA_INVALID`, even for documents that
  succeeded.
- Request validation reports each array item's errors under its own index,
  and describes thousands of identical mistakes quickly (5,000 bad inputs took
  7.4 s).
- Custom schemas accept `$anchor` references, open `prefixItems` tuples,
  `anyOf` branches that add `required`, and `minimum` or `properties` without
  `type`, as the documented subset says. A `$ref` that leads back to a schema
  already applying to the same value is refused as `SCHEMA_INVALID`.
- Batches and resume:
  - Manifest, summary, lock, and artifact writes are flushed to disk before
    they replace the old file. An unreadable manifest's error names the file,
    and `--overwrite` moves it aside to
    `.open-ocr-manifest.json.corrupt-<timestamp>` instead of refusing every
    run.
  - `status` reports a summary recorded with a Gemini model this release no
    longer offers, with a note, instead of refusing it.
  - An artifact from 4.3.0 or earlier named like an agent instruction file
    (`CLAUDE.md`) is re-extracted to the `.ocr` name on resume.
  - Cancelling during the up-front hashing pass stops it at once and writes
    no claims.
  - `.heif` files whose brands name HEVC (`heic`, `heix`, `hevc`, `hevx`) are
    accepted as HEIF.
- Agentic:
  - A higher-confidence value that fails the format or cross-reference checks
    no longer replaces a valid one.
  - Dates are read without locale guessing: year-first with an optional time
    and offset, day-first dotted dates (`15.01.2026`), and English month names
    (`3 March 2026`, `Mar 3, 2026`). Amounts accept `1.234.567` grouping and a
    trailing minus.
  - Field names are matched by whole words, so `candidate_name`,
    `validated_by`, and `tax_id` are not checked as dates, amounts, or phone
    numbers, and a recognized validation rule decides the format check.
  - Qualified labels such as `Tax Invoice`, `Sales Receipt`, and
    `Rental Agreement` apply their type's schema and required fields;
    ambiguous ones (`Invoice Receipt`, `Bill of Lading`) stay schema-less.
  - Field locations keep only the region keys, so a key the model added no
    longer breaks result validation after a paid run, and a crop-relative
    location from region re-OCR no longer discards the paid result.
  - The agent records the document's real page count (it was always 1), and
    layout features reach the document analysis.
  - Region re-OCR of a PDF page that contains an image no longer crashes the
    process (two copies of the canvas addon were loaded), and JPEG 2000
    images decode instead of coming out blank.
- Templates: a malformed value for a field the preset does not define is
  ignored with a warning instead of failing the document.
- Markdown normalization handles a long run of blank lines in linear time
  (40,000 blank lines took about 5 s).
- Interactive: Ctrl-C at the extract or web prompts exits 130 instead of 2,
  and choosing another provider no longer offers the `OPEN_OCR_MODEL` and
  `OPEN_OCR_THINKING` meant for the ambient one.
- The missing-key message suggests a project `.env` only for the variable
  names a project `.env` can supply.
- Evals: strict CER strips Markdown markers from the reference as well as the
  prediction, so an exact transcription scores 0, and counts characters as
  code points. Table-cell F1 scores label cells such as `Total:`. An invalid
  numeric character reference scores as U+FFFD instead of crashing, and a
  case that cannot be scored is reported as failed instead of aborting the
  run. Scores can differ from earlier reports.
- Distribution:
  - The Homebrew formula installs the packed tarball with Homebrew's
    `std_npm_args`. The old formula linked into Homebrew's temporary build
    directory without installing dependencies, so `open-ocr-cli` failed after
    `brew install`. CI and the release run smoke-test that install.
  - The GitHub Action keeps a supported Node.js the job already set up instead
    of switching later steps to Node.js 22.
  - CI also runs on Node.js 26 (Active LTS since 2026-10-28), including the
    packed install and MCP smoke tests.
  - `.dockerignore` excludes nested `node_modules`, so host-platform native
    addons no longer enter the Docker build context.
- Docs: with `MCP_PROTOCOL_NEGOTIATION` unset, Claude Code can skip the
  2026-07-28 probe of a stdio server for up to 7 days. The README, agent
  guide, and skill now give `MCP_PROTOCOL_NEGOTIATION=auto` as the first fix
  when `/mcp` cannot connect.

[Full comparison](https://github.com/cyanxxy/open-ocr-cli-mcp/compare/v4.4.0...v5.0.0)

## 4.4.0 - 2026-11-01

A security and correctness release. The MCP server now treats its caller as
untrusted relative to the operator who launched it. Although this is a minor
version, some changes below can break existing setups: MCP calls that read or
write outside the server's working directory, or that set routing or prices
through a caller-supplied `configPath`, are now refused. Review the first
section before upgrading. CLI flags behave as before except where noted.

### Changed (review before upgrading)

- MCP: inputs, globs, `schemaPath`, `configPath`, and `outputDirectory` must
  resolve inside the server working directory (real paths, so symbolic links
  pointing out are refused). Launch the server in the documents folder.
  `outputDirectory` may not be inside a hidden directory other than
  `.open-ocr-results`.
- MCP: a `configPath` file may not set `baseUrl`, `apiKeyEnv`, a non-direct
  `gateway`, `cloudflare*` keys, or BYOK settings (`CONFIG_INVALID`). Set a
  custom endpoint in `~/.config/open-ocr-cli/config.json` instead.
- MCP: `maxFiles`, `maxTotalMb`, `maxCostUsd`, `requestsPerMinute`, and
  `concurrency` from the operator's configuration are ceilings; larger caller
  values are lowered with a warning, and `noConfig` no longer removes them.
- Template results with required-field validation errors are `partial`
  (`partialReason: "validation_failed"`, exit 1) instead of succeeded.
- `--max-cost` is enforced on cumulative spend across resumed runs of the same
  output directory. `--overwrite` and `--no-resume` start a new total.
- MCP: a caller's `configPath` or project `.open-ocr-cli.json` may not set
  token prices (`CONFIG_INVALID`), so the operator's cost ceiling cannot be
  defeated by declaring a model free.
- Inputs named like agent instruction files (`CLAUDE`, `AGENTS`, `GEMINI`,
  `copilot-instructions`, and similar) are written as `<name>.ocr.<ext>`, and
  no artifact path segment starts with a dot: `.mcp.png` becomes `_.mcp.json`
  and `.claude/x.png` becomes `_.claude/x.md`, for CLI and MCP runs.
- Kimi defaults to `kimi-k3.1-pro`, Moonshot's current flagship (cheaper than
  `kimi-k3`, which stays available).
- Template mode uses 16384 output tokens unless `--max-tokens` or a request's
  `extraction.maxTokens` says otherwise; a config-file `maxTokens` applies to
  simple and agentic runs only.
- URL fields keep only http(s) URLs or a plain host; anything else, including
  non-URL text, becomes null with a warning.

### Security

- An MCP caller could send any server environment variable as a credential to
  any host by pointing `configPath` at a file that set `baseUrl` and
  `apiKeyEnv`, even with `OPEN_OCR_NO_CONFIG=1`. That is now refused.
- An MCP caller could write artifacts anywhere, for example a new
  `~/.config/open-ocr-cli/config.json` or `~/.claude/CLAUDE.md`.
- The `OPEN_OCR_MCP_CONFIRM` prompt names the destination host and credential
  variable, and the plan hash covers them and the resolved options, so a
  change between approval and run asks again.
- Resolved key values are redacted verbatim (and URL-encoded) from error text,
  hints, and warnings, not only by pattern. Plain-text MCP errors escape
  newlines, control, and bidi characters.
- Config and schema file errors give a position, never file content. Schema
  and MCP config files must be regular files, so a FIFO cannot hang the server.
  Config files over 1 MB are refused.
- Artifact directories are re-resolved right before each write and must stay
  inside the output directory, narrowing symbolic-link swap races.
- Public URL fetches have a 120-second total deadline.
- `glob` 14.0.3 (patched `minimatch`); caller glob length and brace groups are
  bounded under MCP.
- MCP: every request's declared protocol version is checked, not only the
  first (`-32022` otherwise). A malformed confirmation answer gets a JSON-RPC
  `-32602` error.
- Artifact directories are created one level at a time inside the output root,
  so a swapped symbolic link cannot create directories outside it.
- Gemini through Cloudflare BYOK sends the gateway token, never a local
  `GEMINI_API_KEY`, so the stored key is used as configured.

### Fixed

- Markdown output keeps the model's Markdown: heading levels are no longer
  flattened to `##`, blank lines are not doubled, an H1 after leading text is
  not demoted, indented code and nested fences are not read as headings.
  CRLF becomes LF and leading or trailing `<think>` blocks are removed. JSON
  sections carry an optional heading `level`.
- Money values keep their sign after a currency code, as a trailing minus, in
  accounting parentheses, and with U+2212. One separator before exactly three
  digits is read as grouping (`€1.234` is 1234.00, not 1.23) except for
  three-decimal currencies, with a warning either way.
- A preset with fixed columns and no rows gives a header-only CSV with a
  warning instead of failing.
- New `OUTPUT_INVALID` error code (category `output`, retryable) for model
  output that breaks the requested schema, instead of `SCHEMA_INVALID` or
  `PROVIDER_FAILURE`; messages name the failing path or key.
- One tolerant JSON extractor (fenced blocks, surrounding prose, balanced and
  string-aware) serves template, `--schema`, and simple JSON modes.
- Template mode honours `--max-tokens` (default 16384). Truncation hints say to
  raise it. Provider refusals are reported as refusals. `{"sections":[]}` is
  no longer a success.
- Typed preset fields warn on non-ISO dates and bad emails; non-http(s) URLs
  are nulled. Unknown field keys and dropped row columns are listed in
  warnings. Agentic Markdown escapes field values.
- A SIGKILL mid-batch no longer leaves an unresumable directory: entries are
  claimed as `pending` before artifacts are written, manifest writes are
  atomic, and resume cleans stale temp and backup files.
- Resume fingerprints inputs by SHA-256, so same-size, same-mtime edits are
  re-extracted. Entries from 4.3.0 are trusted once and upgraded.
- Resume recognises every artifact a batch wrote, so switching `--format`
  between runs no longer conflicts with the tool's own files.
- `Retry-After` (seconds, HTTP-date, `retry-after-ms`, Gemini retry delay) is
  honoured on 429/503, capped at 60 s. OpenAI `insufficient_quota`, billing
  and credit errors, HTTP 402, and Gemini daily or zero-limit quotas are not
  retried.
- `usage.requests` counts every attempt. Responses without usage are counted
  in `unreportedUsageRequests`; with `--max-cost` and non-zero prices the run
  stops new paid work instead of spending without a measure.
- `--exclude` matches relative to the working directory for directory and glob
  inputs alike and warns when a pattern matches nothing. A symbolic link and
  its target are processed once.
- Batch locks record the process start time, so a reused PID is stale, and
  racing reclaims get `OUTPUT_CONFLICT` instead of `ENOENT`. `status` reports
  lock state, interrupted entries, untracked artifacts, stray temp files, and
  cumulative usage.

- Gemini 429s are classified with the rule Google's gemini-cli uses: per-day
  quotas, `limit: 0`, spending caps, and retry delays over 300 s are terminal;
  per-minute limits are retried. Interactions `quota_exceeded` is terminal.
- OpenAI billing 429s (`credit_balance_exhausted`, organization and project
  spend or usage limits) are not retried; `error.type` is kept.
- OpenRouter tool calls are routable again: `parallel_tool_calls` is no longer
  sent to OpenRouter (no endpoint supports it, so `require_parameters`
  excluded every route) or to Kimi. An OpenRouter in-flight-budget 402 with
  `Retry-After` is retried, and 403 refusals get the refusal hint.
- Strict-schema detection follows OpenAI's and Meta's documented keyword
  rules (`$ref` is allowed for OpenAI; `allOf`, `oneOf`, root composition
  are not for Meta).
- Meta Muse requests send `max_completion_tokens` and image `detail`. Kimi
  accepts HEIC/HEIF images. OpenRouter Gemini 3.8 Flash fallback price is
  OpenRouter's ($0.825 / $4.125). OpenRouter attribution uses
  `X-OpenRouter-Title`.
- `@google/genai` 2.32.0. The SDK's automatic continuation is disabled on
  every Gemini request (generateContent and Interactions), since
  each hop re-bills the input and runs past `--max-cost`; a
  `requires_continuation` stop is reported as truncated output.
- MCP: absolute paths and file names containing `( ) [ ] { } ! ?` are read
  literally; absolute globs are allowed inside the working directory.
- `Rs.500`, `Fr.25`, and `S/.100` keep their magnitude; other separators after
  letters keep the text with a warning. `javascript:1;...` URLs are nulled.
- Tolerant JSON extraction never returns an object nested inside an unclosed
  outer object.
- Batch locks use a locale- and time-zone-independent process start time on
  macOS and BSD; an identity that cannot be read counts as a live lock.
  Leftover temp and backup files older than the lock are cleaned up even when
  their PID was reused.
- `status` audits only paths the batch could have produced, so unrelated
  files in the output directory no longer make it unhealthy.
- Excludes match working-directory-relative paths, so a working directory
  containing braces no longer breaks them. "Matched nothing" warnings apply
  only to command-line or request patterns after a walk ran.
- A batch writes its manifest a handful of times instead of twice per
  document (2000 documents: 4001 writes and 2.6 GB before, 6 writes and 7 MB
  after) with the same crash safety; documents finished in the last second
  before a SIGKILL are extracted again.
- `status` separates documents a killed run had not started ("Not started",
  previous error kept) from those it was writing ("Interrupted"), and says
  when its directory limit left part of the batch unaudited instead of
  reporting it healthy.
- `@modelcontextprotocol/server` and `/client` 2.4.0.
- Docs: Codex needs `CODEX_MCP_PROTOCOL_VERSION` and the `mcp_2026_07_28`
  feature for this server (from Codex source; not yet in its docs); Claude
  Code's 30-minute stdio idle timeout; the full Claude Code runtime list;
  elicitation without an interactive dialog.

[Full comparison](https://github.com/cyanxxy/open-ocr-cli-mcp/compare/v4.3.0...v4.4.0)

## 4.3.0 - 2026-10-29

The 4.2.0 tag was created, but its release run failed before publishing, so
4.2.0 never reached npm, GHCR, or GitHub Releases. 4.3.0 is the first published
release with the 4.2.0 changes listed below it.

### Changed

- Gemini now offers three models: `gemini-3.8-flash` (default),
  `gemini-4-argon`, and `gemini-3.5-flash-lite`. A config or `--model` naming
  any other Gemini model fails with `CONFIG_INVALID`.
  - `gemini-3.7-flash` and `gemini-3.5-flash` were removed because Google now
    routes them to 3.8 Flash and 3.6 Flash.
  - `gemini-3.6-flash` and `gemini-3-flash-preview` were removed (Google
    recommends 3.6 Flash in place of the preview).
  - `gemini-3.1-flash-lite` (shuts down 2027-05-07) and
    `gemini-3.1-pro-preview` were also removed.
- `gemini-4-argon` accepts thinking `low`, `medium` (default), or `high`.
  Cost is estimated at $2 / $0.10 cached / $10 per million tokens through
  2026-11-30, and $4 / $0.20 / $20 from 2026-12-01 (UTC).
- Kimi offers `kimi-k3` (default), `kimi-k3.1-pro`, and
  `kimi-k3.1-pro-highspeed`. The K3.1 models use K3's `low`/`high`/`max`
  effort (default `max`). K2 models (`kimi-k2.7-code`, `-highspeed`,
  `kimi-k2.6`) were removed: Kimi closes them to new accounts on 2026-10-31
  and retires them by the end of December 2026.
- Muse offers `muse-spark-1.3` (default) and `muse-wonder-1.0` (preview,
  `minimal` to `max`). Spark 1.1 and 1.2 were removed; only the 1.3
  contributor variant keeps a built-in price.
- OpenRouter's suggested routes are now only the current models that read
  images and PDFs natively: the three Gemini models, Muse
  Spark 1.3 and Wonder, GPT-6.1 Sol and Terra, GPT-6 Luna and Astra, Claude
  Opus/Sonnet/Haiku 5.5 and Fable 5.1, Grok 4.7, and Mistral Medium 3.5. Each
  route validates thinking against OpenRouter's published efforts and default.
  `moonshotai/kimi-*` routes are no longer suggested (Kimi has no native PDF
  input there); an explicit model ID still works. The OpenRouter eval canary
  and examples use `anthropic/claude-sonnet-5.5`.

### Added

- Evals: an olmOCR-bench subset (ODC-BY 1.0, pinned revision and checksums)
  installed by `npm run evals:setup`. It adds 20 single-page PDFs from old
  scans, multi-column, tiny-text, and table categories, the first public cases
  that exercise native PDF input. Their verified pass/fail checks are scored as
  the new `unit_test_pass_rate` metric through `reference.unitTestsPath`.

### Fixed

- OpenRouter requests send `max_tokens` instead of `max_completion_tokens`.
  Gemini, Muse, and Kimi endpoints list only `max_tokens`, so structured and
  tool requests (which set `require_parameters`) could find no endpoint.
- `kimi-k3.1-pro` used to receive the K2 `thinking` toggle instead of
  `reasoning_effort`.
- Fallback cost estimates: Claude Sonnet 5.5 cached input ($0.10, was $0.20)
  and OpenRouter Kimi K3 (Moonshot's $3 / $0.30 / $15). OpenRouter's reported
  `usage.cost` still takes precedence.
- CI now builds the release notes for the current version on every pull
  request, so a changelog section that the release workflow would reject fails
  before merge instead of after tagging.

[Full comparison](https://github.com/cyanxxy/open-ocr-cli-mcp/compare/v4.1.0...v4.3.0)

## 4.2.0 - 2026-10-28

### Security

These close holes that let a repository you run in act on your behalf. A
project that relied on them now fails with `CONFIG_INVALID` and a hint; move
those settings to your user config, a `--config` file, or flags.

- A project `.open-ocr-cli.json` can no longer set `baseUrl`, `apiKeyEnv`, a
  non-`direct` `gateway`, or any `cloudflare*` key, which let a cloned
  repository send any environment secret and your documents to its own host.
- A project `.open-ocr-cli.json` can no longer set `overwrite`, and its `output`
  must stay inside the project (symbolic links resolved) and outside `.git`.
- A project `.env` supplies only the default provider credentials and gateway
  token, and is never installed into `process.env`. Project `init` keeps the
  default endpoint and key variable; `init --global` configures custom routing.

### Changed

- A lock left by a dead process on the same host is reclaimed automatically
  with a warning; `--force-unlock` remains accepted and is no longer needed.
- `ocr_read_artifact` declares `anthropic/maxResultSizeChars`, so a full chunk
  is not saved to a file by Claude Code.

### Fixed

- A missing input whose name contains glob characters (`Scan (2).pdf`) failed
  silently as a zero-match pattern; it is now `INPUT_NOT_FOUND`.
- A reader closing stdout mid-batch left a stale lock, a partial manifest, and
  no batch summary; the run is now cancelled and cleaned up (exit status still
  `0`).
- `OPEN_OCR_MODEL` and `OPEN_OCR_THINKING` no longer follow `--provider` to a
  different provider, and errors name the variable instead of the flag.
- `--quiet` without `--jsonl` no longer hides failed and partial documents;
  status lines carry the error code and hint.
- Agentic runs that hit the document timeout return their partial fields as
  `time_budget_reached` instead of a `TIMEOUT` failure.
- `doctor --json` reports an unreadable config as a failed JSON check, and
  `status --json` answers failures with a typed JSON error.
- A project `.env` is no longer installed into `process.env`, so in a
  long-lived MCP server a later `noConfig` call cannot inherit its credentials.
- The MCP confirmation prompt is built from a local dry run: it states the real
  document count after folder/glob expansion, the resolved provider/model, and
  the effective cost ceiling, skips the prompt when nothing would be sent, and
  asks again when the plan changes before the confirmed retry.
- MCP error text too long for Claude Code's error limit (which kept only its
  first and last 5,000 characters) becomes a compact list of failures and of
  the artifacts already produced, so they are not re-run; the JSON text mirror
  of a successful result collapses to a summary above 40,000 characters.

[Full comparison](https://github.com/cyanxxy/open-ocr-cli-mcp/compare/v4.1.0...v4.2.0)

## 4.1.0 - 2026-10-03

### Added

- Current Gemini Flash, Meta Muse Spark, and OpenRouter model catalogs with
  model-specific reasoning controls and paid-tier cost estimates.
- Bounded MCP artifact reads for clients without filesystem tools, using SDK 2.3.0.
- Automatic tagged releases and npm publication after successful CI for a
  merged version bump on `main`.

### Fixed

- Resume ownership after failed retries, output file/directory collisions, and
  repeated custom-schema IDs in long-lived MCP processes.
- Agent field correction/validation, active deadlines, and propagation of
  region re-OCR failures while preserving useful partial results.
- Calendar-date and invoice validation, plus safe handling of prototype-named
  fields such as `constructor`.
- Native Gemini custom pricing, per-run cost accounting, and typed URL errors.
- Single-file JSONL extraction includes its content when no artifact is saved.
- Evaluation runs isolate case usage and enforce paired nonnegative price
  overrides, including native Gemini agent continuations.
- Evaluation diagnostics redact configured credentials before logging or
  persisting errors and never echo a misplaced credential selector.
- Evaluation matrix path validation, cancellation, worker cleanup, and missing
  report failures.
- Malformed template values, incomplete provider responses, and oversized or
  cancelled input discovery.
- Dependency advisories and source CLI/eval execution in restricted sandboxes.
- Pin PDF.js 5.5.207 to preserve Node 20.19 support and avoid the affected 5.6
  releases; verify engine-strict package installation and real PDFs on Node 20.

### Changed

- Repository renamed to `open-ocr-cli-mcp`; npm package and executable remain
  `open-ocr-cli`. READMEs and Codex/Claude Code integration guidance rewritten.
- Corrected documentation, skill pagination/config guidance, CLI/MCP help,
  evaluation setup, credential routing/retention, and release instructions.

[Full comparison](https://github.com/cyanxxy/open-ocr-cli-mcp/compare/v4.0.0...v4.1.0)

## 4.0.0 - 2026-09-07

Agent-facing contract changes. Protocol v2 schemas, the `run`/MCP surfaces,
and the direct CLI's JSONL stream change together; there is no compatibility
branch.

### Fixed

- Restore the CI dependency audit by updating `fast-uri`, `html-to-text` /
  `deepmerge-ts`, `@humanfs/node`, and `fflate` to patched releases. Remove the
  obsolete advisory exception and clean up workflow shell lint findings.

- Keep every logger level on stderr so development logging cannot corrupt machine output.
- Keep MCP discovery private to the client because it includes the server cwd;
  clamp progress to its total and describe artifact replacement in tool annotations.
- Honor cancellation during document-start events and join failed worker pools
  before releasing the output lock.
- Fail closed when an agent operation rejects with an undefined or non-Error reason.
- Smoke-test the installed package's MCP stdio entry point as well as the CLI.

### Breaking changes

- `extract --jsonl` emits protocol v2 lifecycle events, the same stream as
  `run --response-format jsonl`. The CLI-native `document`/`summary`/`error`
  record family carrying `"version": 1` is gone.
- `run.result` carries a required `warnings` array; the failure envelope and
  `run.failed` carry an optional one. A new `run.warning` event with a
  required `message` joins the event stream.
- An agentic document's JSON artifact and inline `content.json` are the typed
  `result-v2.schema.json#/$defs/agenticResult` shape instead of the engine's
  raw `AgentMemory`. The step trace remains in the `agent-steps` artifact.
- `capabilities.limits` drops `batchFiles` and `concurrency` and adds
  `request`, the `min`/`max` of every numeric request field.
- `delivery.resume` defaults to `true` only when `delivery.outputDirectory` is
  set. The per-run default directory can never match an earlier run, so
  resume is off there unless requested.
- Option errors on `run` and MCP name request fields (`execution.concurrency`,
  `extraction.thinking`) instead of `extract` flags.
- MCP: `ocr_run_agentic` no longer accepts `instructions`, which agentic mode
  never read.

### MCP

- New `ocr_capabilities` tool returning the capabilities document and the
  server's `workingDirectory`; the same directory is stated in the server's
  `instructions`. Tool descriptions say that calls block for the whole batch.
- `ocr_extract` accepts an inline `schema`, `detectImages`, `detectMath`,
  `hidden`, and `exclude`.
- Progress notifications count finished documents against a `total` instead
  of relaying a sequence number.
- A client that cannot form-elicit under `OPEN_OCR_MCP_CONFIRM=1` is answered
  with `MissingRequiredClientCapability` (`-32021`) naming `elicitation.form`.
- The inline-delivery text-block summary is documented as a deliberate
  departure from the tools specification's mirroring SHOULD.

### Machine protocol

- Warnings the run could not honour in full — ignored mode-scoped fields,
  discovery skips, a resume that cannot match, schema compatibility — reach
  the result and the event stream, not only stderr.
- Every numeric request bound is declared once in `packages/cli/src/limits.ts`
  and enforced by the schema, the option resolver, the MCP tool schemas, and
  `capabilities` alike; a test guards the schema against drift.
- Protocol requests no longer round-trip validated numbers through strings.

[Full comparison](https://github.com/cyanxxy/open-ocr-cli-mcp/compare/v3.0.1...v4.0.0)

## 3.0.1 - 2026-08-14

This patch completes the CLI-only repository restructure and tightens its
machine-facing output, MCP, retry, packaging, and release contracts.

### Fixed

- Closed stdout pipelines now exit cleanly without swallowing unrelated
  provider or filesystem `EPIPE` failures.
- Agentic partial results now carry a typed `partialReason` and `nextAction` in
  direct JSONL, protocol v2, and MCP results.
- Provider and agent retries share one bounded exponential-backoff calculation,
  including delay-free test runs.
- Atomic-write cleanup failures preserve both the original write error and the
  cleanup error through `AggregateError`.

### Added

- A published Draft 2020-12 schema for the direct `extract --jsonl` v1 stream,
  available through `open-ocr-cli schema jsonl-v1` and npm package assets.
- Modern MCP clients use the same typed `{ "type": "path", "path": "…" }`
  local-input objects as protocol v2, and removed `initialize` handshakes receive
  an actionable modern-revision diagnostic.

### Removed

- The React/Vite web application is gone from this repository and now lives in
  its own codebase. With it went the Vite build, Tailwind, Zustand stores, the
  React component tree, the browser file/crypto helpers, and the Netlify/Vercel
  deployment configuration. `npm run dev`, `npm run build`, and `npm run preview`
  no longer exist; the repository builds only the CLI.
- Constants that only the web UI consumed: `UI_TIMING`, `STORAGE_KEYS` and its
  `StorageKey` type, and `FILE_CONSTRAINTS.MAX_SIZE`, `MAX_SIZE_LABEL`,
  `ACCEPTED_IMAGE_TYPES`, `ACCEPTED_DOCUMENT_TYPES`, and `ACCEPTED_MIME_TYPES`.
  The size/page limits, the two supported-MIME-type lists, and
  `maxFileSizeForMime` are unchanged.

### Changed

- The shared OCR engine moved from `src/lib` into `@open-ocr/engine`
  (`packages/engine`), a private, source-only workspace package that is never
  published. The CLI bundles it at build time, so the npm tarball is unaffected.
  Consumers import it as `@open-ocr/engine/<subpath>`; `tsconfig.src.json` is
  replaced by `packages/engine/tsconfig.json`, which still omits the DOM
  libraries so a browser API cannot reach the engine.
- The coverage gate was raised to the engine + CLI surface — 83% statements,
  74% branches, 89% functions, 87% lines — now that the untested React UI no
  longer drags the measurement down.
- The `audit-ci` allowlist is empty. `GHSA-mh99-v99m-4gvg` was only reachable
  through `eslint-plugin-react`, which left with the web app, so the security
  gate passes with nothing suppressed.
- `SECURITY.md` documents environment-variable-only credential handling. The
  browser `localStorage` key storage it previously described belonged to the
  removed web app; rotate any key entered into a deployment built from an older
  revision.

[Full comparison](https://github.com/cyanxxy/open-ocr-cli-mcp/compare/v3.0.0...v3.0.1)

## 3.0.0 - 2026-08-11

`open-ocr-cli` 3.0 establishes the project contract.

### Breaking changes

- Version 3 is a clean contract with no migration or fallback paths for earlier
  project interfaces.
- MCP requires revision `2026-07-28`.
- The machine interface requires protocol v2.
- The executable and configuration namespace are `open-ocr-cli`.
- Direct extraction uses `open-ocr-output`, `.open-ocr-manifest.json`, and
  `.open-ocr.lock`.
- A batch output directory written by 2.x is not readable by this release.
  `status` and `--resume` require `provider` and `gateway` in
  `batch-summary.json`, which 2.x omitted for Gemini runs, and the metadata
  filenames changed. Re-run the extraction into a fresh output directory; both
  surfaces report `INPUT_INVALID` with that instruction rather than failing
  obscurely.
- `--include-thoughts` is removed. Use `--progress standard` (or
  `extraction.progress`), which is what the flag mapped to.
- `--resume` no longer skips documents recorded as `partial`. A partial document
  produced less than the extraction asked for, so it is re-extracted rather than
  accepted; a resumed batch that previously reported success while stranding the
  shortfall now does the remaining work and bills for it.
- `--retries` / `execution.retries` and `--verbose` are now mode-scoped and
  reported as ignored outside the modes that consume them. Agentic runs already
  performed a single outer attempt regardless of `--retries`; that is now stated
  instead of silent.
- `web` ignores a `format` of `csv` or `all` inherited from a configuration file
  and uses Markdown. Previously such a config failed the run.
- `OcrErrorType` drops `NETWORK_ERROR`, `RATE_LIMIT`, and `INVALID_RESPONSE`.
  Nothing constructed them; network and rate-limit failures arrive as provider
  errors carrying a status and are typed from that.

### MCP

- Serves Model Context Protocol revision `2026-07-28` over stdio.
- Uses stateless discovery, per-request client capabilities, cache hints,
  resource links, and signed multi-round-trip confirmations.

### Machine protocol

- Accepts and emits protocol v2 requests, results, lifecycle events, errors,
  and capabilities.
- Publishes Draft 2020-12 schemas for every machine payload.
- Supports inline and reference delivery with typed agent progress.

### CLI

- Installs the `open-ocr-cli` executable.
- Reads configuration from `~/.config/open-ocr-cli/config.json`,
  `./.open-ocr-cli.json`, or an explicit `--config` path.
- Writes direct extraction artifacts to `open-ocr-output` with
  `.open-ocr-manifest.json` and `.open-ocr.lock` metadata.
- Supports Gemini, Kimi, Muse, OpenRouter, generic OpenAI-style endpoints, and
  Cloudflare AI Gateway.

### Distribution

- Publishes the `open-ocr-cli` npm package, GitHub release artifacts, container,
  Homebrew formula, agent skill, and GitHub Action from one release commit.
- Upgrades PDF.js and transitive dependencies to patched versions so the
  release security gate reports no known vulnerabilities.

[Full comparison](https://github.com/cyanxxy/open-ocr-cli-mcp/compare/v2.7.0...v3.0.0)
