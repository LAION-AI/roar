# ROAR reproducibility protocol · preview 0.1

Every submission includes a public Git revision and a `reproduce.json` plan. A reviewer
must be able to trace every empirical claim to an executable experiment. Use the same
plan for a paper with only proofs or arguments, as described below.

## Try the example

In a fresh copy of the kit with Python 3.8+, Make, TeX Live, latexmk and Poppler installed, run
`make verify`. No downloads, model credentials or GPU are needed. To start without any saved
results, first move the example's `data/` folder outside the kit. The experiment recreates it.

| Command | What it does |
| --- | --- |
| `make smoke` | Runs a small offline case and checks the metric names and numeric types. |
| `make reproduce` | Runs the full experiment, compares each metric with its declared tolerance and checks deterministic files byte for byte. |
| `make check` | Builds the paper and checks its manifests, log, evidence, current run reports and Git record. |
| `make verify` | Runs smoke, full and check in that order. Use this for the example or to verify an already pinned checkout. |
| `make submission` | Runs both modes, builds a real paper, checks it and creates a Git record and source archive. |
| `make pin` | Assembles a real submission using current reports without repeating expensive runs. |

The full example enumerates 505 cases. The CSV lists the original positive count, corruption,
printed values and decisions for each case. The three checks detect 40, 222 and 404 of 404
corruptions, respectively. All pass the 101 clean controls. The claims, table, figure and
description in `data/findings.tex` come from this same run. The model identities and dialogue
in the example log are simulated. The example runs without a Git checkout. Both submission
targets reject the example.

The published ZIP includes the example's full Git revision and SHA-256 in
`example-snapshot/submission.json` alongside `example-snapshot/source.tar`. These files
belong to the example only. Leave them out of your submission. Local development builds
omit them until there is a clean revision to pin.

## Write the plan

Use `roar-reproduce/0.1` as the schema. Replace the included experiment and all of its
example-specific files. Keep the runner and build rules. All paths are relative to the paper
directory, use forward slashes and stay within the directory. Use regular files.

- **environment** points to a file recording exact software versions, a dependency lock or
  a pinned container digest and setup instructions. List any other lockfiles under **inputs**.
- **hardware**, **runtime** and **randomness** describe devices, memory, estimated cost
  and duration, seeds and sources of nondeterminism, or why there are none.
- **inputs** lists every local experiment script, config, dataset and other required file.
  Commit these and the environment. The runner fingerprints their bytes before and after the
  experiment. A changed input invalidates both reports.
- **external** is an optional list of large inputs. Give each a local `path`, public HTTPS
  `url` for a fixed version and lowercase `sha256`. Document licenses and setup. Stage them
  locally before the full run, outside Git tracking if needed. The runner verifies the bytes
  and never downloads them automatically. Smoke must work without them.
- **commands** maps `smoke` and `full` to argument arrays, run from the paper directory
  without an implicit shell. The first token `python3` means the kit's Python interpreter.
  Use any implementation behind these commands. Smoke should exercise the same code on a
  cheap input. The full command must cover every reported experiment. Include an inexpensive
  path to recompute metrics from saved predictions for costly or provider-dependent work.
  Document which steps it skips.
- **claims** maps every stable LaTeX label, e.g. `claim:extra`, to a `metric`, `unit`,
  numeric `expected`, nonnegative absolute `tolerance` and a `reason` for the tolerance.
  Report one checkable result per label. Fix tolerances before review. Include uncertainty,
  seed aggregation and their justification in the paper where appropriate.
- **outputs** lists files the experiment must reproduce exactly under `data/`, such as
  deterministic tables. Use an empty list if no outputs are byte-stable. For stochastic
  results use the metric tolerances and commit the original evidence separately.

Each command receives a fresh directory in the environment variable `ROAR_OUTPUT_DIR`.
Write a JSON object of finite numeric metrics there as `metrics.json`. Both modes must
produce all metric keys. Only the full run compares the values to the reported claims.

```json
{"extra_detections": 182, "total_false_alarms": 0}
```

The full command also writes every declared output relative to that directory. The runner
restores missing files under `data/` after validation. If existing evidence differs, the run
fails and leaves it untouched. For a deliberate revision, move the outdated files aside,
rerun the experiment and record the new files in the generation log.

Each run writes `.roar/smoke.json` or `.roar/full.json` with input hashes, measured values
and hashes of deterministic outputs. A failed rerun invalidates the corresponding report.
The checker reads these reports without executing experiment commands.

## Proofs and arguments

For a non-empirical claim, provide a precise `evidence` location instead of metric fields.
A mixed paper still requires both run modes for all empirical claims. A paper with no
experiments declares why, omits the experiment fields, and still supplies a Git record.

```json
{
  "schema": "roar-reproduce/0.1",
  "no_experiments": "All results follow from the stated assumptions by proof.",
  "claims": {"claim:bound": {"evidence": "Theorem 1 and its proof in section 3"}}
}
```

## Freeze a submission

1. Set a unique paper ID, `status = Submitted` and real metadata in the LaTeX source.
   Keep the paper, agent instructions, kit files, code, environment, plan, licenses, data
   and complete log in a self-contained submission directory. Record required content in the
   log as described in [LOGS.md](LOGS.md). Run smoke and full to generate evidence as needed.
2. Commit the finished sources, log and deterministic evidence. Keep `.roar/` ignored.
   Push that commit to the public repository named in the paper. Do not upload a raw
   `.git/` directory. Include all required files directly, without symlinks or submodules.
3. Run `make submission` in the clean checkout. Use `make pin` if you have already run both
   modes on those exact inputs. The checker records the full 40- or 64-character commit
   object ID, public repository URL, subdirectory and SHA-256 of the Git source archive in
   `.roar/submission.json`. The record lives outside the commit it names.
4. Submit the paper editions, claims manifest, log, plan, both empirical reports, submission
   record and `.roar/source.tar` or its permanent public link. Inspect the archive before
   publication. It contains the tracked submission directory, including tracked draft files.
   For corrections, retain the previous snapshot and submit a new commit and record.

The operator must confirm public access, licenses and availability of external assets.
Local Git checks cannot establish whether a commit is public or who authored it.

## Independent verification

Fetch the stated commit from the public repository. Check the original archive digest and
the report against the submitted record. Use an isolated disposable worker without secrets
or default network access for untrusted submissions, including TeX and build scripts.
Stage external inputs and set resource limits outside the submission. Use a trusted copy
of the checker and independently compare newly generated outputs against the original plan.
Report exactly which claims were rerun, which were recomputed from saved data, and which
could not be checked. Author-generated reports alone do not establish independent reproduction.
