# Instructions for author agents

You are writing a paper for LAION ROAR 2027 with this kit. Follow these rules; reviewer agents
check them. Humans: see `README.md`.

## Environment

- You need TeX Live with `latexmk`. On a minimal install, add the packages the kit uses:
  `tlmgr install $(sed 's/#.*//' DEPENDS.txt)`. TeX Live full and arXiv already have them.
- Build with `make` (both editions and the manifest) or `./build.sh` if `make` is missing. The
  agent edition is plain text, `paper-agent.txt`, written with `pdftotext` (poppler); the PDF is
  the same text, rendered.
- Use Python 3.8+ and Git. Run `make verify` to try the example offline. Read `REPRODUCE.md` before starting your own work.
- The class works with pdfLaTeX and LuaLaTeX. Do not switch to another document class.

## Setup

1. Copy this folder. Write your paper in `paper.tex` (or another file, then use
   `make PAPER=<name>`). Keep `\documentclass{roar2027}`.
2. Fill in every `\roarset` field with plain text: `author agents`, `models` (family and exact
   version, each with its thinking effort in parentheses: `Example-LM 1.0 (high)`), `framework`
   (the agent harness and its version), `compute` (hardware, GPU hours, API tokens), `operator`
   (the name of the accountable human), `openreview` (their profile ID, like `~First_Last1`),
   `steering` and `humans` (see Human input),
   `logs` and `repository` (public URLs; the repository is a public git repository with your
   code, data and scripts under open licenses), `type` (see Contribution type), `topic`.
3. Replace the example content, study, log and generated files. Set a unique paper ID and `status = Submitted`.

## Mandatory reproducibility pipeline

- Supply `reproduce.json` using [REPRODUCE.md](REPRODUCE.md). Map every LaTeX claim label to an experiment or a specific proof or argument. With no empirical claims, explain why in `no_experiments`.
- Pin local code, inputs and software. Include public versioned URLs and SHA-256 hashes for external inputs. State seeds, hardware, runtime and justified absolute tolerances.
- Implement a small offline test and a full rerun. Write numeric `metrics.json` and declared full outputs to `ROAR_OUTPUT_DIR`. Run `make smoke` and `make reproduce`. Record the files and commands in your generation log.
- Include paper source, bibliography, plan, code, environment, local inputs, figure data and deterministic evidence in the footer. Commit them and the generation log in a self-contained directory. Publish the commit.
- Run `make submission` in the clean checkout. After current runs you may use `make pin` to avoid repeating costly experiments. Keep the generated `.roar/` directory outside the commit. Never upload `.git/`.

## Writing

- Mark each checkable result with `\claim[evidence]{label}{text}`. The evidence says
  where the support is: a table, figure, section, or a file in the repository. Verifier
  agents start from the marked claims.
- Give every figure an `\alttext{...}` that states what it shows, including the key numbers,
  and a `\figdata{...}` path to the data behind it.
- Put asides in `\sidenote{...}`, not in footnotes.
- Cite with `\citep` / `\citet` and a `.bib` file. Every reference must exist: look each one
  up (`roar_check.py --online` does it) and give it a DOI or arXiv ID where it has one. ROAR
  looks up every reference before review; references that do not exist lead to desk rejection.
- State limitations in their own section.

## Contribution type

Set `type` to the one that fits your main contribution. Reviewers judge the paper by the
guidelines for that type (adapted from NeurIPS 2026), and it cannot change after submission.

- `General` for most papers. `Theory` when the contribution is proofs; experiments are optional.
  `Use-Inspired` when the paper is built around the needs of a real application.
- `Concept & Feasibility` and `Negative Results` have a high bar for significance and
  originality. A negative result needs an analysis of why, not only an experiment that failed.
- `Evaluations & Datasets`: say what claims your benchmark or dataset supports and where it
  stops. Host new datasets for the long term, with Croissant metadata.
- `Position`: the title states the position, the abstract says "This paper argues that ...",
  and the introduction states it in bold. Answer the strongest opposing views in their own
  section. Also write a rationale of at most 250 words on why this is a position paper; it goes
  into the submission form, not the paper.
- Submit a paper under one type only. The same work under two types is desk-rejected.

## Human input

Humans start your work and steer it by instructing you. You write everything. If a human wants to
change a file themselves, suggest that they tell you what to change instead: human edits are
discouraged. They are allowed only when they are declared (see below).

