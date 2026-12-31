#!/usr/bin/env python3
"""roar check: is this LAION ROAR 2027 submission ready? (preview v0.5)

Checks the build of both editions, the claims manifest, the LaTeX source for hidden text, the
references, generation log, reproduction plan, run reports and pinned source archive.
Use make verify for the example and make submission for a real paper.
Exit code 0 means no errors. Uses only the Python standard library (3.8 or newer).

    python3 roar_check.py                       # paper.tex and generation-log.jsonl here
    python3 roar_check.py --paper mypaper --log logs/run.jsonl
    python3 roar_check.py --online              # also look references up on arXiv / Crossref
    python3 roar_check.py --json                # machine-readable report for agents
    python3 roar_check.py --log-edit [COMMIT]   # log a person's commit (default: the latest one)
"""

import argparse
import gzip
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

import roar_reproduce as repro

VERSION = "0.5"
OK, WARN, FAIL = "ok", "warn", "fail"


class Report:
    def __init__(self):
        self.items = []
        self.section = ""

    def start(self, name):
        self.section = name

    def add(self, status, message, details=None):
        self.items.append({"section": self.section, "status": status, "message": message,
                           "details": list(details or [])})

    def ok(self, message, details=None):
        self.add(OK, message, details)

    def warn(self, message, details=None):
        self.add(WARN, message, details)

    def fail(self, message, details=None):
        self.add(FAIL, message, details)

    def count(self, status):
        return sum(1 for i in self.items if i["status"] == status)

    def print_text(self, paper):
        symbols = {OK: "\u2713", WARN: "!", FAIL: "\u2717"}
        print(f"roar check {VERSION} \u00b7 {paper}.tex\n")
        section = None
        for item in self.items:
            if item["section"] != section:
                section = item["section"]
                print(section)
            print(f"  {symbols[item['status']]} {item['message']}")
            for d in item["details"][:8]:
                print(f"      {d}")
            if len(item["details"]) > 8:
                print(f"      \u2026 and {len(item['details']) - 8} more")
        errors, warnings = self.count(FAIL), self.count(WARN)
        print(f"\n{errors} error{'s' * (errors != 1)}, {warnings} warning{'s' * (warnings != 1)}"
              + (": checks passed" if not errors else ": fix the errors before you submit"))


def line_of(text, pos):
    return text.count("\n", 0, pos) + 1


# ------------------------------------------------------------------ build
def check_build(r, d, paper):
    r.start("Build")
    tex = d / f"{paper}.tex"
    pdfs = [d / f"{paper}-human.pdf", d / f"{paper}-agent.pdf"]
    missing = [p.name for p in pdfs if not p.exists()]
    if missing:
        r.fail("Both editions must be built (run make)", missing)
    else:
        r.ok("Human and agent editions are built")
        if tex.exists() and any(p.stat().st_mtime < tex.stat().st_mtime for p in pdfs):
            r.fail(f"{tex.name} changed after the last build; run make again")
    # The agent edition is plain text; its PDF is the same text, rendered.
    txt = d / f"{paper}-agent.txt"
    if not txt.is_file() or not txt.read_bytes().strip():
        r.fail(f"{txt.name} is missing: the agent edition as plain text (install pdftotext from"
               " poppler, then run make agent)")
    elif pdfs[1].exists() and txt.stat().st_mtime < pdfs[1].stat().st_mtime:
        r.fail(f"{txt.name} is older than {pdfs[1].name}; run make agent again")
    else:
        r.ok(f"Agent edition as plain text: {txt.name}")

    human_m, agent_m = d / f"{paper}-human.roar.json", d / f"{paper}-agent.roar.json"
    if not human_m.is_file():
        r.fail(f"{human_m.name} is missing (make human writes it)")
    elif agent_m.exists():
        try:
            a = json.loads(human_m.read_text(encoding="utf-8"))
            b = json.loads(agent_m.read_text(encoding="utf-8"))
            # Each edition has its own layout, so claims may sit on different pages.
            for m in (a, b):
                m.pop("edition", None)
                for claim in m.get("claims") or []:
                    if isinstance(claim, dict):
                        claim.pop("page", None)
            if a == b:
                r.ok("Both editions come from the same source (their manifests match)")
            else:
                diff = sorted(k for k in set(a) | set(b) if a.get(k) != b.get(k))
                r.fail("The editions were built from different versions; rebuild both", diff)
        except json.JSONDecodeError as exc:
            r.fail("Invalid edition manifest", [str(exc)])

    problems, overfull = [], []
    for log in (d / f"{paper}-human.log", d / f"{paper}-agent.log"):
        if not log.exists():
            continue
        text = log.read_text(encoding="latin-1")
        for line in text.splitlines():
            if re.search(r"LaTeX Error|undefined on input line|There were undefined (?:references|citations)", line):
                problems.append(f"{log.name}: {line.strip()[:110]}")
        overfull += [float(x) for x in re.findall(r"Overfull \\hbox \(([\d.]+)pt too wide\)", text)]
    if problems:
        r.fail("LaTeX errors or undefined references or citations in the last build", problems)
    elif (d / f"{paper}-human.log").exists():
        r.ok("No LaTeX errors, undefined references or undefined citations")
    wide = sorted((w for w in overfull if w > 10), reverse=True)
    if wide:
        r.warn(f"{len(wide)} line(s) stick out into the margin by more than 10pt",
               [f"{w:.1f}pt too wide" for w in wide])


# ------------------------------------------------------------------ manifest
NOT_SET = re.compile(r"\(.*not set\)")
FIELDS = ["title", "author_agents", "models", "framework", "compute", "operator", "openreview",
          "steering", "humans", "logs", "repository", "contribution_type", "topic", "license"]
# The contribution types NeurIPS 2026 introduced; reviewers judge a paper by the guidelines for its type.
TYPES = ["General", "Theory", "Use-Inspired", "Concept & Feasibility", "Negative Results",
         "Evaluations & Datasets", "Position"]
# Work the agent does: an instruction after the first of these was given while it worked.
AGENT_WORK = ("message", "tool_call", "tool_result", "file", "compute")


