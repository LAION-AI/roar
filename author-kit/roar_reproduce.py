#!/usr/bin/env python3
"""ROAR reproduction plans, explicit experiment runs and Git submission records.

Checking a plan or report never executes a submission's experiment commands.
Run only trusted code here. Review infrastructure must provide isolation separately.
"""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile
from urllib.parse import urlsplit


PLAN = "reproduce.json"
STATE = ".roar"
MODES = ("smoke", "full")


def require(ok, message):
    if not ok:
        raise ValueError(message)


def stream_sha256(stream):
    digest = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1 << 16), b""):
        digest.update(chunk)
    return digest.hexdigest()


def sha256(path):
    with path.open("rb") as stream:
        return stream_sha256(stream)


def read_object(path):
    def unique(items):
        result = {}
        for key, value in items:
            require(key not in result, f"{path}: duplicate key {key!r}")
            result[key] = value
        return result

    obj = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique)
    require(isinstance(obj, dict), f"{path} must contain a JSON object")
    return obj


def write_object(path, obj):
    path.write_text(json.dumps(obj, indent=2, allow_nan=False) + "\n", encoding="utf-8")


def text(value):
    return isinstance(value, str) and bool(value.strip())


def number(value):
    return type(value) in (float, int) and math.isfinite(value)


def public_url(value):
    if not text(value) or re.search(r"\s", value):
        return False
    url = urlsplit(value)
    return bool(url.scheme == "https" and url.hostname and not url.username and
                url.hostname not in ("example.org", "example.com", "localhost"))


def local(root, name):
    """Use normalized relative names throughout the plan, log and output directory."""
    require(text(name) and not Path(name).is_absolute() and "\\" not in name
            and not set(name.split("/")) & {"", ".", "..", ".git", STATE},
            f"Invalid relative file name: {name!r}")
    path = root
    for part in name.split("/"):
        path = path / part
        require(not path.is_symlink(), f"Symlink in file path: {name}")
    return path


def state(root):
    folder = root / STATE
    require(not folder.is_symlink(), f"{STATE} must be a local directory")
    folder.mkdir(exist_ok=True)
    return folder


def read_plan(root):
    plan = read_object(local(root, PLAN))
    require(plan.get("schema") == "roar-reproduce/0.1", "Unknown reproduction schema")
    claims = plan.get("claims")
    require(isinstance(claims, dict) and claims, "Declare each claim by its LaTeX label")
    empirical = False
    for label, item in claims.items():
        require(text(label) and isinstance(item, dict), "Invalid claim entry")
        if set(item) == {"evidence"}:
            require(text(item["evidence"]), f"{label}: give a proof or argument location")
            continue
        empirical = True
        require(all(text(item.get(k)) for k in ("metric", "unit", "reason"))
                and number(item.get("expected")) and number(item.get("tolerance"))
                and item["tolerance"] >= 0,
                f"{label}: supply a metric, unit, finite expected value, nonnegative tolerance and reason")
    if not empirical:
        require(text(plan.get("no_experiments")) and
                set(plan) == {"schema", "claims", "no_experiments"},
                "A paper without experiments needs only schema, claims and a no_experiments rationale")
        return plan

    require("no_experiments" not in plan, "Empirical claims need experiments")
    for key in ("environment", "hardware", "runtime", "randomness"):
        require(text(plan.get(key)), f"Missing {key}")
    for key in ("inputs", "outputs"):
        names = plan.get(key)
        require(isinstance(names, list) and all(text(n) for n in names)
                and len(set(names)) == len(names), f"Invalid or duplicate {key}")
    require(plan["inputs"], "List the experiment code in inputs")
    for name in [plan["environment"]] + plan["inputs"]:
        require(local(root, name).is_file(), f"Missing reproduction input: {name}")
    require(local(root, plan["environment"]).stat().st_size, "Empty environment file")
    for name in plan["outputs"]:
        local(root / "data", name)
    require(isinstance(plan.get("external", []), list), "external must be a list")
    seen = set(plan["inputs"] + [plan["environment"], PLAN])
    for entry in plan.get("external", []):
        require(isinstance(entry, dict) and public_url(entry.get("url"))
                and isinstance(entry.get("sha256"), str)
                and re.fullmatch("[0-9a-f]{64}", entry["sha256"]),
                "External inputs need a public HTTPS URL and SHA-256")
        name = entry.get("path")
        local(root, name)
        require(name not in seen, f"Duplicate input: {name}")
        seen.add(name)
    require(seen.isdisjoint("data/" + n for n in plan["outputs"]),
            "Experiment outputs cannot also be inputs")
    commands = plan.get("commands")
    require(isinstance(commands, dict), "Missing commands")
    for mode in MODES:
        argv = commands.get(mode)
        require(isinstance(argv, list) and argv and all(text(arg) for arg in argv),
                f"{mode} must be a nonempty argument list")
    return plan


def sources(plan):
    if "no_experiments" in plan:
        return {PLAN}
    return {PLAN, plan["environment"], *plan["inputs"]}


def fingerprints(root, plan, mode):
    hashes = {name: sha256(local(root, name)) for name in sorted(sources(plan))}
    if mode == "full":
        for entry in plan.get("external", []):
            path = local(root, entry["path"])
            require(path.is_file() and sha256(path) == entry["sha256"],
                    f"Missing or changed external input: {entry['path']}")
            hashes[entry["path"]] = entry["sha256"]
    return hashes