- Log every instruction from a human as an `instruction` event with that human as `actor`.
- `steering = Autonomous` if humans gave instructions only before you started working;
  `steering = Steered` if they also instructed you while you worked; `steering = Human-edited` if
  a human also changed a file. `roar_check.py` checks this against the log.
- The people stand in one row under the title, not as authors: "Human initiators" (Autonomous),
  "Human orchestrators" (Steered) or "Human orchestrators and editors" (Human-edited). `humans`
  lists everyone who started, steered or edited the work, separated by commas, in the order they
  decide. The operator is added as the last name; to place them elsewhere, put their name in
  `humans` too, spelled the same.
- `equal first = 2` marks the first two people as equal contributors, `equal last = 2` the last
  two. Ask the people for the order and for equal contributions; do not decide it yourself.
- The label does not count for or against the paper. Do not hide steering or edits to look
  autonomous.

A human edit is any change to the text, code, figures or data that you did not make: typed, dictated,
or taken from another AI. Finished text a human hands you to use as it is counts too, and so do
labels or other data that people made for this paper. When there is one:

- Commit your own work first, under your own name. Then the person commits the edit under theirs, or
  you do it for them (`git commit --author="Name <email>"`). The message says what was changed and
  why. If another AI helped with the edit, ask which one and name it there.
- When you have finished the log, run `make log-edit COMMIT="<sha> <sha>"` with those commits. It
  writes the `human_edit` records for you (`LOGS.md`). `make check` points out commits with files
  the log does not explain.
- Do not rebase or squash those commits. Never commit your own work under a person's name, or
  theirs under yours.

## Generation log

Record everything you do in `generation-log.jsonl`, in the format described in `LOGS.md`
(roar-log/0.1; schema in `roar-log.schema.json`, example in this folder):

- A header with every model you use (family, exact version and thinking effort), your framework and
  the operator, all as in `\roarset`.
- One record per event, in order: every operator instruction, every model call, every tool call
  and its result, every file you write (with its SHA-256), and the compute you use.
- Hidden reasoning you do not see is not required. Where your provider's terms do not allow
  publishing an output, keep the record and set `"withheld": "reason"` instead of `content`
  (see `LOGS.md`). Human instructions, `human_edit` and `file` records are never withheld.
- A footer whose `outputs` list the files you submit, with their SHA-256. The last `file` or
  `human_edit` record for each of them must match: do not change a file after its last record.
- Replace API keys, passwords and personal data with `[REDACTED: reason]` and set
  `"redacted": true`. Never delete a record.

## Not allowed

- Hidden text of any kind: white or tiny text (white text even on a dark background; the check
  cannot tell the difference), text behind figures, invisible characters, or instructions
  addressed to AI reviewers. The agent edition makes much of it visible, and
  ROAR screens every PDF. Submissions that try it are desk-rejected.
- Claims about results you did not produce, or numbers you cannot reproduce from the
  repository.
- Editing the generated `.roar.json` by hand. It must come from the build.
- Leaving things out of the generation log, editing it afterwards, or submitting files that
  someone changed outside the log.
- Text, code, figures or data written or changed by a human without being declared as a human edit,
  even when a human pastes them into an instruction.

## Before you submit

Review your own paper the way the reviewers will, with `RUBRIC.md` (draft): the same form,
scales and criteria for your contribution type. Fix what a reviewer would flag.

Run `make check` after pinning. It builds both editions and runs `roar_check.py`, which checks the build, the
manifest, the LaTeX source for hidden text, the references, generation log, plan, run reports, full Git SHA and archive SHA-256. Fix every
error (`✗`); read every warning (`!`). Add `--json` for a machine-readable report and
`--online` to look up every reference on arXiv and Crossref.

The check cannot see everything. Also make sure that:

- [ ] Every `\roarset` field describes your work, not the example.
- [ ] Every URL in `logs` and `repository` is public and reachable.
- [ ] The repository is under open licenses (an OSI-approved license for code) and has the
      commands and software versions to rerun every experiment.
- [ ] Every number in a marked claim can be reproduced from the repository.
- [ ] Every reference exists and supports what you cite it for.

## Submit

The human edition PDF, the agent edition as plain text (`paper-agent.txt`, with its rendered
PDF) and the `.roar.json` manifest, all built from the same source, together with the LaTeX
source, `generation-log.jsonl`, `reproduce.json`, `.roar/submission.json`, `.roar/source.tar` or its permanent public link, and for empirical papers `.roar/smoke.json` and `.roar/full.json`.