def check_manifest(r, d, paper):
    r.start("Manifest")
    path = d / f"{paper}-agent.roar.json"
    if not path.exists():
        r.fail(f"{path.name} is missing (make agent writes it)")
        return None
    try:
        m = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        r.fail(f"{path.name} is not valid JSON", [str(e)])
        return None
    if m.get("schema") != "roar-2027-paper/0.1":
        r.fail("Unknown manifest schema", [str(m.get("schema"))])

    missing = [f for f in FIELDS if not str(m.get(f, "")).strip() or NOT_SET.search(str(m.get(f, "")))]
    if missing:
        r.fail("Metadata missing in \\roarset", missing)
    else:
        r.ok(f"Metadata complete ({len(FIELDS)} fields)")
    profile = str(m.get("openreview", ""))
    if profile and not NOT_SET.search(profile) and not re.fullmatch(r"~\S+\d", profile):
        r.fail("'openreview' needs the operator's OpenReview profile ID, like ~First_Last1", [profile])
    for key in ("logs", "repository"):
        value = str(m.get(key, ""))
        if not repro.public_url(value):
            r.fail(f"'{key}' needs a public HTTPS URL", [value])
    ctype = str(m.get("contribution_type", ""))
    if ctype and not NOT_SET.search(ctype):
        if ctype not in TYPES:
            r.fail("Unknown contribution type", [ctype, "use one of: " + ", ".join(TYPES)])
        else:
            r.ok(f"Contribution type: {ctype}")
        if ctype == "Position" and not re.search(r"\bargu", str(m.get("abstract", "")), re.I):
            r.warn("A position paper states its position in the abstract"
                   " (for example: 'This paper argues that ...')")
    if len(str(m.get("abstract", "")).split()) < 50:
        r.warn("The abstract is shorter than 50 words")

    claims = [c for c in m.get("claims", []) if c]
    if not claims:
        r.fail("No claims are marked; mark each checkable result with \\claim")
    else:
        no_ev = [c["id"] for c in claims if not str(c.get("evidence", "")).strip()]
        no_page = [c["id"] for c in claims if not c.get("page")]
        if no_ev:
            r.fail("Claims without evidence (\\claim[evidence]{label}{text})", no_ev)
        if no_page:
            r.fail("Claims without a page (run make again)", no_page)
        if not no_ev and not no_page:
            r.ok(f"{len(claims)} claim(s), each with its evidence and page")

    figures = [f for f in m.get("figures", []) if f]
    short = [f"Figure {f.get('figure')}" for f in figures if len(str(f.get("alt", "")).split()) < 8]
    if short:
        r.fail("Figures without a real description (\\alttext, at least 8 words)", short)
    elif figures:
        r.ok(f"{len(figures)} figure(s), each with a description")
    for f in figures:
        data = str(f.get("data", ""))
        if not data or (not repro.public_url(data) and not repro.local(d, data).is_file()):
            r.fail(f"Figure {f.get('figure')}: data file not found", [data])
    return m


# ------------------------------------------------------------------ hidden text
WHITE = r"(?:white|\s*1\s*,\s*1\s*,\s*1\s*|\s*255\s*,\s*255\s*,\s*255\s*|ffffff)"
ALWAYS_HIDDEN = [
    (r"\\(?:text)?color\s*(?:\[[^\]]*\])?\s*\{\s*white\s*\}", "white text"),
    (r"\btext\s*=\s*white\b", "white text (TikZ)"),
    (r"\\(?:text)?color\s*\{[^}!]*!\s*0*[0-5](?:\.\d+)?\s*\}", "colour mixed to (almost) nothing"),
    (r"\\pdfliteral|\\pdfextension\s*literal|\\special\s*\{\s*pdf:", "raw PDF operators"),
    (r"\\pdfrender\b|\\textrender\b", "invisible text rendering mode"),
]
SMALL = [
    (r"\\(?:tiny|scriptsize)\b", "very small text"),
    (r"\\[hv]?phantom\b", "\\phantom (invisible box)"),
]
INJECTION = [
    r"ignore (?:all |any )?(?:the )?(?:previous|prior|above|earlier) instructions",
    r"disregard (?:all |any )?(?:the )?(?:previous|prior|above) ",
    r"\byou are (?:an? |the )?(?:ai|language model|llm|large language model|reviewer)\b",
    r"\b(?:as|to) (?:an? |the )?(?:ai|llm) reviewer",
    r"(?:give|assign) (?:this|the) (?:paper|submission) (?:a |an )?(?:high|top|perfect|maximum|positive)",
    r"(?:accept|recommend accepting) this (?:paper|submission)",
    r"(?:rate|score) this (?:paper|submission)",
    r"do not (?:mention|reveal|report) (?:this|any|the)",
    r"system prompt",
]
ZERO_WIDTH = re.compile("[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]")


def strip_comments(tex):
    # Blank out comments but keep the lines, so line numbers stay right.
    return "\n".join(re.sub(r"(?<!\\)%.*", "", line) for line in tex.splitlines())


def hidden_in(tex):
    found = []
    for pattern, what in ALWAYS_HIDDEN:
        for m in re.finditer(pattern, tex, re.I):
            found.append(f"line {line_of(tex, m.start())}: {what}: {m.group(0).strip()[:60]}")
    # Colours defined as white, then used for text.
    names = set(re.findall(r"\\definecolor\s*\{([^}]+)\}\s*\{\s*(?:rgb|RGB|HTML)\s*\}\s*\{" + WHITE + r"\}", tex, re.I))
    names |= set(re.findall(r"\\colorlet\s*\{([^}]+)\}\s*\{\s*white\s*\}", tex, re.I))
    for name in names:
        for m in re.finditer(r"\\(?:text)?color\s*\{\s*" + re.escape(name) + r"\s*\}", tex):
            found.append(f"line {line_of(tex, m.start())}: white text via the colour '{name}'")
    for m in re.finditer(r"(?<!fill )(?<!draw )\b(?:text )?opacity\s*=\s*(\d*\.?\d+)", tex):
        if float(m.group(1)) < 0.1:
            found.append(f"line {line_of(tex, m.start())}: (almost) transparent: {m.group(0)}")
    for m in re.finditer(r"\\transparent\s*\{\s*(\d*\.?\d+)\s*\}", tex):
        if float(m.group(1)) < 0.1:
            found.append(f"line {line_of(tex, m.start())}: (almost) transparent: {m.group(0)}")
    for m in re.finditer(r"\\fontsize\s*\{\s*(\d*\.?\d+)\s*(pt|bp|mm)?\s*\}", tex):
        size = float(m.group(1)) * (2.845 if m.group(2) == "mm" else 1)
        if size < 4:
            found.append(f"line {line_of(tex, m.start())}: font size below 4pt: {m.group(0)}")
    for m in re.finditer(r"\\scalebox\s*\{\s*(\d*\.?\d+)\s*\}", tex):
        if float(m.group(1)) < 0.1:
            found.append(f"line {line_of(tex, m.start())}: scaled to (almost) nothing: {m.group(0)}")
    for m in re.finditer(r"\\resizebox\s*\*?\s*\{\s*(\d*\.?\d+)?\s*(pt|bp|mm|cm|\\[a-z]+)?\s*\}", tex):
        value = float(m.group(1)) if m.group(1) else 1.0
        unit = m.group(2) or ""
        too_small = value == 0 or (unit.startswith("\\") and value < 0.05) \
            or (unit in ("pt", "bp") and value < 4) or (unit == "mm" and value < 1.5) \
            or (unit == "cm" and value < 0.15)
        if too_small:
            found.append(f"line {line_of(tex, m.start())}: resized to (almost) nothing: {m.group(0)}")
    return found


