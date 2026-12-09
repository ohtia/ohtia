"""Exercise dependency notifications with synthetic registry and GitHub records."""

import io
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import dependency_updates as updates

NOW = datetime(2026, 12, 9, tzinfo=UTC)
PIN_SHA = "a" * 40
TARGET_SHA = "b" * 40


def release(tag, days=7, draft=False, prerelease=False):
    return {
        "tag_name": tag,
        "published_at": (NOW - timedelta(days=days)).isoformat(),
        "draft": draft,
        "prerelease": prerelease,
    }


class GitHub:
    def __init__(self):
        self.releases = {
            "acme/action": [release("v1.2.0", 30), release("v1.2.1"), release("v1.2.2", 6)],
            "acme/another": [release("v1.2.0", 30), release("v1.2.1")],
            "acme/hook": [release("v2.0.0", 10)],
        }
        self.tags = {}
        self.issues = []
        self.events = {}
        self.writes = []
        self.calls = []
        self.drop_written_labels = False

    def get(self, endpoint):
        self.calls.append(endpoint)
        if endpoint == updates.REPO:
            return {"full_name": "ohtia/ohtia", "default_branch": "main"}
        if endpoint.endswith("/git/matching-refs/tags"):
            repository = endpoint.removeprefix("repos/").removesuffix("/git/matching-refs/tags")
            tags = self.tags.get(repository)
            if tags is None:
                tags = [row["tag_name"] for row in self.releases[repository]]
            return [{"ref": f"refs/tags/{tag}"} for tag in tags]
        if "/commits/" in endpoint:
            return {"sha": PIN_SHA if endpoint.endswith("/v1.2.0") else TARGET_SHA}
        if endpoint.startswith(f"{updates.REPO}/issues/"):
            return next(x for x in self.issues if x["number"] == int(endpoint.rsplit("/", 1)[1]))
        raise AssertionError(endpoint)

    def listing(self, endpoint):
        self.calls.append(endpoint)
        repository, name = endpoint.removeprefix("repos/").rsplit("/", 1)
        if name == "events":
            return self.events.get(int(repository.rsplit("/", 1)[1]), [])
        if name == "releases":
            return self.releases[repository]
        if endpoint == f"{updates.REPO}/issues?state=all&sort=created&direction=asc":
            return self.issues[:]
        raise AssertionError(endpoint)

    def request(self, endpoint, method, payload, allowed):
        assert (endpoint, method, allowed) == (f"{updates.REPO}/issues", "POST", (201,))
        self.writes.append(payload)
        number = 100 + len(self.writes)
        issue = {
            **payload,
            "number": number,
            "state": "open",
            "labels": [{"name": label} for label in payload["labels"]],
            "user": {"login": "github-actions[bot]", "type": "Bot"},
        }
        if self.drop_written_labels:
            issue["labels"] = []
        self.issues.append(issue)
        return 201, issue


class DependencyUpdateTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.write(".github/workflows/check.yml", f"    - uses: acme/action@{PIN_SHA} # v1.2.0\n")
        self.write(
            ".pre-commit-config.yaml",
            "repos:\n  - repo: https://github.com/acme/hook\n    rev: v1.2.0\n",
        )
        self.github = GitHub()

    def write(self, path, content):
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(content, encoding="utf-8")

    def scan(self, publish=False):
        with redirect_stdout(io.StringIO()):
            updates.run(self.github, self.github, self.root, NOW, publish)

    def test_pins_include_composite_actions_and_ignore_local_references(self):
        self.write(
            ".github/actions/demo/action.yaml",
            f"- uses: 'acme/another/path@{PIN_SHA}' # v1.2.0\n- uses: $/.github/actions/local\n",
        )
        self.assertEqual(
            [(p.repository, p.tag) for p in updates.pins(self.root)],
            [("acme/another", "v1.2.0"), ("acme/action", "v1.2.0"), ("acme/hook", "v1.2.0")],
        )

    def test_hook_entries_allow_other_indent_and_field_order(self):
        for indent in ("", "    "):
            with self.subTest(indent=indent):
                self.write(
                    ".pre-commit-config.yaml",
                    f"repos:\n{indent}- rev: v1.2.0\n{indent}  repo: https://github.com/acme/hook\n{indent}- repo: local\n",
                )
                self.assertEqual(
                    updates.hook_pins(self.root),
                    [updates.Pin("acme/hook", "v1.2.0", ".pre-commit-config.yaml")],
                )

    def test_missing_hook_entry_fails_instead_of_disappearing(self):
        self.write(".pre-commit-config.yaml", "repos:\n  - rev: v1.2.0\n    hooks: []\n")
        with self.assertRaisesRegex(updates.PolicyError, "one repository"):
            self.scan(publish=True)
        self.assertEqual(self.github.writes, [])

    def test_unpinned_remote_action_reports_a_metadata_error(self):
        self.write(".github/workflows/check.yml", "- uses: acme/action@v1\n")
        with self.assertRaisesRegex(updates.PolicyError, "full-SHA"):
            self.scan()

    def test_release_cooldown_and_prereleases(self):
        self.github.releases["acme/action"] += [
            release("v1.2.3", draft=True),
            release("v2.0.0", prerelease=True),
        ]
        planned = updates.discover(self.github, updates.pins(self.root), NOW)
        self.assertEqual(
            [(u.repository, u.tag, u.sha) for u in planned],
            [("acme/action", "v1.2.1", TARGET_SHA), ("acme/hook", "v2.0.0", None)],
        )

    def test_tag_only_hooks_use_the_registry_release_date(self):
        self.write(
            ".pre-commit-config.yaml",
            "repos:\n  - repo: https://github.com/rbubley/mirrors-prettier\n    rev: v3.0.0\n",
        )
        self.github.tags["rbubley/mirrors-prettier"] = ["v3.0.0", "v3.0.1", "v3.0.2"]
        dates = {
            "3.0.1": release("v3.0.1")["published_at"],
            "3.0.2": release("v3.0.2", 3)["published_at"],
        }
        with patch.object(updates, "npm_times", return_value=dates) as times:
            planned = updates.discover(self.github, updates.pins(self.root), NOW)
        times.assert_called_once_with("prettier")
        self.assertEqual(planned[-1].tag, "v3.0.1")

    def test_groups_action_patches_and_keeps_hook_notices_separate(self):
        self.write(".github/workflows/another.yaml", f"- uses: acme/another@{PIN_SHA} # v1.2.0\n")
        self.scan(publish=True)
        group, hook = self.github.writes
        self.assertEqual(group["title"], "Adopt GitHub Actions patch updates")
        self.assertIn("acme/action@v1.2.1", group["body"])
        self.assertIn("acme/another@v1.2.1", group["body"])
        self.assertIn(TARGET_SHA, group["body"])
        self.assertEqual(hook["title"], "Update acme/hook to v2.0.0")
        self.scan(publish=True)
        self.assertEqual(len(self.github.writes), 2)

    def test_reuses_matching_open_and_closed_work(self):
        self.github.issues = [
            {
                "number": 11,
                "state": "open",
                "title": "Adopt acme/action v1.2.1",
                "author_association": "OWNER",
            },
            {
                "number": 12,
                "state": "closed",
                "title": "Adopt acme/hook v2.0.0",
                "author_association": "MEMBER",
            },
        ]
        self.scan(publish=True)
        self.assertEqual(self.github.writes, [])

    def test_pull_requests_and_unrelated_version_matches_do_not_suppress_notices(self):
        self.github.issues = [
            {
                "number": 10,
                "pull_request": {},
                "title": "Adopt acme/action v1.2.1",
                "author_association": "OWNER",
            },
            {"number": 11, "title": "Adopt acme/action v1.2.10", "author_association": "OWNER"},
        ]
        self.scan(publish=True)
        self.assertEqual(len(self.github.writes), 2)

    def test_other_dependency_version_does_not_suppress_notice(self):
        self.github.issues = [
            {
                "number": 11,
                "title": "Update acme/action to v1.2.0 and acme/hook to v1.2.1",
                "author_association": "OWNER",
            }
        ]
        self.scan(publish=True)
        self.assertEqual(len(self.github.writes), 2)

    def test_compare_links_and_trailing_punctuation_match_exact_targets(self):
        self.github.issues = [
            {"number": 11, "title": "Update acme/action to v1.2.1.", "author_association": "OWNER"},
            {
                "number": 12,
                "body": "[Upgrade](https://github.com/acme/hook/compare/v1.2.0...v2.0.0).",
                "author_association": "OWNER",
            },
        ]
        self.scan(publish=True)
        self.assertEqual(self.github.writes, [])

    def test_retry_fails_until_persisted_notice_has_the_required_labels(self):
        self.github.drop_written_labels = True
        with self.assertRaisesRegex(updates.PolicyError, "Readback differs"):
            self.scan(publish=True)
        self.assertEqual(len(self.github.writes), 1)
        with self.assertRaisesRegex(updates.PolicyError, "missing required labels"):
            self.scan(publish=True)
        self.assertEqual(len(self.github.writes), 1)
        self.github.issues[0]["labels"] = [{"name": label} for label in updates.LABELS]
        self.github.drop_written_labels = False
        self.scan(publish=True)
        self.assertEqual(len(self.github.writes), 2)

    def test_triaged_notice_still_matches_after_maintainers_change_labels(self):
        for state in ("open", "closed"):
            with self.subTest(state=state):
                self.github = GitHub()
                self.github.releases["acme/hook"] = [release("v1.2.0")]
                self.scan(publish=True)
                issue = self.github.issues[0]
                issue["state"] = state
                issue["labels"] = [
                    {"name": label} for label in ("comp:tooling", "dependencies", "bug")
                ]
                self.github.events[issue["number"]] = [
                    {"event": "unlabeled", "label": {"name": "enhancement"}},
                    {"event": "labeled", "label": {"name": "bug"}},
                ]
                self.github.releases["acme/hook"] = [release("v2.0.0")]
                self.scan(publish=True)
                self.assertEqual(len(self.github.writes), 2)
                self.assertEqual(self.github.writes[1]["title"], "Update acme/hook to v2.0.0")

    def test_new_stable_tag_without_required_release_date_blocks_all_writes(self):
        self.github.tags["acme/hook"] = ["v2.0.0", "v2.0.1"]
        with self.assertRaisesRegex(updates.PolicyError, "publication time.*acme/hook@v2.0.1"):
            self.scan(publish=True)
        self.assertEqual(self.github.writes, [])

    def test_dry_run_and_no_eligible_updates_keep_github_read_only(self):
        self.scan()
        self.assertEqual(self.github.writes, [])
        self.github.releases["acme/action"] = [release("v1.2.0", 8)]
        self.github.releases["acme/hook"] = [release("v1.3.0", 1)]
        self.github.calls.clear()
        self.scan(publish=True)
        self.assertEqual(self.github.writes, [])
        self.assertFalse(any("/issues" in endpoint for endpoint in self.github.calls))

    def test_late_metadata_error_prevents_every_write(self):
        self.github.releases["acme/hook"] = [release("v2.0.0") | {"published_at": None}]
        with self.assertRaisesRegex(updates.PolicyError, "publication time"):
            self.scan(publish=True)
        self.assertEqual(self.github.writes, [])

    def test_drifted_action_annotation_fails_before_publication(self):
        self.write(".github/workflows/check.yml", f"- uses: acme/action@{TARGET_SHA} # v1.2.0\n")
        with self.assertRaisesRegex(updates.PolicyError, "disagrees"):
            self.scan(publish=True)
        self.assertEqual(self.github.writes, [])


if __name__ == "__main__":
    unittest.main()
