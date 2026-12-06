"""Select reviewed CI output and copy only public website files into a fresh directory."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import shutil
import stat
import subprocess
import zipfile

REPO = "sniffy/sniffy"
API = f"repos/{REPO}"
WORKFLOW = ".github/workflows/pr.yml"
LIMIT = 128 * 1024 * 1024


def require(condition, message):
    if not condition:
        raise ValueError(message)


def api(path):
    return json.loads(subprocess.check_output(["gh", "api", f"{API}/{path}"]))


def pages(path, key):
    for number in range(1, 101):
        items = api(f"{path}?per_page=100&page={number}")[key]
        yield from items
        if len(items) < 100:
            return
    raise ValueError("Too many results to verify")


def verify(pr, run, number, run_id, sha):
    require(pr["number"] == number and pr["state"] == "open", "PR must be open")
    require(pr["base"]["ref"] == "develop", "PR must target develop")
    for side in ("base", "head"):
        repo = pr[side]["repo"]
        require(repo and repo["full_name"] == REPO and not repo["private"], "Public same-repository PR required")
    require(pr["head"]["sha"] == sha == run["head_sha"], "PR head changed or run SHA differs")
    require(run["id"] == run_id and run["path"] == WORKFLOW and run["event"] == "pull_request",
            "Wrong run or workflow")
    require(run["head_repository"]["full_name"] == REPO and run["repository"]["full_name"] == REPO,
            "Wrong run repository")
    require(run["conclusion"] == "success" and run["run_attempt"] == 1, "Successful first-attempt run required")
    require(any(p["number"] == number and p["head"]["sha"] == sha for p in run["pull_requests"]),
            "Run is not associated with this PR head")


def identify(number, run_id, sha, trusted):
    require(number > 0 and run_id > 0 and re.fullmatch("[0-9a-f]{40}", sha), "Invalid PR, run ID or SHA")
    pr = api(f"pulls/{number}")
    run = api(f"actions/runs/{run_id}")
    verify(pr, run, number, run_id, sha)
    refs = {trusted, sha, pr["base"]["sha"], next(p["base"]["sha"] for p in run["pull_requests"]
                                                  if p["number"] == number)}
    require(len({api(f"contents/{WORKFLOW}?ref={ref}")["sha"] for ref in refs}) == 1,
            "The producer workflow differs from the trusted workflow")
    jobs = [j for j in pages(f"actions/runs/{run_id}/attempts/1/jobs", "jobs") if j["name"] == "Website"]
    require(len(jobs) == 1 and jobs[0]["conclusion"] == "success" and any(
        s["name"] == "Upload complete reviewable website" and s["conclusion"] == "success"
        for s in jobs[0]["steps"]), "Successful Website upload required")
    matches = [a for a in pages(f"actions/runs/{run_id}/artifacts", "artifacts")
               if a["name"] == f"sniffy-website-{sha}"]
    require(len(matches) == 1, "Expected exactly one matching artifact")
    a = matches[0]
    require(not a["expired"] and 0 < a["size_in_bytes"] <= LIMIT and
            re.fullmatch("sha256:[0-9a-f]{64}", a["digest"] or ""), "Unavailable or invalid artifact")
    require(a["workflow_run"]["id"] == run_id and a["workflow_run"]["head_sha"] == sha,
            "Artifact provenance mismatch")
    return a


def stage(archive, digest, target):
    require("sha256:" + hashlib.file_digest(archive, "sha256").hexdigest() == digest, "ZIP digest mismatch")
    target.mkdir()  # Never overlay previously staged files.
    with zipfile.ZipFile(archive) as z:
        entries = z.infolist()
        require(len(entries) <= 20000 and sum(e.file_size for e in entries) <= LIMIT, "Archive exceeds pilot limits")
        for entry in entries:
            name = entry.filename.rstrip("/")
            parts = name.split("/")
            require(all(re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9.~_-]*", p) for p in parts)
                    or name == ".node-version", "Unexpected archive path")
            require(stat.S_IFMT(entry.external_attr >> 16) in (0, stat.S_IFREG, stat.S_IFDIR),
                    "Expected ordinary static files")
            if entry.is_dir() or name in {"preview.mjs", ".node-version"} or parts[-1] == "README.md":
                continue
            allowed = (name in {"404.html", "index.html", "favicon.ico", "sitemap.xml"} or
                       re.fullmatch(r"search-index-docs-default-[a-zA-Z0-9.-]+\.json", name) or
                       (parts[0] in {"docs", "use-cases"} and parts[-1] == "index.html") or
                       (parts[0] in {"assets", "img"} and
                        (Path(name).suffix in {".js", ".css", ".gif", ".png", ".svg", ".jpg", ".jpeg",
                                               ".webp", ".woff", ".woff2"} or name.endswith(".js.LICENSE.txt"))))
            require(allowed and entry.file_size <= 25 * 1024 * 1024, "Unexpected public asset or size")
            path = target / name
            path.parent.mkdir(parents=True, exist_ok=True)
            with z.open(entry) as src, path.open("xb") as dst:
                shutil.copyfileobj(src, dst)
    for name in ("index.html", "404.html", "docs/index.html"):
        require((target / name).is_file(), f"Missing {name}")
    (target / "_headers").write_text("/*\n  X-Robots-Tag: noindex\n", encoding="ascii")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("pr")
    parser.add_argument("run")
    parser.add_argument("sha")
    parser.add_argument("trusted")
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    require(all(re.fullmatch(r"[1-9][0-9]{0,15}", v) for v in (args.pr, args.run)), "Invalid numeric ID")
    artifact = identify(int(args.pr), int(args.run), args.sha, args.trusted)
    with (args.directory / "website.zip").open("x+b") as archive:
        download = subprocess.run(
            ["gh", "api", f"{API}/actions/artifacts/{artifact['id']}/zip"],
            stdout=archive, stderr=subprocess.DEVNULL,
        )
        require(download.returncode == 0, "Artifact ZIP download failed; check Actions access, retention and storage connectivity")
        require(archive.tell() == artifact["size_in_bytes"], "Downloaded archive size differs from GitHub metadata")
        archive.seek(0)
        stage(archive, artifact["digest"], args.directory / "public")
    print(f"PR #{args.pr} at `{args.sha}` from [Website CI](https://github.com/{REPO}/actions/runs/{args.run})"
          f" · artifact {artifact['id']} · `{artifact['digest']}`")