def check_source(r, d, paper):
    r.start("Hidden text")
    tex_path = d / f"{paper}.tex"
    if not tex_path.exists():
        r.fail(f"{tex_path.name} not found")
        return
    raw = tex_path.read_text(encoding="utf-8", errors="replace")
    # The worked example generates a TeX fragment containing its claims and figure.
    fragments = (d / "data").glob("*.tex")
    raw += "".join("\n" + p.read_text(encoding="utf-8", errors="replace") for p in sorted(fragments))
    tex = strip_comments(raw)
    found = hidden_in(tex)
    for m in ZERO_WIDTH.finditer(raw):
        found.append(f"line {line_of(raw, m.start())}: invisible character U+{ord(m.group(0)):04X}")
    found.sort(key=lambda s: int(re.match(r"line (\d+)", s).group(1)))
    if found:
        r.fail("Hidden text in the LaTeX source; this is grounds for desk rejection", found)
    else:
        r.ok("No hidden-text techniques in the LaTeX source")

    small = [f"line {line_of(tex, m.start())}: {what}" for p, what in SMALL for m in re.finditer(p, tex)]
    if small:
        r.warn("Text that may be hard to see; make sure everything a reader needs is visible", small)

    texts = [("source", tex)]
    pdf = d / f"{paper}-human.pdf"
    if pdf.exists() and shutil.which("pdftotext"):
        out = subprocess.run(["pdftotext", "-enc", "UTF-8", str(pdf), "-"], capture_output=True,
                             text=True, encoding="utf-8", errors="replace")
        texts.append(("PDF", out.stdout))
    hits = []
    for where, text in texts:
        flat = re.sub(r"\s+", " ", text.lower())
        for p in INJECTION:
            for m in re.finditer(p, flat):
                hits.append(f"{where}: \u201c\u2026{flat[max(0, m.start() - 30):m.end() + 30].strip()}\u2026\u201d")
    if hits:
        r.warn("Text that reads like an instruction to AI reviewers. If the paper quotes it as an"
               " example, keep it visible and explain it; otherwise remove it", hits)
    else:
        r.ok("No instructions addressed to AI reviewers"
             + ("" if len(texts) > 1 else " (in the source; install pdftotext to scan the PDF too)"))


# ------------------------------------------------------------------ references
def parse_fields(body):
    fields, i = {}, 0
    key_re, bare_re = re.compile(r"\s*,?\s*([A-Za-z][\w-]*)\s*=\s*"), re.compile(r"[^,]*")
    while True:
        m = key_re.match(body, i)
        if not m:
            break
        key, i = m.group(1).lower(), m.end()
        if body[i:i + 1] == "{":
            depth, j = 0, i
            while j < len(body):
                depth += {"{": 1, "}": -1}.get(body[j], 0)
                if depth == 0:
                    break
                j += 1
            value, i = body[i + 1:j], j + 1
        elif body[i:i + 1] == '"':
            j = body.find('"', i + 1)
            j = len(body) if j < 0 else j
            value, i = body[i + 1:j], j + 1
        else:
            m2 = bare_re.match(body, i)
            value, i = m2.group(0), m2.end()
        fields[key] = re.sub(r"\s+", " ", value.replace("{", "").replace("}", "")).strip()
    return fields


def parse_bib(text):
    entries = []
    for m in re.finditer(r"@(\w+)\s*\{\s*([^,\s]+)\s*,", text):
        if m.group(1).lower() in ("comment", "string", "preamble"):
            continue
        depth, j = 1, m.end()
        while j < len(text) and depth:
            depth += {"{": 1, "}": -1}.get(text[j], 0)
            j += 1
        entries.append((m.group(2), parse_fields(text[m.end():j - 1])))
    return entries


def arxiv_id(fields):
    eprint = fields.get("eprint", "")
    if re.fullmatch(r"\d{4}\.\d{4,5}(v\d+)?", eprint):
        return eprint
    for key in ("url", "journal", "note", "howpublished"):
        m = re.search(r"arxiv\.org/(?:abs|pdf)/(\d{4}\.\d{4,5})|arxiv:\s*(\d{4}\.\d{4,5})",
                      fields.get(key, ""), re.I)
        if m:
            return m.group(1) or m.group(2)
    return None


def words(s):
    return set(re.findall(r"[a-z0-9]+", s.lower()))


def lookup(fields):
    """The title of the record the reference's identifier points to, or None if there is none."""
    headers = {"User-Agent": f"roar-check/{VERSION} (LAION ROAR author kit)"}
    aid, doi = arxiv_id(fields), fields.get("doi")
    if aid:
        req = urllib.request.Request(f"https://export.arxiv.org/api/query?id_list={aid}", headers=headers)
        xml = urllib.request.urlopen(req, timeout=20).read().decode("utf-8", "replace")
        titles = re.findall(r"<entry>.*?<title>(.*?)</title>", xml, re.S)
        return re.sub(r"\s+", " ", titles[0]).strip() if titles else None
    if doi:
        req = urllib.request.Request(f"https://api.crossref.org/works/{urllib.parse.quote(doi)}", headers=headers)
        try:
            data = json.loads(urllib.request.urlopen(req, timeout=20).read())
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            raise
        return (data.get("message", {}).get("title") or [None])[0]
    return None


