"""Report eligible version updates for pinned Actions and pre-commit hooks."""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from urllib.error import URLError
from urllib.parse import quote
from urllib.request import Request, urlopen

from github_policy import (
    EXPECTED_DEFAULT_BRANCH,
    EXPECTED_REPOSITORY,
    REPO,
    ROOT,
    GitHub,
    PolicyError,
)

VERSION = re.compile(r"v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)")
REPOSITORY = re.compile(r"[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+")
SHA = re.compile(r"[0-9a-f]{40}")
USES = re.compile(r"^\s*(?:-\s+)?uses:[ \t]+([^\s#]+)(?:[ \t]+#[ \t]*([^\s#]+))?", re.M)
HOOK_SECTION = re.compile(r"^repos:[ \t]*(\[\])?[ \t]*(?:#.*)?$", re.M)
HOOK_ITEM = re.compile(r"^([ \t]*)-[ \t]+", re.M)
HOOK_FIELD = re.compile(r"^[ \t]*(repo|rev):[ \t]+([^\s#]+)", re.M)
COOLDOWN = timedelta(days=7)
LABELS = ("comp:tooling", "dependencies", "enhancement")
# These hook repositories publish tags and use the matching npm release as their authority.
NPM_RELEASES = {
    "rbubley/mirrors-prettier": "prettier",
    "davidanson/markdownlint-cli2": "markdownlint-cli2",
}


@dataclass(frozen=True)
class Pin:
    repository: str
    tag: str
    path: str
    sha: str | None = None


@dataclass(frozen=True)
class Update:
    repository: str
    tag: str
    pins: tuple[Pin, ...]
    sha: str | None = None

    @property
    def marker(self) -> str:
        return f"<!-- ohtia-dependency-update: {self.repository.casefold()}@{self.tag} -->"

    @property
    def patch_action(self) -> bool:
        target = version(self.tag)
        return self.sha is not None and all(version(pin.tag)[:2] == target[:2] for pin in self.pins)


def version(tag: str) -> tuple[int, int, int]:
    match = VERSION.fullmatch(tag)
    if match is None:
        raise PolicyError(f"Expected a stable version tag, got {tag!r}")
    return int(match[1]), int(match[2]), int(match[3])


def hook_pins(root: Path) -> list[Pin]:
    name = ".pre-commit-config.yaml"
    contents = (root / name).read_text(encoding="utf-8")
    declaration = HOOK_SECTION.search(contents)
    if declaration is None:
        raise PolicyError(f"Cannot read the repos list in {name}")
    if declaration[1] == "[]":
        return []
    section = re.split(r"(?m)^[a-zA-Z_][\w-]*:", contents[declaration.end() :], maxsplit=1)[0]
    starts = list(HOOK_ITEM.finditer(section))
    if not starts:
        raise PolicyError(f"Cannot read any entries in the repos list in {name}")
    indent = min(len(item[1]) for item in starts)
    entries = [item for item in starts if len(item[1]) == indent]
    result = []
    for entry, following in zip(entries, entries[1:] + [None], strict=True):
        fields = HOOK_FIELD.findall(
            section[entry.end() : following.start() if following else len(section)]
        )
        repositories = [value.strip("\"'") for key, value in fields if key == "repo"]
        if len(repositories) != 1:
            raise PolicyError(f"Expected one repository per hook entry in {name}")
        remote = repositories[0]
        if remote in {"local", "meta"}:
            continue
        repository = remote.removeprefix("https://github.com/").removesuffix(".git")
        revisions = [value.strip("\"'") for key, value in fields if key == "rev"]
        if (
            not remote.startswith("https://github.com/")
            or not REPOSITORY.fullmatch(repository)
            or len(revisions) != 1
        ):
            raise PolicyError(f"Expected a GitHub hook repository and one revision in {name}")
        version(revisions[0])
        result.append(Pin(repository, revisions[0], name))
    return result


def pins(root: Path) -> list[Pin]:
    result = []
    actions = sorted(
        (
            *root.glob(".github/workflows/*.yml"),
            *root.glob(".github/workflows/*.yaml"),
            *root.glob(".github/actions/**/action.yml"),
            *root.glob(".github/actions/**/action.yaml"),
        )
    )
    for path in actions:
        name = path.relative_to(root).as_posix()
        for ref, tag in USES.findall(path.read_text(encoding="utf-8")):
            ref = ref.strip("\"'")
            if ref.startswith(("./", "$/")):
                continue
            source, _, sha = ref.partition("@")
            repository = "/".join(source.split("/")[:2])
            if (
                not REPOSITORY.fullmatch(repository)
                or not SHA.fullmatch(sha)
                or not VERSION.fullmatch(tag)
            ):
                raise PolicyError(
                    f"Expected a full-SHA GitHub action with a release tag comment in {name}"
                )
            result.append(Pin(repository, tag, name, sha))
    return list(dict.fromkeys(result + hook_pins(root)))