def compare(plan, mode, metrics):
    require(isinstance(metrics, dict) and all(number(v) for v in metrics.values()),
            "metrics.json must map metric names to finite numbers")
    for label, item in plan["claims"].items():
        if "metric" not in item:
            continue
        key = item["metric"]
        require(key in metrics, f"{label}: missing {key} in metrics.json")
        if mode == "full":
            require(abs(metrics[key] - item["expected"]) <= item["tolerance"],
                    f"{label}: observed {metrics[key]} {item['unit']}, "
                    f"expected {item['expected']} +/- {item['tolerance']}")


def run(root, mode):
    report = state(root) / f"{mode}.json"
    if report.exists() or report.is_symlink():
        report.unlink()  # A failed rerun must never leave a previous pass in place.
    plan = read_plan(root)
    if "no_experiments" in plan:
        print("No empirical claims:", plan["no_experiments"])
        return
    inputs = fingerprints(root, plan, mode)
    command = plan["commands"][mode].copy()
    if command[0] == "python3":
        command[0] = sys.executable
    outputs = {}
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        subprocess.run(command, cwd=root, env=dict(os.environ, ROAR_OUTPUT_DIR=tmp), check=True)
        metrics = read_object(local(work, "metrics.json"))
        compare(plan, mode, metrics)
        require(inputs == fingerprints(root, plan, mode), "An input changed during the experiment")
        if mode == "full":
            for name in plan["outputs"]:
                path = local(work, name)
                require(path.is_file(), f"Experiment did not produce {name}")
                dest = local(root, "data/" + name)
                digest = sha256(path)
                require(not dest.exists() or sha256(dest) == digest,
                        f"Reproduced data/{name} differs from the submitted file")
                outputs["data/" + name] = digest
            # Restore absent evidence from a clean run, never overwrite a mismatch.
            for dest in outputs:
                path = local(root, dest)
                if not path.exists():
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes((work / dest[len("data/"):]).read_bytes())
    write_object(report, {"mode": mode, "inputs": inputs, "metrics": metrics, "outputs": outputs})
    print(f"{mode}: {metrics} ({STATE}/{mode}.json)")


def verify_reports(root, plan):
    if "no_experiments" in plan:
        return
    for mode in MODES:
        path = root / STATE / f"{mode}.json"
        require(path.is_file() and not path.is_symlink(), f"Missing {mode} report. Run make smoke and make reproduce")
        report = read_object(path)
        require(report.get("mode") == mode and report.get("inputs") == fingerprints(root, plan, mode),
                f"Stale {mode} report. Rerun make verify")
        compare(plan, mode, report.get("metrics"))
        files = ["data/" + name for name in plan["outputs"]] if mode == "full" else []
        require(report.get("outputs") == {name: sha256(local(root, name)) for name in files},
                f"{mode} output hashes differ from the report")


def git(root, *args):
    return subprocess.run(["git", "-C", str(root), *args], check=True,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE).stdout.decode().strip()


def revision(root, repository):
    require(public_url(repository), "Set repository to the public HTTPS Git URL")
    commit = git(root, "rev-parse", "--verify", "HEAD^{commit}")
    require(re.fullmatch(r"[a-f0-9]{40}|[a-f0-9]{64}", commit), "Expected a full Git commit SHA")
    require(not git(root, "status", "--porcelain", "--untracked-files=normal", "--", "."),
            "Commit all changes in the submission directory first")
    return {"schema": "roar-submission/0.1", "repository": repository, "git_commit": commit,
            "directory": git(root, "rev-parse", "--show-prefix") or "."}


def check_pin(root, repository, required, create=False):
    # The receipt is external to the commit it names, avoiding a circular hash.
    folder = state(root)
    record = folder / "submission.json"
    archive = folder / "source.tar"
    require(not record.is_symlink() and not archive.is_symlink(), "Use regular submission files")
    if not create:
        require(record.is_file() and archive.is_file(), "Missing Git record or archive. Run make submission")
    current = revision(root, repository)
    with tempfile.TemporaryDirectory(dir=folder) as tmp:
        snapshot = Path(tmp).resolve() / "source.tar"
        git(root, "archive", "--format=tar", "--output=" + str(snapshot), current["git_commit"], "--", ".")
        # Git attributes can omit files or change their bytes even in a clean checkout.
        paths = set()
        with tarfile.open(snapshot, "r:") as tar:
            for member in tar:
                require(member.isfile() or member.isdir(), f"Unsupported archive entry: {member.name}")
                if not member.isfile():
                    continue
                paths.add(member.name)
                if member.name in required:
                    with tar.extractfile(member) as stream:
                        require(stream_sha256(stream) == sha256(local(root, member.name)),
                                f"Archived file differs from the checked file: {member.name}")
        missing = required - paths
        require(not missing, "Files absent from the Git snapshot: " + ", ".join(sorted(missing)))
        require(not any(p.startswith(STATE + "/") for p in paths),
                "Keep .roar/ out of the committed source")
        current["source_sha256"] = sha256(snapshot)
        if create:
            snapshot.replace(archive)
            write_object(record, current)
        else:
            require(read_object(record) == current, "Submission record does not match the Git revision")
            require(sha256(archive) == current["source_sha256"], "Source archive hash mismatch")
    return current["git_commit"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=MODES)
    args = parser.parse_args()
    try:
        run(Path.cwd(), args.mode)
    except (OSError, ValueError, OverflowError, subprocess.CalledProcessError) as exc:
        sys.exit(f"Reproduction failed: {exc}")


if __name__ == "__main__":
    main()
