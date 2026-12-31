"""Regression tests for the kit. First run make -C author-kit verify."""
import csv
import gzip
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest

KIT = Path(__file__).resolve().parents[1] / "author-kit"
sys.path.insert(0, str(KIT))
import roar_check
import roar_reproduce as rp


class KitTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "study"
        shutil.copytree(KIT, self.root, ignore=shutil.ignore_patterns(
            ".git", "__pycache__", "source.tar", "submission.json"))
        self.plan = self.root / rp.PLAN

    def check(self, *args, passed=False):
        result = subprocess.run([sys.executable, "roar_check.py", "--json", *args],
                                cwd=self.root, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0 if passed else 1, result.stdout + result.stderr)
        self.assertEqual(json.loads(result.stdout)["errors"] == 0, passed)
        return result.stdout

    def git(self, *args, at=None):
        env = {**os.environ, "GIT_COMMITTER_DATE": at, "GIT_AUTHOR_DATE": at} if at else None
        return subprocess.check_output(["git", "-c", "user.name=ROAR test",
                                        "-c", "user.email=kit@example.org",
                                        "-c", "commit.gpgSign=false", *args],
                                       cwd=self.root, text=True, env=env).strip()

    def test_example_regenerates_every_file(self):
        self.check("--strict", passed=True)
        self.check("--submission")
        (self.root / "data").rename(self.root / "old")
        rp.run(self.root, "smoke")
        self.assertFalse((self.root / "data").exists())
        rp.run(self.root, "full")
        for file in (self.root / "old").iterdir():
            self.assertEqual(file.read_bytes(), (self.root / "data" / file.name).read_bytes())
        self.check(passed=True)
        with (self.root / "data/trials.csv").open() as f:
            rows = list(csv.DictReader(f))
        self.assertEqual(len(rows), 505)
        self.assertEqual([sum(int(r[key]) for r in rows) for key in ("Range", "Count", "Recount")],
                         [40, 222, 404])
        self.assertTrue(all(int(r["Recount"]) == (r["target"] != "control") for r in rows))

    def test_missing_evidence_and_reports_are_errors(self):
        for name in ("data/detection_rate.csv", "data/trials.csv", "data/findings.tex",
                     "paper-agent.txt", "experiment.py", "environment.txt", "reproduce.json",
                     ".roar/smoke.json", ".roar/full.json"):
            with self.subTest(name=name):
                path = self.root / name
                moved = path.with_suffix(".missing")
                path.rename(moved)
                self.check()
                moved.rename(path)

    def test_divergence_keeps_original_and_invalidates_report(self):
        path = self.root / "data/detection_rate.csv"
        path.write_text("changed")
        with self.assertRaisesRegex(ValueError, "differs"):
            rp.run(self.root, "full")
        self.assertEqual(path.read_text(), "changed")
        self.assertFalse((self.root / ".roar/full.json").exists())
        self.check()

    def test_missing_log_coverage(self):
        path = self.root / "generation-log.jsonl"
        events = [json.loads(line) for line in path.read_text().splitlines()]
        events[-1]["outputs"] = events[-1]["outputs"][:-1]
        path.write_text("".join(json.dumps(evt) + "\n" for evt in events))
        self.assertIn("missing from the log footer", self.check())

    def test_changed_plan_and_claim_coverage(self):
        plan = rp.read_object(self.plan)
        plan["claims"]["claim:wrong"] = plan["claims"].pop("claim:extra")
        rp.write_object(self.plan, plan)
        errors = self.check()
        self.assertIn("claim label", errors)
        self.assertIn("Stale", errors)

    def test_tolerances_and_invalid_values(self):
        plan = rp.read_object(self.plan)
        plan["claims"]["claim:extra"]["tolerance"] = 1
        for delta in (1, -1):
            rp.compare(plan, "full", {"extra_detections": 182 + delta, "total_false_alarms": 0})
        for value in (184, float("nan"), True, "182"):
            with self.assertRaises(ValueError):
                rp.compare(plan, "full", {"extra_detections": value, "total_false_alarms": 0})
        plan["claims"]["claim:extra"]["expected"] = 0
        rp.write_object(self.plan, plan)
        with self.assertRaisesRegex(ValueError, "observed 182"):
            rp.run(self.root, "full")

    def test_external_inputs_and_paths(self):
        plan = rp.read_object(self.plan)
        plan["external"] = [{"url": "https://data.test/a", "path": "external.bin",
                             "sha256": hashlib.sha256(b"test").hexdigest()}]
        rp.write_object(self.plan, plan)
        rp.run(self.root, "smoke")
        with self.assertRaisesRegex(ValueError, "external input"):
            rp.run(self.root, "full")
        (self.root / "external.bin").write_bytes(b"test")
        rp.run(self.root, "full")
        (self.root / "external.bin").write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "external input"):
            rp.verify_reports(self.root, plan)
        for name in ("/outside", "../outside", ".git/config"):
            plan["outputs"] = [name]
            rp.write_object(self.plan, plan)
            with self.assertRaises(ValueError):
                rp.read_plan(self.root)

    def test_non_empirical_exception_requires_evidence(self):
        plan = {"schema": "roar-reproduce/0.1", "no_experiments": "Proof only",
                "claims": {"claim:proof": {"evidence": "Theorem 1"}}}
        rp.write_object(self.plan, plan)
        rp.run(self.root, "full")
        rp.verify_reports(self.root, rp.read_plan(self.root))
        plan["claims"]["claim:proof"]["evidence"] = ""
        rp.write_object(self.plan, plan)
        with self.assertRaises(ValueError):
            rp.read_plan(self.root)

    def test_pin_tracks_clean_commit_and_source_bytes(self):
        self.git("init", "-q")
        self.git("add", ".")
        self.git("commit", "-qm", "example")
        self.check("--pin", passed=True)
        self.check(passed=True)
        record = self.root / ".roar/submission.json"
        archive = self.root / ".roar/source.tar"
        pin = rp.read_object(record)
        self.assertEqual(pin["git_commit"], self.git("rev-parse", "HEAD"))
        self.assertEqual(pin["source_sha256"], rp.sha256(archive))
        with tarfile.open(archive) as tar:
            self.assertIn("reproduce.json", tar.getnames())
            self.assertFalse(any(name.startswith((".git/", ".roar/")) for name in tar.getnames()))
        record.write_text(json.dumps({**pin, "git_commit": "a" * 40}))
        self.check()
        rp.write_object(record, pin)
        with archive.open("ab") as f:
            f.write(b"changed")
        self.check()
        self.check("--pin", passed=True)
        (self.root / "README.md").write_text("dirty")
        self.check("--pin")
        self.git("commit", "-qam", "new revision")
        self.check()

    def prepare_submission(self):
        # A local fixture exercises the real admission path, without publishing anything.
        def metadata(text):
            return (text.replace("ExampleAgent", "TestAgent").replace("Example-LM", "Test-LM")
                    .replace("Example Framework", "Test Framework").replace("A_Operator1", "Test_User1")
                    .replace("A. Operator", "Test User"))

        paper = self.root / "paper.tex"
        paper.write_text(metadata(paper.read_text()).replace("0001", "0420")
                         .replace("{Example}", "{Submitted}")
                         .replace("roar2027-example-log", "test-log"))
        log = self.root / "generation-log.jsonl"
        events = [json.loads(line) for line in metadata(log.read_text()).splitlines()]
        events[0]["paper_id"] = "0420"
        for item in events + events[-1]["outputs"]:
            if item.get("path") == "paper.tex":
                item["sha256"] = rp.sha256(paper)
                if "bytes" in item:
                    item["bytes"] = paper.stat().st_size
        log.write_text("".join(json.dumps(ev) + "\n" for ev in events))
        self.git("init", "-q")
        self.git("add", ".")
        self.git("commit", "-qm", "test paper")

    def make_submission(self):
        result = subprocess.run(["make", "submission"], cwd=self.root, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        self.assertEqual(result.returncode, 0, result.stdout[-3000:])

    def test_submission_from_clean_checkout(self):
        self.prepare_submission()
        self.make_submission()
        report = json.loads(self.check("--submission", "--strict", passed=True))
        self.assertEqual(report["git_commit"], self.git("rev-parse", "HEAD"))
        (self.root / ".roar/submission.json").unlink()
        self.assertIn("Missing Git record", self.check("--submission"))

    def log_edit(self, name, commit, actor="Test User", what="Reworded one sentence"):
        """Declare the current bytes of a file as a human edit at the end of the log."""
        log, path = self.root / "generation-log.jsonl", self.root / name
        events = [json.loads(line) for line in log.read_text().splitlines()]
        footer = events.pop()
        edit = {"seq": len(events), "t": events[-1]["t"], "type": "human_edit", "actor": actor,
                "path": name, "sha256": rp.sha256(path), "bytes": path.stat().st_size,
                "commit": commit, "content": what}
        for item in footer["outputs"]:
            if item["path"] == name:
                item["sha256"] = edit["sha256"]
        log.write_text("".join(json.dumps(ev) + "\n" for ev in [*events, edit, footer]))
        return edit

    def test_declared_human_edit_is_accepted(self):
        self.prepare_submission()
        paper = self.root / "paper.tex"
        paper.write_text(paper.read_text().replace("= Steered", "= Human-edited"))
        self.assertIn("Human-edited", paper.read_text())
        self.git("commit", "-qam", "Reworded one sentence", "--author", "Test User <user@example.org>")
        edit = self.log_edit("paper.tex", self.git("rev-parse", "HEAD"))
        self.git("commit", "-qam", "Log the edit")
        self.make_submission()
        report = self.check("--submission", "--strict", passed=True)
        self.assertIn("Human input: Human-edited", report)
        self.assertIn(f"paper.tex: Test User, commit {edit['commit'][:12]}: Reworded one sentence", report)
        self.assertIn("1 commit(s) with human edits match the log", report)
        agent_text = (self.root / "paper-agent.txt").read_text()
        self.assertIn("Human orchestrator and editor: Test User (operator)", agent_text)

    def test_human_edits_need_the_label_and_a_name(self):
        self.log_edit("paper.tex", "a" * 40, actor="A. Operator")
        self.assertIn("set steering = Human-edited", self.check())
        self.log_edit("paper.tex", "a" * 40, actor="Somebody Else")
        self.assertIn("missing from", self.check())
        self.log_edit("paper.tex", "abc123", what=" ")
        report = self.check()
        self.assertIn("full SHA", report)
        self.assertIn("what changed", report)

    def build_people(self, fields):
        """Build the agent edition with other people; return the build, the people line, the manifest."""
        paper = self.root / "paper.tex"
        text = (KIT / "paper.tex").read_text()
        old = "  operator      = {A. Operator},\n"
        self.assertIn(old, text)
        paper.write_text(text.replace(old, fields))
        build = subprocess.run(["make", "agent"], cwd=self.root, text=True,
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        if build.returncode:
            return build, "", {}
        lines = (self.root / "paper-agent.txt").read_text().split("AI authors:")[0]
        return build, " ".join(lines.split()), json.loads((self.root / "paper-agent.roar.json").read_text())

    def test_people_stand_in_one_row_with_the_operator_last(self):
        _, line, manifest = self.build_people(
            "  humans = {Ada One, Ben Two, Cem Three}, operator = {Dee Four},\n"
            "  equal first = 2, equal last = 2,\n")
        self.assertIn("Human orchestrators: Ada One*, Ben Two*, Cem Three†, Dee Four† (operator);", line)
        self.assertIn("* equal first contribution; † equal last contribution", line)
        self.assertEqual(manifest["humans"], "Ada One, Ben Two, Cem Three, Dee Four")
        self.assertEqual((manifest["operator"], manifest["equal_first"], manifest["equal_last"]),
                         ("Dee Four", "2", "2"))
        _, line, manifest = self.build_people("  humans = {Dee Four, Ada One}, operator = {Dee Four},\n")
        self.assertIn("Human orchestrators: Dee Four (operator), Ada One;", line)
        self.assertNotIn("equal", line)
        self.assertEqual(manifest["humans"], "Dee Four, Ada One")

    def test_more_equal_contributors_than_people_is_an_error(self):
        build, _, _ = self.build_people(
            "  humans = {Ada One}, operator = {Dee Four}, equal first = 2, equal last = 1,\n")
        self.assertNotEqual(build.returncode, 0)
        self.assertIn("do not fit", build.stdout.replace("\n", ""))  # LaTeX wraps its messages

    def test_log_header_matches_the_title(self):
        log = self.root / "generation-log.jsonl"
        original = log.read_text()

        def report(change):
            events = [json.loads(line) for line in original.splitlines()]
            change(events[0])
            log.write_text("".join(json.dumps(ev) + "\n" for ev in events))
            return self.check()

        self.assertIn("'version' and 'effort'", report(lambda h: h["models"][0].pop("effort")))
        self.assertIn("Example-LM 1.0 (low)", report(lambda h: h["models"][0].update(effort="low")))
        self.assertIn("operator 'name' does not match", report(lambda h: h["operator"].update(name="B. Other")))
        self.assertIn("operator 'openreview' does not match",
                      report(lambda h: h["operator"].update(openreview="~B_Other1")))

    def test_undeclared_edit_is_an_error(self):
        path = self.root / "paper.tex"
        path.write_text(path.read_text() + "% changed by a person\n")
        self.assertIn("differ from the log", self.check())

    def test_human_edit_commits_must_match_the_log(self):
        study = self.root / "sub"  # a study in a folder of a larger repository
        study.mkdir()
        self.git("init", "-q")
        (study / "a.txt").write_text("agent")
        (study / "b.txt").write_text("agent")
        self.git("add", "sub")
        self.git("commit", "-qm", "agent")

        def commit(author, **files):
            for name, content in files.items():
                (study / f"{name}.txt").write_text(content)
            self.git("add", "sub")
            self.git("commit", "-qm", "edit", "--author", f"{author} <user@example.org>")
            return self.git("rev-parse", "HEAD")

        def edit(sha, content, actor="Test User", name="a.txt"):
            return {"commit": sha, "actor": actor, "path": name,
                    "sha256": hashlib.sha256(content.encode()).hexdigest()}

        def problems(*edits):
            report = roar_check.Report()
            report.start("Git")
            roar_check.check_human_edits(report, study, list(edits))
            return json.dumps(report.items) if report.count(roar_check.FAIL) else ""

        one = commit("Test User", a="by a person")
        self.assertEqual(problems(edit(one, "by a person")), "")
        self.assertIn("commit's author is Test User", problems(edit(one, "by a person", actor="TestAgent")))
        self.assertIn("does not match the log", problems(edit(one, "something else")))
        self.assertIn("does not change b.txt", problems(edit(one, "by a person"), edit(one, "agent", name="b.txt")))
        self.assertIn("not in the history", problems(edit("a" * 40, "by a person")))
        two = commit("Test User", a="again", b="more")
        self.assertIn("files the log does not explain: b.txt", problems(edit(two, "again")))
        self.assertEqual(problems(edit(one, "by a person"), edit(two, "again"), edit(two, "more", name="b.txt")), "")

    def log_commit(self, *commits, passed=True):
        result = subprocess.run([sys.executable, "roar_check.py", "--log-edit", *commits],
                                cwd=self.root, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0 if passed else 1, result.stdout + result.stderr)
        return result.stdout + result.stderr

    def records(self):
        return [json.loads(line) for line in (self.root / "generation-log.jsonl").read_text().splitlines()]

    def person(self, message, name="Test User", at="2027-05-20T10:00:00Z", **files):
        """A person changes files and commits them."""
        for path, content in files.items():
            (self.root / path.replace("__", "/").replace("_dot_", ".")).write_text(content)
        self.git("add", ".")
        self.git("commit", "-qm", message, "--author", f"{name} <user@example.org>", at=at)
        return self.git("rev-parse", "HEAD")

    def test_log_edit_writes_the_records_from_the_commit(self):
        self.prepare_submission()
        before = self.records()
        paper = (self.root / "paper.tex").read_text().replace("= Steered", "= Human-edited")
        sha = self.person("Label ten trials\n\nBy three teachers; wording with Example-LM 1.0",
                          paper_dot_tex=paper, data__labels_dot_csv="id,label\n1,\u00fc\u2028\n")
        self.assertIn("Added to generation-log.jsonl", self.log_commit())
        after = self.records()
        edits = [ev for ev in after if ev["type"] == "human_edit"]
        self.assertEqual([ev["path"] for ev in edits], ["data/labels.csv", "paper.tex"])
        for ev in edits:
            path = self.root / ev["path"]
            self.assertEqual((ev["actor"], ev["commit"], ev["sha256"], ev["bytes"], ev["t"]),
                             ("Test User", sha, rp.sha256(path), path.stat().st_size, "2027-05-20T10:00:00Z"))
            self.assertIn("By three teachers; wording with Example-LM 1.0", ev["content"])
        self.assertEqual([ev for ev in after if ev not in edits][:-1], before[:-1])
        self.assertEqual(after[-1]["finished"], "2027-05-20T10:00:00Z")
        text = (self.root / "generation-log.jsonl").read_text()
        self.assertIn("Nothing to add", self.log_commit(sha))
        self.assertEqual((self.root / "generation-log.jsonl").read_text(), text)
        self.git("commit", "-qam", "Log the edit")
        self.make_submission()
        report = self.check("--submission", "--strict", passed=True)
        self.assertIn("1 commit(s) with human edits match the log", report)
        self.assertIn(f"data/labels.csv: Test User, commit {sha[:12]}: Label ten trials By three", report)

    def test_log_edit_puts_an_edit_before_later_work_of_the_agent(self):
        self.prepare_submission()
        final = (self.root / "paper.tex").read_text()
        sha = self.person("Shorter title", at="2027-05-20T08:02:30Z", paper_dot_tex=final + "% person\n")
        (self.root / "paper.tex").write_text(final)  # the agent's version, logged later
        digest = self.records()[-1]["outputs"][0]["sha256"]
        self.log_commit(sha[:9])
        events = self.records()
        self.assertEqual([ev["seq"] for ev in events[1:-1]], list(range(1, len(events) - 1)))
        self.assertEqual([ev["t"] for ev in events[1:-1]], sorted(ev["t"] for ev in events[1:-1]))
        place = next(i for i, ev in enumerate(events) if ev["type"] == "human_edit")
        self.assertTrue(any(ev.get("path") == "paper.tex" for ev in events[place + 1:-1]))
        self.assertEqual(events[-1]["outputs"][0]["sha256"], digest)
        self.assertNotIn("differ from the log", self.check())

    def test_log_edit_before_the_log_starts_and_in_a_gzipped_log(self):
        self.prepare_submission()
        log = self.root / "generation-log.jsonl"
        sha = self.person("Labels made before the agent started", at="2027-05-01T10:00:00Z", labels_dot_csv="a")
        with gzip.open(self.root / "generation-log.jsonl.gz", "wt", encoding="utf-8") as f:
            f.write(log.read_text())
        log.unlink()
        self.log_commit(sha)
        with gzip.open(self.root / "generation-log.jsonl.gz", "rt", encoding="utf-8") as f:
            header, first = (json.loads(next(f)) for _ in range(2))
        self.assertEqual((first["type"], first["seq"], first["t"]), ("human_edit", 1, header["started"]))

    def test_log_edit_only_takes_what_the_agent_did_not_write(self):
        self.prepare_submission()
        log = self.root / "generation-log.jsonl"
        original = log.read_text()
        # Many agents commit under the operator's name: the log shows that the agent wrote the files.
        self.git("commit", "-q", "--amend", "--no-edit", "--reset-author", at="2027-05-20T10:00:00Z")
        self.git("rm", "-q", "--cached", "experiment.py")
        self.git("commit", "-qm", "Remove a file")
        self.git("add", "experiment.py")
        self.git("commit", "-qm", "Add it again", at="2027-05-20T10:00:00Z")
        self.assertIn("Nothing to add", self.log_commit())
        # The log and build products are nobody's edit.
        (self.root / ".gitignore").unlink()
        log.write_text(original + "\n")
        self.git("add", "generation-log.jsonl", "paper-human.pdf", "paper-agent.roar.json")
        self.git("commit", "-qm", "Build")
        self.assertIn("Nothing to add", self.log_commit())
        self.assertIn("is by TestAgent, an AI author",
                      (self.person("Agent's work", name="TestAgent", a_dot_txt="a"), self.log_commit(passed=False))[1])
        self.assertIn("Git:", self.log_commit("0" * 40, passed=False))
        self.assertEqual(log.read_text(), original + "\n")
        log.write_text(original.rstrip("\n").rsplit("\n", 1)[0] + "\n")  # the agent is still at work
        self.assertIn("once the agent has finished", self.log_commit(passed=False))
        log.write_text(original + "\n")
        self.assertEqual(log.read_text(), original + "\n")

    def test_commits_the_log_does_not_explain_are_pointed_out(self):
        self.prepare_submission()
        sha = self.person("Add labels", name="Ada Teacher", labels_dot_csv="a")
        self.person("Notes", name="TestAgent", notes_dot_txt="agent")
        self.person("Helper\n\nCo-Authored-By: Test-LM 1.0 <x@example.org>", helper_dot_txt="agent")
        self.person("Kit", README_dot_md="changed", LICENSE="CC BY 4.0")
        self.person("Before the log", at="2027-05-01T00:00:00Z", old_dot_txt="old")
        self.make_submission()
        warned = [i for i in json.loads(self.check("--submission", passed=True))["checks"]
                  if i["status"] == "warn"]
        self.assertEqual([i["details"] for i in warned], [[f"{sha[:12]} by Ada Teacher: labels.csv"]])

    def test_unusual_line_ends_in_strings_are_not_new_records(self):
        log = self.root / "generation-log.jsonl"
        lines = log.read_text().split("\n")
        event = json.loads(lines[1])
        event["content"] += " \u2028 \x85 end"
        lines[1] = json.dumps(event, ensure_ascii=False)
        log.write_text("\n".join(lines))
        self.check(passed=True)

    def test_git_export_must_include_exact_checked_files(self):
        self.git("init", "-q")
        attrs = self.root / ".gitattributes"
        attrs.write_text("experiment.py export-ignore\n")
        self.git("add", ".")
        self.git("commit", "-qm", "omitted file")
        self.assertIn("absent from the Git snapshot", self.check("--pin"))
        attrs.write_text("Makefile export-subst\n")
        with (self.root / "Makefile").open("a") as stream:
            stream.write("# $Format:%H$\n")
        self.git("commit", "-qam", "changed bytes")
        self.assertIn("Archived file differs", self.check("--pin"))


if __name__ == "__main__":
    unittest.main()