def public_json(url: str) -> object:
    request = Request(url, headers={"User-Agent": "Ohtia dependency version notices"})
    try:
        with urlopen(request, timeout=20) as response:
            return json.load(response)
    except (URLError, OSError, ValueError) as error:
        raise PolicyError(f"Cannot read public metadata at {url}") from error


class PublicGitHub(GitHub):
    """Use unauthenticated reads for upstream repositories."""

    def get(self, endpoint: str) -> object:
        return public_json(f"https://api.github.com/{endpoint}")


def npm_times(package: str) -> dict:
    metadata = public_json(f"https://registry.npmjs.org/{quote(package, safe='')}")
    times = metadata.get("time") if isinstance(metadata, dict) else None
    if not isinstance(times, dict):
        raise PolicyError(f"Invalid npm publication dates for {package}")
    return times


def release_dates(github: GitHub, repository: str) -> dict[str, str | None]:
    endpoint = f"repos/{repository}"
    refs = github.get(f"{endpoint}/git/matching-refs/tags")
    if not isinstance(refs, list) or any(not row["ref"].startswith("refs/tags/") for row in refs):
        raise PolicyError(f"Cannot read upstream tag references for {repository}")
    tags = {tag for row in refs if VERSION.fullmatch(tag := row["ref"].removeprefix("refs/tags/"))}
    npm_package = NPM_RELEASES.get(repository.casefold())
    if npm_package:
        times = npm_times(npm_package)
        return {tag: times.get(tag.removeprefix("v")) for tag in tags}
    rows = github.listing(f"{endpoint}/releases")
    published = {
        row["tag_name"]: row["published_at"]
        for row in rows
        if not row["draft"] and not row["prerelease"]
    }
    provisional = {row["tag_name"] for row in rows if row["draft"] or row["prerelease"]}
    return {tag: published.get(tag) for tag in tags - provisional}


def action_sha(github: GitHub, repository: str, tag: str) -> str:
    commit = github.get(f"repos/{repository}/commits/{tag}")
    if not isinstance(commit, dict) or not SHA.fullmatch(commit.get("sha", "")):
        raise PolicyError(f"Cannot resolve the commit for {repository}@{tag}")
    return commit["sha"]


def discover(github: GitHub, inputs: list[Pin], now: datetime) -> list[Update]:
    grouped: dict[str, list[Pin]] = {}
    for pin in inputs:
        grouped.setdefault(pin.repository, []).append(pin)
    updates = []
    for repository, references in sorted(grouped.items()):
        action_versions = {(pin.tag, pin.sha) for pin in references if pin.sha}
        for tag, sha in sorted(action_versions):
            if action_sha(github, repository, tag) != sha:
                raise PolicyError(
                    f"The version comment for {repository}@{tag} disagrees with its current pin"
                )
        dates = release_dates(github, repository)
        if not dates:
            raise PolicyError(f"No stable release metadata for {repository}")
        current = min(version(pin.tag) for pin in references)
        eligible = []
        for tag, published_at in dates.items():
            if version(tag) <= current:
                continue
            try:
                published = datetime.fromisoformat(published_at or "")
                if not published.tzinfo or published > now:
                    raise ValueError("publication date is outside the accepted time range")
            except (TypeError, ValueError) as error:
                raise PolicyError(
                    f"Cannot establish the publication time for {repository}@{tag}"
                ) from error
            if now - published >= COOLDOWN:
                eligible.append(tag)
        if eligible:
            target = max(eligible, key=lambda tag: (version(tag), tag.startswith("v")))
            affected = tuple(pin for pin in references if version(pin.tag) < version(target))
            sha = (
                action_sha(github, repository, target) if any(pin.sha for pin in affected) else None
            )
            updates.append(Update(repository, target, affected, sha))
    return updates


def missing_notice_labels(issue: dict) -> set[str]:
    return set(LABELS) - {label["name"] for label in issue.get("labels", [])}


def is_bot_notice(issue: dict) -> bool:
    actor = issue.get("user") or {}
    return actor.get("login") == "github-actions[bot]" and actor.get("type") == "Bot"


def verify_reused_notice(github: GitHub, issue: dict, number: int) -> None:
    if not is_bot_notice(issue) or not (missing := missing_notice_labels(issue)):
        return
    # Honor explicit relabeling while still detecting incomplete writes on retries.
    events = github.listing(f"{REPO}/issues/{number}/events")
    removed = {event["label"]["name"] for event in events if event["event"] == "unlabeled"}
    if missing - removed:
        raise PolicyError(f"Dependency issue #{number} is missing required labels")


