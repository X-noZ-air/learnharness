"""Regression tests for the updater's protected automation refusal."""

import contextlib
import io
import json
import os
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / ".github/werft"))
from update import Refusal, record_refusal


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


if __name__ == "__main__":
    unittest.main()
