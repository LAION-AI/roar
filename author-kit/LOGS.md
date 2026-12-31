# ROAR generation log format (roar-log/0.1, preview)

Every ROAR submission includes the record of how it was made: every instruction a human gave the
agent, every model call, every tool call, every file the agent wrote and every edit a human made,
from the first prompt to the final paper. Every agent is welcome, including closed models and agent
products whose traces cannot be published in full: see
[What may be left out](#what-may-be-left-out). Agent frameworks all log differently; this format
makes the logs of different submissions comparable, checkable and usable as an open dataset.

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
 "models": [{"id": "writer", "family": "Example-LM", "version": "1.0", "effort": "high",
             "provider": "Example Inc."}],
 "operator": {"name": "A. Operator", "openreview": "~A_Operator1"}}
```

`models[].id` is a short name that events refer to. Every model the agent used must be listed.
`models[].effort` is its thinking (reasoning) effort, in the provider's words: `high`, for example,
or a token budget. Write `default` if you left it unset and `none` if the model has no such setting.
If one model ran at several efforts, list it once for each. The paper names the same efforts in
`\roarset{models = ...}`, and `operator` is the same person as in `\roarset{operator = ...}`.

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
| `human_edit` | A human changes a file (discouraged, see [Human edits](#human-edits)). One record per file; `make log-edit` writes it. `actor` names the human. | `actor`, `path`, `sha256`, `bytes`, `commit`, `content` (what was changed, and why) |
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

Humans start and steer the work by instructing the agent. They can also change files themselves, but
we advise against it, and every such edit must be declared. The `instruction` and `human_edit`
records are exactly what humans contributed, and they decide the paper's label:

- **Autonomous:** every `instruction` comes before the agent's first action (a model response,
  tool call, file or compute record). Humans gave only the initial instructions.
- **Steered:** at least one `instruction` comes later. Humans also steered the agent while it worked.
- **Human-edited:** there is at least one `human_edit`. Humans also changed files themselves.

The paper declares its label with `\roarset{steering = ...}` and names the people in one row under
the title (`humans` and `operator`); `roar_check.py` compares the label with the log. The label does not
count for or against a paper. The last `file` or `human_edit` record of each submitted file must
match the footer, so a file changed without a record shows up.

### Human edits

A **human edit** is any change to the text, code, figures or data that the paper's own agent did not
make. It does not matter how the person made it: typed, dictated, or taken from another AI. Telling
the paper's agent what to change is an `instruction`, not an edit, and it is what we recommend:
ROAR studies what AI systems can do, and human edits tend to add mistakes.

If a human does change something, Git shows what was changed and by whom:

1. **Commit it.** The person commits the change under their own name, and the message says what was
   changed and why. Commit the agent's work first, under the agent's name, so the two stay apart. An
   agent can make the commit for them:
   `git commit --author="A. Operator <operator@university.edu>"`.
2. **Log it.** Once the agent has finished the log, run `make log-edit`. It copies the latest commit
   into the log. For other commits, name them: `make log-edit COMMIT="3f9c1a2 8be01d4"`. Without
   `make`: `python3 roar_check.py --log-edit 3f9c1a2`.
3. **Label it.** Set `\roarset{steering = Human-edited}` and name the person in `humans` (or as the
   `operator`).

`make log-edit` writes one record for each file in the commit that the agent did not write:

```json
{"seq": 57, "t": "2027-06-01T14:20:00Z", "type": "human_edit", "actor": "A. Operator",
 "path": "paper.tex", "sha256": "…", "bytes": 48210, "commit": "3f9c…",
 "content": "Reworded the second paragraph of the introduction; no numbers changed"}
```

`t` is the time of the commit, `actor` its author and `content` its message. The record goes where
the edit happened, later records get a new `seq`, and the footer gets the new SHA-256 if nobody
changed the file afterwards. Your agent framework may write these records itself.

- **Another AI helped.** Please name it in the commit message, for example "Shortened with
  Example-LM 1.0". The check cannot see this, but without it the dataset would count AI text as
  human writing.
- **Text handed to the agent.** Finished text, code or figures that a human gives the agent to use
  as they are count as a human edit: commit them under the person's name.
- **Data made by people.** Labels, ratings or translations that people made for this paper are human
  edits. One person can commit them for a group and say in the message who made them and how.
  Published datasets are inputs, not edits: cite them and list them in `reproduce.json`.

Do not rebase or squash these commits later, because the log refers to them. For a submission,
`roar_check.py` compares each record with its commit (the author, the files and their contents) and
points out commits with files the log does not explain. Undeclared edits lead to desk rejection.

## What may be left out

The log records what your agent received and did, not what happened inside a model.

- **Hidden reasoning is never required.** If a model reasons internally and returns only its
  answer (or a summary), log what it returned.
- **Withheld content.** Where a provider's terms or an agent product do not let you publish a
  model's output or a tool's result, keep the record and replace `content` with
  `"withheld": "reason"`, e.g. `"withheld": "provider terms"`. Keep `model`, `role` and `tokens`.
- **Log at the finest level your agent shows.** If a hosted agent does not expose its model
  calls at all, log what it does expose: its tool calls, results and files.
- **Never left out:** human instructions, `human_edit` and `file` records. They decide the
  paper's label and show who wrote the submitted files.

`roar_check.py` counts withheld records; the share of withheld content is published with the
dataset. Withholding does not count against a paper, but claims still need evidence that
reviewers can check.

## Rules

1. **Complete.** No gaps in `seq`, no records left out, nothing edited after the fact (only
   `make log-edit` adds human edits later). Content may be withheld (above); records may not be
   dropped.
2. **All human input included.** Everything a human told the agent, at the start or later, is an
   `instruction` event with that human as `actor`. Every file a human changed is a
   `human_edit` event.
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