def tracked(issue: dict, update: Update) -> bool:
    if "pull_request" in issue:
        return False
    text = f"{issue.get('title', '')}\n{issue.get('body') or ''}"
    if is_bot_notice(issue):
        return update.marker in text
    if issue.get("author_association") not in {"OWNER", "MEMBER", "COLLABORATOR"}:
        return False
    repository = re.escape(update.repository)
    number = re.escape(update.tag.removeprefix("v"))
    # Match an explicit target. A version for a different dependency on the same line does not count.
    released = r"(?:@|/releases/tag/|/compare/v?\d+\.\d+\.\d+\.\.\.)"
    named = r"`?[ \t]+(?:(?:from[ \t]+`?v?\d+\.\d+\.\d+`?[ \t]+)?(?:to|at)[ \t]+)?`?"
    return bool(
        re.search(
            rf"(?<![\w.-]){repository}(?:{released}|{named})v?{number}(?![\w-]|\.\d)", text, re.I
        )
    )


def notice(updates: list[Update]) -> dict:
    item = updates[0]
    title = (
        "Adopt GitHub Actions patch updates"
        if all(update.patch_action for update in updates)
        else f"Update {item.repository} to {item.tag}"
    )
    lines = ["## Proposed updates", ""]
    for update in updates:
        current = ", ".join(sorted({pin.tag for pin in update.pins}, key=version))
        paths = ", ".join(f"`{path}`" for path in sorted({pin.path for pin in update.pins}))
        tag_url = f"https://github.com/{update.repository}/releases/tag/{update.tag}"
        pin_text = f" Proposed action SHA `{update.sha}`." if update.sha else ""
        lines.append(
            f"- `{update.repository}` from `{current}` to [`{update.tag}`]({tag_url}) in {paths}.{pin_text}"
        )
    lines.extend(
        [
            "",
            "## Acceptance criteria",
            "",
            "- [ ] Review the upstream release and confirm that the proposed pin still resolves to the intended version.",
            "- [ ] Adopt the applicable pins using the [repository dependency policy](https://github.com/ohtia/ohtia/blob/main/docs/repository-policy.md#dependency-updates) and verify repository checks and CI.",
            "",
            *(update.marker for update in updates),
            "",
        ]
    )
    return {"title": title, "body": "\n".join(lines), "labels": list(LABELS)}


def run(github: GitHub, upstream: GitHub, root: Path, now: datetime, publish: bool) -> None:
    repository = github.get(REPO)
    if not isinstance(repository, dict) or (
        repository.get("full_name"),
        repository.get("default_branch"),
    ) != (EXPECTED_REPOSITORY, EXPECTED_DEFAULT_BRANCH):
        raise PolicyError(
            "Run dependency notices from the Ohtia repository with main as its default branch"
        )
    proposed = discover(upstream, pins(root), now)
    if not proposed:
        print("No eligible dependency version updates.")
        return
    issues = github.listing(f"{REPO}/issues?state=all&sort=created&direction=asc")
    unmatched = []
    for update in proposed:
        existing = next((issue for issue in issues if tracked(issue, update)), None)
        if existing is None:
            unmatched.append(update)
        else:
            number = int(existing["number"])
            verify_reused_notice(github, existing, number)
            print(f"Using issue #{number} for {update.repository}@{update.tag}")
    grouped = [update for update in unmatched if update.patch_action]
    batches = ([grouped] if grouped else []) + [
        [update] for update in unmatched if not update.patch_action
    ]
    for batch in batches:
        payload = notice(batch)
        if not publish:
            print(payload["title"])
            print(payload["body"])
            continue
        _, created = github.request(
            f"{REPO}/issues", method="POST", payload=payload, allowed=(201,)
        )
        number = created["number"]
        if type(number) is not int or number < 1:
            raise PolicyError("GitHub did not return a dependency issue number")
        issue = github.get(f"{REPO}/issues/{number}")
        if (issue.get("title"), issue.get("body")) != (
            payload["title"],
            payload["body"],
        ) or missing_notice_labels(issue):
            raise PolicyError(f"Readback differs for dependency issue #{number}")
        print(f"Created dependency issue #{number}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--publish", action="store_true", help="Open notices in the scheduled GitHub workflow"
    )
    args = parser.parse_args()
    try:
        if args.publish and (
            os.getenv("GITHUB_EVENT_NAME"),
            os.getenv("GITHUB_REPOSITORY"),
            os.getenv("GITHUB_REF"),
        ) != ("schedule", EXPECTED_REPOSITORY, f"refs/heads/{EXPECTED_DEFAULT_BRANCH}"):
            raise PolicyError("Publishing requires the scheduled Ohtia workflow on main")
        run(GitHub(), PublicGitHub(), ROOT, datetime.now(UTC), args.publish)
    except (PolicyError, OSError, AttributeError, KeyError, TypeError, ValueError) as error:
        print(f"Dependency notice check failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
