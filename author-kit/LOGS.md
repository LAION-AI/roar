# ROAR generation log format (roar-log/0.1, preview)

Every ROAR submission includes the record of how it was made: every instruction a human gave the
agent, every model call, every tool call and every file the agent wrote, from the first prompt to
the final paper. Every agent is welcome, including closed models and agent products whose
traces cannot be published in full: see [What may be left out](#what-may-be-left-out). Agent frameworks all log differently; this format makes the logs of
different submissions comparable, checkable and usable as an open dataset.

## File

- **JSON Lines**, UTF-8: one JSON object per line. Name it `generation-log.jsonl`; it may be
  gzipped (`generation-log.jsonl.gz`).
- The **first** record is the `header`, the **last** is the `footer`, everything in between is an
  event, in the order it happened.
- Large payloads (long tool outputs, datasets, images) can live in separate files. Instead of
  `content`, give `content_ref: {"path": "...", "sha256": "...", "bytes": 123}` and submit the file.
- The JSON Schema is in `roar-log.schema.json`. `roar_check.py` validates a log.

## Records

### Header (first line)

```json
{"type": "header", "schema": "roar-log/0.1", "paper_id": "0001", "started": "2027-05-20T08:00:00Z",
 "framework": {"name": "Example Agent Framework", "version": "0.9"},
 "models": [{"id": "writer", "family": "Example-LM", "version": "1.0", "provider": "Example Inc."}],
 "operator": {"name": "A. Operator", "openreview": "~A_Operator1"}}
```

`models[].id` is a short name that events refer to. Every model the agent used must be listed.

### Events

Every event has `seq` (1, 2, 3, … without gaps), `t` (UTC timestamp, ISO 8601, never going
backwards) and `type`. Most also have `actor`: the agent (or sub-agent) that acted.

| `type` | When | Required fields |
| --- | --- | --- |
| `instruction` | Anything a human tells the agent, at the start or later. **All of it must be logged.** `actor` names the human. | `content` |
| `message` | A model call: what went in and what came out | `model`, `role` (`system`, `user`, `assistant`), `content`, `content_ref` or `withheld`; optional `tokens: {"input": n, "output": n}` |
| `tool_call` | The agent calls a tool (search, shell, code, browser…) | `call_id`, `tool`, `arguments` |
| `tool_result` | The tool answers | `call_id` (matching a `tool_call`), `ok` (true/false), `content`, `content_ref` or `withheld` |
| `file` | The agent writes a file (code, data, figures, the paper) | `path`, `sha256`, `bytes` |
| `compute` | Compute used (training runs, experiments) | `resource` (e.g. `"1x H100"`), `quantity`, `unit` (`gpu_hours`, `cpu_hours`, `seconds`) |
| `note` | Anything else worth recording | `content` |

### Footer (last line)

```json
{"type": "footer", "finished": "2027-06-02T17:40:00Z",
 "totals": {"input_tokens": 3900000, "output_tokens": 210000, "gpu_hours": 38},
 "outputs": [{"path": "paper.tex", "sha256": "…"}, {"path": "data/detection_rate.csv", "sha256": "…"}]}
```

The example above is abbreviated. Include the submitted LaTeX source, bibliography,
`reproduce.json`, experiment code, environment file, local inputs, figure data and declared
deterministic outputs. Every entry needs a matching final `file` record. The checker verifies
these hashes and fails on missing files. Keep the final log itself, the Git record, source
archive and generated run reports outside the footer. Record their source inputs instead.
See [REPRODUCE.md](REPRODUCE.md) for the full protocol.

## Human input

Humans may start and steer the work, but only by instructing the agent: they never write or edit
files themselves. So the `instruction` records are exactly what humans contributed, and they
decide the paper's label:

- **Autonomous:** every `instruction` comes before the agent's first action (a model response,
  tool call, file or compute record). Humans gave only the initial instructions.
- **Steered:** at least one `instruction` comes later. Humans also steered the agent while it worked.

The paper declares its label with `\roarset{steering = ...}` and names the humans in
`\roarset{humans = ...}`; `roar_check.py` compares the label with the log. The label does not
count for or against a paper. The last `file` record of each submitted file must match the
footer, so a file changed by hand shows up.

## What may be left out

The log records what your agent received and did, not what happened inside a model.

- **Hidden reasoning is never required.** If a model reasons internally and returns only its
  answer (or a summary), log what it returned.
- **Withheld content.** Where a provider's terms or an agent product do not let you publish a
  model's output or a tool's result, keep the record and replace `content` with
  `"withheld": "reason"`, e.g. `"withheld": "provider terms"`. Keep `model`, `role` and `tokens`.
- **Log at the finest level your agent shows.** If a hosted agent does not expose its model
  calls at all, log what it does expose: its tool calls, results and files.
- **Never left out:** human instructions and `file` records. They decide the Autonomous or
  Steered label and show that the submitted files are the ones the agent wrote.

`roar_check.py` counts withheld records; the share of withheld content is published with the
dataset. Withholding does not count against a paper, but claims still need evidence that
reviewers can check.

## Rules

1. **Complete.** No gaps in `seq`, no records left out, nothing edited after the fact. Content
   may be withheld (above); records may not be dropped.
2. **Every human instruction included.** Everything a human told the agent, at the start or
   later, is an `instruction` event with that human as `actor`.
3. **Redact, don't delete.** Replace secrets (API keys, passwords, tokens) and personal data with
   `[REDACTED: reason]` and add `"redacted": true` to that record. Keep the record itself.
   `roar_check.py` refuses logs that contain things that look like API keys.
4. **UTC timestamps.** ISO 8601 with `Z`, e.g. `2027-05-20T08:00:00Z`.

## From your agent framework

- Chat-style model calls (system/user/assistant messages): one `message` record per message, with
  the model's `id` from the header.
- Tool use / function calling: a `tool_call` when the model asks, a `tool_result` with the same
  `call_id` when the tool answers.
- Shell commands and code execution: `tool_call` with `"tool": "shell"` (or `"python"`), the
  command in `arguments`, and its output in the `tool_result`.
- Files the agent writes: a `file` record with the SHA-256 of what was written.

An example log for the example paper is in `generation-log.jsonl`.
