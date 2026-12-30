"""Regression tests for the updater's protected automation refusal."""

import contextlib
import io
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / ".github/werft"))
from update import (REVIEWED_ADOPTION, REVIEWED_INTEGRATION, SEED, Refusal, classify, git,
                    reconcile_reviewed_adoption, record_refusal)


class AutomationRefusalTests(unittest.TestCase):
    def test_initial_and_repeated_refusals_show_review_steps(self):
        journal = Mock()
        journal.data = {"candidate": None, "last_refusal": None}
        api = Mock()
        files = [".github/workflows/example.yml", "scripts/example.py"]
        failure = Refusal("automation_changed", "check_automation", files=files)

        for run_id in ("100", "101"):
            with self.subTest(run=run_id):
                output = io.StringIO()
                with patch.dict(os.environ, GITHUB_RUN_ID=run_id), contextlib.redirect_stdout(output):
                    record_refusal(api, journal, failure, "v0.8.0")

                log = output.getvalue()
                self.assertIn("Upstream v0.8.0 requires review", log)
                for path in files:
                    self.assertIn(f"  - {json.dumps(path)}", log)
                self.assertIn("triggers, permissions, secrets and external calls", log)
                self.assertIn("exact release ID and commit SHA", log)
                self.assertIn("dispatch Werft upstream updates on werft", log)
                refusal = json.loads(log.splitlines()[-1])
                self.assertEqual(refusal["reason"], "automation_changed")
                self.assertEqual(refusal["details"]["files"], files)
                self.assertTrue(refusal["run_url"].endswith("/100"))

        journal.save.assert_called_once_with()
        api.status.assert_not_called()


class ReviewedAdoptionTests(unittest.TestCase):
    def test_only_the_exact_reviewed_interval_already_in_werft_advances_the_journal(self):
        """The v0.9.3 feature PR leaves the automatic protection for unmerged changes intact."""
        releases = [dict(tag=tag, release_id=release_id, sha=sha)
                    for tag, release_id, sha in REVIEWED_ADOPTION]
        target = releases[-1]
        base = git(["rev-parse", "HEAD"]).stdout.strip()
        pre_pr = git(["rev-parse", f"{REVIEWED_INTEGRATION}^1"]).stdout.strip()
        with TemporaryDirectory() as objects:
            real_objects = git(["rev-parse", "--path-format=absolute", "--git-path", "objects"]).stdout.strip()
            env = dict(os.environ, GIT_OBJECT_DIRECTORY=objects, GIT_ALTERNATE_OBJECT_DIRECTORIES=real_objects)
            merge = git(["cat-file", "commit", REVIEWED_INTEGRATION]).stdout
            upstream_tree = git(["rev-parse", f"{target['sha']}^{{tree}}"]).stdout.strip()
            alternate = git(["hash-object", "-t", "commit", "-w", "--stdin"],
                            stdin=f"tree {upstream_tree}\n{merge.split(chr(10), 1)[1]}", env=env).stdout.strip()
            self.check_adoption(releases, target, base, pre_pr, alternate, env)

    def check_adoption(self, releases, target, base, pre_pr, alternate, env):
        repo = SimpleNamespace(
            ancestor=lambda old, new: git(["merge-base", "--is-ancestor", old, new], env=env, allow_failure=True).returncode == 0,
            upstream_tag=lambda release: git(["cat-file", "-e", f"{release['sha']}^{{commit}}"]),
            fork_branch=lambda branch, sha: git(["cat-file", "-e", f"{sha}^{{commit}}"], env=env),
        )
        self.assertTrue(repo.ancestor(target["sha"], base), "Test checkout must contain the reviewed merge history")
        rules = [
            {"type": "required_status_checks", "parameters": {"strict_required_status_checks_policy": True,
             "required_status_checks": [{"context": "werft/ci", "integration_id": 15368}]}},
            {"type": "pull_request", "parameters": {"allowed_merge_methods": ["merge"]}},
            {"type": "non_fast_forward"},
        ]
        cases = (
            ("not yet landed", pre_pr, releases, SEED),
            ("different integration with upstream ancestry", alternate, releases, SEED),
            ("changed release identity", base, [*releases[:-1], {**target, "release_id": releases[-2]["release_id"]}], SEED),
            ("landed exact interval", base, releases, target),
        )
        for name, branch_sha, seen, want in cases:
            with self.subTest(name=name):
                saved = []
                data = {"accepted": SEED, "seen": {item["tag"]: item for item in [SEED, *seen]},
                        "last_successful_base_sha": pre_pr, "candidate": None}
                journal = SimpleNamespace(data=data, save=lambda: saved.append(dict(data)))
                api = SimpleNamespace(branch_sha=lambda branch: branch_sha, request=lambda endpoint: rules)
                with contextlib.redirect_stdout(io.StringIO()):
                    reconcile_reviewed_adoption(api, repo, journal, "werft")
                self.assertEqual(data["accepted"], want)
                self.assertEqual([entry["accepted"] for entry in saved], [target] if want == target else [])
                if want == target:
                    self.assertEqual(data["outcome"]["reviewed_tags"], ["v0.8.0", "v0.9.0", "v0.9.1", "v0.9.2", "v0.9.3"])
        with self.assertRaises(Refusal) as blocked:
            classify(repo, base, SEED, releases[0], replay=False)
        self.assertEqual((str(blocked.exception), blocked.exception.step), ("automation_changed", "check_automation"))


if __name__ == "__main__":
    unittest.main()
