import copy
import hashlib
import io
from pathlib import Path
import tempfile
import unittest
import zipfile

from prepare import stage, verify


class PreviewContract(unittest.TestCase):
    def test_requires_matching_open_pr_and_successful_producer(self):
        repo = {"full_name": "sniffy/sniffy", "private": False}
        pr = {"number": 7, "state": "open", "base": {"ref": "develop", "repo": repo},
              "head": {"sha": "abc", "repo": repo}}
        run = {"id": 9, "head_sha": "abc", "path": ".github/workflows/pr.yml", "event": "pull_request",
               "run_attempt": 1, "conclusion": "success", "head_repository": repo, "repository": repo,
               "pull_requests": [{"number": 7, "head": {"sha": "abc"}}]}
        verify(pr, run, 7, 9, "abc")
        fork = copy.deepcopy(pr)
        fork["head"]["repo"] = {"full_name": "other/sniffy", "private": False}
        for pull, ci in [(fork, run), (dict(pr, state="closed"), run), (pr, dict(run, head_sha="old")),
                         (pr, dict(run, event="push")), (pr, dict(run, pull_requests=[])),
                         (pr, dict(run, conclusion="failure")), (pr, dict(run, run_attempt=2))]:
            with self.assertRaises(ValueError):
                verify(pull, ci, 7, 9, "abc")

    def test_static_only_staging_and_digest(self):
        for extra in ("preview.mjs", "../outside", "_headers", "assets/.env", "wrangler.json", "docs/config.js"):
            data = io.BytesIO()
            with zipfile.ZipFile(data, "w") as archive:
                for name in ("index.html", "404.html", "docs/index.html", extra):
                    archive.writestr(name, "fixture")
            digest = "sha256:" + hashlib.sha256(data.getvalue()).hexdigest()
            with tempfile.TemporaryDirectory() as temp:
                target = Path(temp) / "public"
                data.seek(0)
                with self.assertRaisesRegex(ValueError, "digest mismatch"):
                    stage(data, "wrong", target)
                data.seek(0)
                if extra == "preview.mjs":
                    stage(data, digest, target)
                    self.assertFalse((target / extra).exists())
                    self.assertEqual((target / "docs/index.html").read_text(), "fixture")
                else:
                    with self.assertRaises(ValueError):
                        stage(data, digest, target)
