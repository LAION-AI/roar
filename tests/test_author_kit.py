"""Regression tests for the kit. First run make -C author-kit verify."""
import csv
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest

KIT = Path(__file__).resolve().parents[1] / "author-kit"
sys.path.insert(0, str(KIT))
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

    def git(self, *args):
        return subprocess.check_output(["git", "-c", "user.name=ROAR test",
                                        "-c", "user.email=kit@example.org",
                                        "-c", "commit.gpgSign=false", *args],
                                       cwd=self.root, text=True).strip()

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

    def test_submission_from_clean_checkout(self):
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
        result = subprocess.run(["make", "submission"], cwd=self.root, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        self.assertEqual(result.returncode, 0, result.stdout[-3000:])
        report = json.loads(self.check("--submission", "--strict", passed=True))
        self.assertEqual(report["git_commit"], self.git("rev-parse", "HEAD"))
        (self.root / ".roar/submission.json").unlink()
        self.assertIn("Missing Git record", self.check("--submission"))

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