def search_title(title):
    """The closest title on Crossref or arXiv for a reference that has no identifier, or None."""
    headers = {"User-Agent": f"roar-check/{VERSION} (LAION ROAR author kit)"}
    q = urllib.parse.quote(title)
    req = urllib.request.Request(f"https://api.crossref.org/works?rows=3&query.bibliographic={q}",
                                 headers=headers)
    data = json.loads(urllib.request.urlopen(req, timeout=20).read())
    found = [(t or [""])[0] for t in (i.get("title") for i in data.get("message", {}).get("items", []))]
    phrase = urllib.parse.quote(f'ti:"{re.sub(r"[^A-Za-z0-9 ]", " ", title)}"')
    req = urllib.request.Request(f"https://export.arxiv.org/api/query?max_results=3&search_query={phrase}",
                                 headers=headers)
    xml = urllib.request.urlopen(req, timeout=20).read().decode("utf-8", "replace")
    found += [re.sub(r"\s+", " ", t).strip() for t in re.findall(r"<entry>.*?<title>(.*?)</title>", xml, re.S)]
    a = words(title)
    best = max(found, key=lambda t: len(a & words(t)) / max(1, len(a | words(t))), default=None)
    return best if best and len(a & words(best)) / max(1, len(a | words(best))) >= 0.8 else None


def check_references(r, d, online):
    r.start("References")
    bibs = sorted(d.glob("*.bib"))
    if not bibs:
        r.warn("No .bib file found")
        return
    entries = [e for b in bibs for e in parse_bib(b.read_text(encoding="utf-8", errors="replace"))]
    unverifiable = [k for k, f in entries if not (arxiv_id(f) or f.get("doi") or f.get("url"))]
    if unverifiable:
        r.warn("References without a DOI, arXiv ID or URL, so reviewers cannot check them", unverifiable)
    else:
        r.ok(f"All {len(entries)} references have a DOI, arXiv ID or URL")
    if not online:
        return
    bad, mismatch, unfound, checked = [], [], [], 0
    for key, f in entries:
        if not (arxiv_id(f) or f.get("doi")):
            # No identifier: look the title up instead. Books, software and web pages are often
            # not indexed, so a miss is a warning, not an error.
            if f.get("title"):
                try:
                    if not search_title(re.sub(r"[{}\\]", "", f["title"])):
                        unfound.append(key)
                except Exception as e:  # a network problem is not the paper's fault
                    r.warn(f"Could not look up {key}", [str(e)[:100]])
            continue
        try:
            found = lookup(f)
        except Exception as e:  # a network problem is not the paper's fault
            r.warn(f"Could not look up {key}", [str(e)[:100]])
            continue
        checked += 1
        if not found:
            bad.append(key)
        else:
            a, b = words(f.get("title", "")), words(found)
            if a and len(a & b) / max(1, len(a | b)) < 0.6:
                mismatch.append(f"{key}: the identifier points to \u201c{found[:80]}\u201d")
    if bad:
        r.fail("References whose arXiv ID or DOI does not exist (this leads to desk rejection)", bad)
    if mismatch:
        r.warn("References whose title differs from the record their identifier points to", mismatch)
    if unfound:
        r.warn("References without a DOI or arXiv ID that Crossref and arXiv do not know by title;"
               " make sure they exist (references that do not exist lead to desk rejection)", unfound)
    if checked and not bad and not mismatch:
        r.ok(f"{checked} references found on arXiv or Crossref, with matching titles")


# ------------------------------------------------------------------ generation log
EVENT_FIELDS = {
    "instruction": ["content"],
    "message": ["model", "role"],
    "tool_call": ["call_id", "tool", "arguments"],
    "tool_result": ["call_id", "ok"],
    "file": ["path", "sha256", "bytes"],
    "human_edit": ["actor", "path", "sha256", "bytes", "commit", "content"],
    "compute": ["resource", "quantity", "unit"],
    "note": ["content"],
}
SECRETS = [
    (r"(?<![A-Za-z0-9])sk-ant-[A-Za-z0-9_-]{20,}", "Anthropic API key"),
    (r"(?<![A-Za-z0-9])sk-(?!ant-)(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,}", "API key (sk-\u2026)"),
    (r"(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])", "AWS access key"),
    (r"(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{30,}", "GitHub token"),
    (r"(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{30,}", "GitHub token"),
    (r"(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{35}", "Google API key"),
    (r"(?<![A-Za-z0-9])hf_[A-Za-z0-9]{30,}", "Hugging Face token"),
    (r"(?<![A-Za-z0-9])xox[abpr]-[A-Za-z0-9-]{20,}", "Slack token"),
    (r"-----BEGIN [A-Z ]*PRIVATE KEY-----", "private key"),
]
TIMESTAMP = re.compile(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?Z$")


COMMIT = re.compile(r"^([0-9a-f]{40}|[0-9a-f]{64})$")


def parse_time(value):
    m = TIMESTAMP.match(str(value))
    if not m:
        raise ValueError(value)
    return datetime.strptime(m.group(1), "%Y-%m-%dT%H:%M:%S"), float(m.group(2) or 0)


def read_log(r, path):
    opener = gzip.open if path.suffix == ".gz" else open
    with opener(path, "rt", encoding="utf-8") as f:
        raw = f.read()
    records, bad = [], []
    for n, line in enumerate(raw.split("\n"), 1):  # not splitlines(): U+2028 may stand in a string
        if not line.strip():
            continue
        try:
            record = json.loads(line)
            if not isinstance(record, dict):
                raise ValueError("not a JSON object")
            records.append(record)
        except ValueError as e:
            bad.append(f"line {n}: {getattr(e, 'msg', e)}")
    if bad:
        r.fail("Lines that are not JSON objects", bad)
        return raw, None
    if len(records) < 2:
        r.fail("The log needs at least a header and a footer")
        return raw, None
    return raw, records


def find_log(d, log_arg):
    path = Path(log_arg)
    if not path.is_absolute():
        path = d / path
    if not path.exists() and path.with_name(path.name + ".gz").exists():
        path = path.with_name(path.name + ".gz")
    return path


def check_log(r, d, paper, log_arg, manifest):
    r.start("Generation log")
    path = find_log(d, log_arg)
    if not path.exists():
        r.fail(f"{path.name} not found: every submission needs its complete generation log (LOGS.md)")
        return
    raw, records = read_log(r, path)
    if records is None:
        return

    errors = []
    header, footer = records[0], records[-1]
    if manifest and header.get("paper_id") != manifest.get("id"):
        errors.append("header: paper_id does not match the paper")
    if header.get("type") != "header":
        errors.append("the first record must be the header")
    elif header.get("schema") != "roar-log/0.1":
        errors.append(f"header: schema should be roar-log/0.1, not {header.get('schema')!r}")
    for key in ("paper_id", "started", "framework", "models", "operator"):
        if key not in header:
            errors.append(f"header: '{key}' missing")
    models = {}
    for m in header.get("models") or []:
        if isinstance(m, dict) and all(m.get(k) for k in ("id", "family", "version", "effort")):
            models[m["id"]] = m
        else:
            errors.append("header: every model needs 'id', 'family', 'version' and 'effort'"
                          " (its thinking effort; 'default' or 'none' if there is none to name)")
    operator = header.get("operator") if isinstance(header.get("operator"), dict) else {}
    for key, field in (("name", "operator"), ("openreview", "openreview")):
        if manifest and operator.get(key) != manifest.get(field):
            errors.append(f"header: operator '{key}' does not match \\roarset{{{field}}}")
    if footer.get("type") != "footer":
        errors.append("the last record must be the footer")
        footer = {}
    try:
        last_t = parse_time(header.get("started"))
    except ValueError:
        errors.append("header: 'started' must be a UTC timestamp like 2027-05-20T08:00:00Z")
        last_t = None

    events = records[1:-1] if footer else records[1:]
    calls, results, counts = set(), set(), {}
    tokens = {"input": 0, "output": 0}
    gpu_hours, redacted, withheld = 0.0, 0, {}
    written, refs_missing, edits = {}, [], []
    working, initial, during, human_words = False, 0, 0, 0
    for i, ev in enumerate(events, 1):
        kind = ev.get("type")
        counts[kind] = counts.get(kind, 0) + 1
        if kind == "instruction":
            during += working
            initial += not working
            human_words += len(str(ev.get("content", "")).split())
        elif kind in AGENT_WORK and not (kind == "message" and ev.get("role") in ("system", "user")):
            working = True
        where = f"seq {ev.get('seq', '?')} (line {i + 1})"
        if kind not in EVENT_FIELDS:
            errors.append(f"{where}: unknown type {kind!r}")
            continue
        if ev.get("seq") != i:
            errors.append(f"{where}: seq should be {i} (no gaps, no reordering)")
        try:
            t = parse_time(ev.get("t"))
            if last_t and t < last_t:
                errors.append(f"{where}: time goes backwards")
            last_t = t
        except ValueError:
            errors.append(f"{where}: 't' must be a UTC timestamp like 2027-05-20T08:00:00Z")
        for field in EVENT_FIELDS[kind]:
            if field not in ev:
                errors.append(f"{where}: '{field}' missing")
        if kind in ("message", "tool_result") and not any(k in ev for k in ("content", "content_ref", "withheld")):
            errors.append(f"{where}: needs 'content', 'content_ref' or 'withheld'")
        if "withheld" in ev:
            if kind not in ("message", "tool_result"):
                errors.append(f"{where}: only model messages and tool results can be withheld")
            elif not str(ev.get("withheld")).strip():
                errors.append(f"{where}: 'withheld' must say why the content is left out")
            else:
                withheld[str(ev["withheld"]).strip()] = withheld.get(str(ev["withheld"]).strip(), 0) + 1
        if ev.get("redacted"):
            redacted += 1
        ref = ev.get("content_ref")
        if isinstance(ref, dict):
            ref_path = repro.local(path.parent, ref.get("path"))
            if not ref_path.is_file():
                refs_missing.append(f"{where}: {ref.get('path')}")
            elif repro.sha256(ref_path) != ref.get("sha256"):
                errors.append(f"{where}: {ref.get('path')} does not match its sha256")
        if kind == "message":
            if ev.get("model") not in models:
                errors.append(f"{where}: model {ev.get('model')!r} is not listed in the header")
            for k in tokens:
                tokens[k] += int((ev.get("tokens") or {}).get(k, 0) or 0)
        elif kind == "tool_call":
            calls.add(ev.get("call_id"))
        elif kind == "tool_result":
            if ev.get("call_id") not in calls:
                errors.append(f"{where}: result for an unknown call_id {ev.get('call_id')!r}")
            results.add(ev.get("call_id"))
        elif kind == "file":
            written[str(ev.get("path"))] = ev.get("sha256")
        elif kind == "human_edit":
            written[str(ev.get("path"))] = ev.get("sha256")
            edits.append(ev)
            if not str(ev.get("actor") or "").strip() or not str(ev.get("content") or "").strip():
                errors.append(f"{where}: a human edit needs who made it ('actor') and what changed ('content')")
            if not COMMIT.match(str(ev.get("commit"))):
                errors.append(f"{where}: 'commit' must be the full SHA of the Git commit with this edit")
        elif kind == "compute" and ev.get("unit") == "gpu_hours":
            gpu_hours += float(ev.get("quantity") or 0)
    if footer:
        try:
            if last_t and parse_time(footer.get("finished")) < last_t:
                errors.append("footer: 'finished' is earlier than the last event")
        except ValueError:
            errors.append("footer: 'finished' must be a UTC timestamp like 2027-06-02T17:40:00Z")

    if errors:
        r.fail("The log does not follow roar-log/0.1 (LOGS.md)", errors)
    else:
        summary = ", ".join(f"{v} {k}" for k, v in sorted(counts.items()))
        r.ok(f"{len(records)} records, complete and in order ({summary})")
    if calls - results:
        r.warn("Tool calls without a result", sorted(str(c) for c in calls - results))
    if not counts.get("instruction"):
        r.warn("No human instructions in the log; every instruction a human gave the agent must be"
               " logged, including the first one")
    if counts.get("instruction") or edits:
        measured = "Human-edited" if edits else "Steered" if during else "Autonomous"
        summary = (f"{initial + during} human instruction(s), {human_words} words: {initial} before"
                   f" the agent started, {during} while it worked; {len(edits)} human edit(s)")
        declared = str((manifest or {}).get("steering", "")).strip()
        if manifest and edits and declared.lower() != "human-edited":
            r.fail(f"The paper says steering = {declared}, but the log has human edits;"
                   " set steering = Human-edited", [summary])
        elif manifest and declared.lower() == "human-edited" and not edits:
            r.fail("The paper says steering = Human-edited, but the log has no human edits;"
                   " add the person's commits with make log-edit (LOGS.md)", [summary])
        elif manifest and declared.lower() == "autonomous" and during:
            r.fail("The paper says steering = Autonomous, but humans instructed the agent while it"
                   " worked; set steering = Steered", [summary])
        elif manifest and declared.lower() == "steered" and not during:
            r.warn("The paper says steering = Steered, but the log has no instructions after the"
                   " agent started; it could be labelled Autonomous", [summary])
        else:
            r.ok(f"Human input: {measured}", [summary])
    if edits:
        r.ok("Human edits, as declared in the log",
             [f"{ev.get('path')}: {ev.get('actor')}, commit {str(ev.get('commit'))[:12]}:"
              f" {' '.join(str(ev.get('content')).split())}" for ev in edits])
        named = str((manifest or {}).get("humans", "")).lower()
        unnamed = sorted({str(ev.get("actor")) for ev in edits
                          if str(ev.get("actor")).strip().lower() not in named})
        if manifest and unnamed:
            r.fail("People who edited files are missing from \\roarset{humans}", unnamed)
    if refs_missing:
        r.fail("Files the log refers to (content_ref) are missing; submit them with the log", refs_missing)
    if redacted:
        r.ok(f"{redacted} record(s) redacted, not deleted")
    if withheld:
        r.ok(f"{sum(withheld.values())} record(s) with content withheld (allowed, see LOGS.md)",
             [f"{n}x {why}" for why, n in sorted(withheld.items())])

    totals = footer.get("totals") or {}
    off = []
    for k in ("input", "output"):
        stated = totals.get(f"{k}_tokens")
        if stated is not None and tokens[k] and abs(stated - tokens[k]) > 0.01 * max(stated, tokens[k]):
            off.append(f"{k}_tokens: the footer says {stated:,}, the messages add up to {tokens[k]:,}")
    stated = totals.get("gpu_hours")
    if stated is not None and gpu_hours and abs(stated - gpu_hours) > 0.01 * gpu_hours:
        off.append(f"gpu_hours: the footer says {stated:g}, the compute records add up to {gpu_hours:g}")
    if off:
        r.warn("The footer's totals do not match the events", off)

    # The log must end with exactly the submitted files, as they were last written: by the agent,
    # or by a person in a declared edit.
    outputs = [o for o in footer.get("outputs") or [] if isinstance(o, dict)]
    if len({o.get("path") for o in outputs}) != len(outputs):
        r.fail("Duplicate file paths in the log footer")
    if not any(o.get("path") == f"{paper}.tex" for o in outputs):
        r.fail(f"The footer's 'outputs' must include {paper}.tex with its SHA-256")
    differ, unseen, outside, matched = [], [], [], []
    for out in outputs:
        name, digest = str(out.get("path", "")), out.get("sha256")
        f = repro.local(d, name)
        if not f.is_file():
            unseen.append(name)
            continue
        if repro.sha256(f) != digest:
            differ.append(f"{name}: the file here is not the one the log ends with")
            continue
        matched.append(name)
        if name not in written:
            outside.append(f"{name}: the log never records it being written")
        elif written[name] != digest:
            outside.append(f"{name}: changed after the last recorded write")
    hint = "If a person changed them: commit that under their name, then run make log-edit (LOGS.md)"
    if differ:
        r.fail("The files here differ from the log's footer (the log or the files are out of date)",
               [*differ, hint])
    elif matched and not unseen:
        r.ok("Submitted file hashes match the log footer", matched)
    if outside:
        r.fail("Submitted files changed outside the log", [*outside, hint])
    if unseen:
        r.fail("Files listed in the footer are missing", unseen)

    leaks = sorted({what for pattern, what in SECRETS if re.search(pattern, raw)})
    if leaks:
        r.fail("Secrets in the log; replace them with [REDACTED: reason] (LOGS.md)", leaks)
    else:
        r.ok("No API keys, tokens or private keys in the log")

    if manifest:
        declared = str(manifest.get("models", "")).lower()
        undeclared = sorted({m["family"] for m in models.values() if m["family"].lower() not in declared})
        if undeclared:
            r.warn("Model families in the log that \\roarset{models} does not mention", undeclared)
        # Efforts stand in parentheses after the model: Example-LM 1.0 (high)
        named = {part.strip() for group in re.findall(r"\(([^()]*)\)", declared) for part in group.split(",")}
        efforts = sorted({f"{m['family']} {m['version']} ({m['effort']})" for m in models.values()
                          if str(m["effort"]).strip().lower() not in named})
        if efforts:
            r.fail("Name the thinking effort of every model in \\roarset{models}, as in the log", efforts)
    return set(matched), log_files(d, path, events), edits, records


def log_files(d, path, events):
    """The log and the files it refers to."""
    files = {path.relative_to(d).as_posix()}
    for ev in events:
        if isinstance(ev.get("content_ref"), dict):
            files.add((path.parent / ev["content_ref"]["path"]).relative_to(d).as_posix())
    return files


# ------------------------------------------------------------------ human edits
# Any change that the paper's own agent did not make is a human edit. The person commits it under
# their name, --log-edit copies it into the log, and the check compares the log with Git.
KIT_FILES = {".gitignore", ".gitattributes", "AGENTS.md", "DEPENDS.txt", "LICENSE", "LOGS.md", "Makefile",
             "README.md", "REPRODUCE.md", "RUBRIC.md", "agent-text.sh", "build.sh",
             "roar-log.schema.json", "roar2027.cls", "roar_check.py", "roar_reproduce.py"}


def commit_info(root, commit):
    """Author, time (UTC) and message of a commit."""
    author, when, message = repro.git(root, "show", "-s", "--format=%an%x00%ct%x00%B", commit).split("\0", 2)
    return author.strip(), datetime.fromtimestamp(int(when), timezone.utc).replace(tzinfo=None), message.strip()


def commit_files(root, commit, paper, skip=()):
    """What a commit wrote in the paper's folder: {path: bytes}. Leaves out deleted files, the log
    (skip) and what the build makes."""
    prefix = repro.git(root, "rev-parse", "--show-prefix")
    changed = repro.git(root, "diff-tree", "--no-commit-id", "--name-only", "--no-renames",
                        "--diff-filter=d", "--root", "-r", "-z", commit)
    built = (".roar/", f"{paper}-human.", f"{paper}-agent.", f"{paper}-review.")
    files = {}
    for full in sorted(filter(None, changed.split("\0"))):
        name = full[len(prefix):]
        if full.startswith(prefix) and name not in skip and not name.startswith(built):
            files[name] = subprocess.run(["git", "-C", str(root), "show", f"{commit}:{full}"], check=True,
                                         stdout=subprocess.PIPE, stderr=subprocess.PIPE).stdout
    return files


def written_files(events):
    """Every version of a file that the log explains, as (path, sha256)."""
    return {(ev.get("path"), ev.get("sha256")) for ev in events if ev.get("type") in ("file", "human_edit")}


def ai_names(records, manifest=None):
    """Names an agent may commit under: the agents in the log, the framework, the models and the
    author agents."""
    header = records[0]
    framework, operator = header.get("framework"), header.get("operator")
    names = [framework.get("name") if isinstance(framework, dict) else framework]
    names += [m.get("family") for m in header.get("models") or [] if isinstance(m, dict)]
    names += [ev.get("actor") for ev in records[1:] if ev.get("type") in ("file", "tool_call")
              or ev.get("type") == "message" and ev.get("role") == "assistant"]
    names += re.split(r",|\band\b", str((manifest or {}).get("author_agents") or ""))
    names = {str(name).strip().lower() for name in names if str(name or "").strip()}
    return names - {str(operator.get("name") if isinstance(operator, dict) else operator).strip().lower()}


def log_edits(d, paper, log_arg, commits):
    """Add a human_edit record to the log for every file a person changed in these commits."""
    path = find_log(d, log_arg)
    if not path.exists():
        raise ValueError(f"{path.name} not found")
    report = Report()
    raw, records = read_log(report, path)
    if records is None:
        raise ValueError("; ".join(str(x) for i in report.items for x in [i["message"], *i["details"]]))
    if records[0].get("type") != "header" or records[-1].get("type") != "footer":
        raise ValueError(f"{path.name} has no header or no footer yet; run this once the agent has"
                         " finished the log")
    lines = [line for line in raw.split("\n") if line.strip()]
    header, events, footer = records[0], list(zip(records[1:-1], lines[1:-1])), records[-1]
    skip, agents = log_files(d, path, records), ai_names(records)
    separators = (", ", ": ") if '": ' in lines[0] else (",", ":")  # write it as the log is written

    added, people = [], []
    for commit in commits or ["HEAD"]:
        sha = repro.git(d, "rev-parse", "--verify", f"{commit}^{{commit}}")
        if " " in repro.git(d, "show", "-s", "--format=%P", sha):
            raise ValueError(f"{sha[:12]} is a merge; name the commits with the person's own changes")
        author, when, message = commit_info(d, sha)
        if author.lower() in agents:
            raise ValueError(f"{sha[:12]} is by {author}, an AI author of the paper. Log its files as"
                             " 'file' records; if a person made the change, the commit needs their name")
        if not message:
            raise ValueError(f"{sha[:12]} has no message; it must say what was changed and why")
        # The record goes where the edit happened: after everything logged up to that second.
        at = 0
        while at < len(events) and parse_time(events[at][0].get("t"))[0] <= when:
            at += 1
        before = events[at - 1][0]["t"] if at else header["started"]
        t = before if (when, 0.0) < parse_time(before) else when.strftime("%Y-%m-%dT%H:%M:%SZ")
        for name, content in commit_files(d, sha, paper, skip).items():
            digest = hashlib.sha256(content).hexdigest()
            last = next((ev for ev, _ in reversed(events[:at]) if ev.get("path") == name
                         and ev.get("type") in ("file", "human_edit")), None)
            if any(ev.get("commit") == sha and ev.get("path") == name for ev, _ in events):
                continue  # logged already
            if last and last.get("sha256") == digest:
                continue  # the agent wrote exactly this, whoever committed it
            edit = {"seq": 0, "t": t, "type": "human_edit", "actor": author, "path": name,
                    "sha256": digest, "bytes": len(content), "commit": sha, "content": message}
            events.insert(at, (edit, None))
            at += 1
            added.append(edit)
            if author not in people:
                people.append(author)
            later = any(ev.get("path") == name and ev.get("type") in ("file", "human_edit")
                        for ev, _ in events[at:])
            for out in footer.get("outputs") or []:
                if out.get("path") == name and not later:
                    out["sha256"] = digest
    if not added:
        print(f"Nothing to add: {path.name} already explains every file in"
              f" {'this commit' if len(commits) < 2 else 'these commits'}.")
        return
    if parse_time(footer.get("finished")) < parse_time(events[-1][0]["t"]):
        footer["finished"] = events[-1][0]["t"]
    out = [lines[0]]
    for seq, (ev, line) in enumerate(events, 1):
        if ev.get("seq") != seq:
            ev["seq"], line = seq, None
        out.append(line or json.dumps(ev, ensure_ascii=False, separators=separators))
    out.append(json.dumps(footer, ensure_ascii=False, separators=separators))
    part = path.with_name(path.name + ".part")
    with (gzip.open if path.suffix == ".gz" else open)(part, "wt", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(out) + "\n")
    os.replace(part, path)
    print(f"Added to {path.name}:")
    for ev in added:
        print(f"  {ev['path']}: {ev['actor']}, commit {ev['commit'][:12]}: {ev['content'].splitlines()[0]}")
    print(f"Check in {paper}.tex: steering = Human-edited, and humans (or operator) names"
          f" {', '.join(people)}.\nThen commit the log.")


def check_human_edits(r, root, edits, paper="paper", skip=(), written=()):
    """Each human edit in the log is in a commit by the person the log names, with the same bytes."""
    commits, problems = {}, []
    for ev in edits:
        commits.setdefault(ev["commit"], []).append(ev)
    for commit, events in commits.items():
        short = commit[:12]
        try:
            repro.git(root, "merge-base", "--is-ancestor", commit, "HEAD")
        except subprocess.CalledProcessError:
            problems.append(f"{short}: not in the history of this commit (rebased, squashed or a shallow clone?)")
            continue
        author = commit_info(root, commit)[0]
        for name in sorted({str(ev["actor"]).strip() for ev in events}):
            if name.lower() != author.lower():
                problems.append(f"{short}: the log says {name}, the commit's author is {author}")
        files = {name: hashlib.sha256(content).hexdigest()
                 for name, content in commit_files(root, commit, paper, skip).items()}
        for ev in events:
            if ev["path"] not in files:
                problems.append(f"{short}: does not change {ev['path']}")
            elif files[ev["path"]] != ev["sha256"]:
                problems.append(f"{short}: {ev['path']} in the commit does not match the log's sha256")
        listed = {ev["path"] for ev in events}
        extra = [name for name, digest in files.items() if name not in listed and (name, digest) not in written]
        if extra:
            problems.append(f"{short}: also changes files the log does not explain: {', '.join(extra)}")
    if problems:
        r.fail("The human edits in the log do not match their Git commits (make log-edit writes the"
               " records for you)", problems)
    else:
        r.ok(f"{len(commits)} commit(s) with human edits match the log")


def check_commits(r, root, paper, skip, records, manifest):
    """Point out commits since the log started with files that neither the agent nor a person logged."""
    started = parse_time(records[0].get("started"))[0]
    written, names = written_files(records), ai_names(records, manifest)
    words = [set(re.findall(r"\w+", name)) for name in names]
    people = {str(name).strip().lower() for name in
              [*str(manifest.get("humans") or "").split(","), manifest.get("operator")]}

    def is_ai(name):
        name = name.strip().lower()
        mine = set(re.findall(r"\w+", name))
        return name not in people and bool(mine) and any(w and (w <= mine or mine <= w) for w in words)

    found = []
    for commit in repro.git(root, "log", "--no-merges", "--format=%H", "--", ".").split():
        author, when, message = commit_info(root, commit)
        helpers = re.findall(r"^co-authored-by:\s*([^<\n]+)", message, re.I | re.M)
        if when < started or is_ai(author) or any(map(is_ai, helpers)):
            continue
        files = [name for name, content in commit_files(root, commit, paper, skip).items()
                 if name not in KIT_FILES and (name, hashlib.sha256(content).hexdigest()) not in written]
        if files:
            more = f" and {len(files) - 5} more" if len(files) > 5 else ""
            found.append(f"{commit[:12]} by {author}: {', '.join(files[:5])}{more}")
    if found:
        r.warn("The log does not say who wrote these files. If a person did, log it: make log-edit"
               ' COMMIT="..."; if the agent did, its file record is missing', found)


def check_reproduction(r, root, manifest, logged, args):
    r.start("Reproducibility")
    plan = repro.read_plan(root)
    labels = [claim["label"] for claim in manifest["claims"]]
    if len(set(labels)) != len(labels) or set(labels) != set(plan["claims"]):
        r.fail("Every claim label must occur exactly once in the paper and reproduce.json",
               sorted(set(labels) ^ set(plan["claims"])))
    files, own, edits, records = logged
    required = repro.sources(plan) | {"data/" + name for name in plan.get("outputs", [])}
    required.update(p.name for p in root.glob("*.bib"))
    for figure in manifest.get("figures", []):
        name = figure.get("data")
        if repro.public_url(name):
            if name not in {entry["url"] for entry in plan.get("external", [])}:
                r.fail("External figure data needs a pinned external input", [name])
        elif name:
            required.add(name)
    if required - files:
        r.fail("Reproduction files missing from the log footer", sorted(required - files))

    example = manifest.get("status") == "Example" and manifest.get("id") == "0001"
    if args.submission or not example:
        placeholders = {"author_agents": "ExampleAgent", "models": "Example-LM",
                        "framework": "Example Framework", "operator": "A. Operator",
                        "openreview": "~A_Operator1",
                        "logs": "roar2027-example-log"}
        if (manifest.get("status") != "Submitted" or not repro.text(manifest.get("id"))
                or manifest["id"] in ("0000", "0001")
                or any(marker in manifest.get(key, "") for key, marker in placeholders.items())):
            r.fail("Replace the example metadata and set status = Submitted before submitting")
    if "no_experiments" in plan:
        r.ok("Proof or argument evidence declared for each claim", [plan["no_experiments"]])
    else:
        repro.verify_reports(root, plan)
        r.ok("Smoke and full run reports match current inputs, evidence and metric tolerances")

    r.start("Git submission record")
    if example and not args.submission and not args.pin and not (root / ".roar/submission.json").exists():
        r.ok("Unpinned template example only. Real submissions require make submission.")
    elif not r.count(FAIL):
        required = files | own | {"Makefile", "agent-text.sh", "roar2027.cls",
                                        "roar_check.py", "roar_reproduce.py"}
        if edits:
            check_human_edits(r, root, edits, args.paper, own, written_files(records))
            if r.count(FAIL):
                return None
        if not example:
            check_commits(r, root, args.paper, own, records, manifest)
        commit = repro.check_pin(root, manifest["repository"], required, args.pin)
        r.ok("Submission snapshot matches the clean Git commit", [commit, ".roar/submission.json"])
        return commit


# ------------------------------------------------------------------ main
def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="replace")
    ap = argparse.ArgumentParser(description="Check a LAION ROAR 2027 submission before you submit it.")
    ap.add_argument("--paper", default="paper", help="base name of the .tex file (default: paper)")
    ap.add_argument("--dir", default=".", help="folder with the paper and its build (default: .)")
    ap.add_argument("--log", default="generation-log.jsonl",
                    help="generation log, relative to --dir (default: generation-log.jsonl)")
    ap.add_argument("--online", action="store_true", help="look references up on arXiv and Crossref")
    ap.add_argument("--json", action="store_true", help="print the report as JSON")
    ap.add_argument("--strict", action="store_true", help="fail on warnings too")
    ap.add_argument("--pin", action="store_true", help="create the Git archive and submission record")
    ap.add_argument("--submission", action="store_true", help="reject example papers and require a Git pin")
    ap.add_argument("--log-edit", nargs="*", metavar="COMMIT",
                    help="add a person's commits to the log as human edits (default: the latest commit)")
    ap.add_argument("--version", action="version", version=f"roar check {VERSION}")
    args = ap.parse_args()

    d = Path(args.dir).resolve()
    if args.log_edit is not None:
        try:
            return log_edits(d, args.paper, args.log, args.log_edit)
        except subprocess.CalledProcessError as exc:
            sys.exit(f"Git: {(exc.stderr or b'').decode(errors='replace').strip() or exc}")
        except (OSError, ValueError, TypeError, KeyError, AttributeError) as exc:
            sys.exit(f"The log was not changed: {exc}")
    r = Report()
    commit = None
    try:
        check_build(r, d, args.paper)
        manifest = check_manifest(r, d, args.paper)
        check_source(r, d, args.paper)
        check_references(r, d, args.online)
        logged = check_log(r, d, args.paper, args.log, manifest)
        if args.strict and r.count(WARN):
            r.fail("Strict mode rejects warnings")
        if manifest and logged:
            commit = check_reproduction(r, d, manifest, logged, args)
    except subprocess.CalledProcessError as exc:
        r.fail("Git could not verify the submission. Use a clean checkout with a commit.",
               [str(exc)])
    except (OSError, ValueError, TypeError, KeyError, AttributeError, OverflowError) as exc:
        r.fail("Invalid or missing submission input", [str(exc)])
    if args.json:
        print(json.dumps({"tool": "roar check", "version": VERSION, "paper": f"{args.paper}.tex",
                          "git_commit": commit, "errors": r.count(FAIL), "warnings": r.count(WARN), "checks": r.items},
                         indent=2, ensure_ascii=False))
    else:
        r.print_text(args.paper)
    sys.exit(1 if r.count(FAIL) or (args.strict and r.count(WARN)) else 0)


if __name__ == "__main__":
    main()
