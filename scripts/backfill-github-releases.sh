#!/usr/bin/env bash
# backfill-github-releases.sh -- create the GitHub Release object for every
# `v*` git tag that does not have one yet. Re-runnable: a tag that already has
# a release is skipped, so a second run is a no-op.
#
# Why this exists: `.github/workflows/release.yml` creates a GitHub Release
# automatically for each NEW tag, but tags cut before that job existed have no
# Release, so the Releases tab lags the npm registry. This script backfills
# those older tags once. It does not touch `release.yml`, move any tag, or
# publish anything to npm.
#
# Usage:
#   scripts/backfill-github-releases.sh [--dry-run] [--repo OWNER/REPO]
#
#   --dry-run   print, per tag, the decision (create / skip), the title, the
#               --latest flag and the release body; write nothing to GitHub.
#   --repo      target repository (default: Kromatic-Innovation/ideate-core;
#               the REPO environment variable is honoured too).
#
# Requires: git (with the tags fetched), gh (authenticated; `contents: write`
# is only needed when not using --dry-run), awk, sort.
#
# Behaviour, mirroring the `gh-release` job in release.yml so a backfilled
# release looks the same as an automatic one:
#   - Title is the tag name verbatim (e.g. `v0.5.0`).
#   - Body is the tag's own CHANGELOG.md section: the lines after the
#     `## [X.Y.Z]` heading up to, not including, the next `## [` heading. The
#     heading is matched with index()==1 (literal, not a regex) exactly as in
#     release.yml. Link-reference footer lines (`[x.y.z]: https://...`) are
#     also dropped so the final section of the file cannot pick them up.
#
# Deliberate differences from release.yml:
#   - Fallback when a tag has no CHANGELOG section: the ANNOTATED tag message.
#     release.yml falls back to GitHub generated notes instead. A tag that has
#     neither (e.g. a lightweight tag) is a hard error here: an empty or
#     auto-generated body is never posted.
#   - Latest marker: release.yml sends make_latest=legacy through the REST
#     API. This script uses `gh release create`, passing `--latest` only for
#     the highest-semver tag and `--latest=false` for every other tag, so
#     creating old releases cannot demote the newest one.
#
# Iteration is over existing git tags, never over CHANGELOG headings, so a
# CHANGELOG section with no tag (an unreleased or never-tagged version) never
# produces a release. Tags are processed oldest first, by semver order.

set -euo pipefail

REPO="${REPO:-Kromatic-Innovation/ideate-core}"
DRY_RUN=0

usage() {
  sed -n '2,/^set -euo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --repo)
      [ "$#" -ge 2 ] || { echo "error: --repo needs a value" >&2; exit 2; }
      REPO="$2"
      shift
      ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

ROOT="$(git rev-parse --show-toplevel)"
cd "$ROOT"

if [ ! -f CHANGELOG.md ]; then
  echo "error: CHANGELOG.md not found in $ROOT" >&2
  exit 1
fi

# Strict semver tags only, oldest first. Anything else matching `v*` is
# reported and ignored rather than guessed at.
TAGS=()
while IFS= read -r t; do
  [ -n "$t" ] || continue
  if [[ "$t" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    TAGS+=("$t")
  else
    echo "warning: ignoring non-semver tag '$t'" >&2
  fi
done < <(git tag -l 'v*' | sort -V)

if [ "${#TAGS[@]}" -eq 0 ]; then
  echo "error: no v<major>.<minor>.<patch> tags found; fetch tags first (git fetch --tags)" >&2
  exit 1
fi

# Highest semver tag gets --latest; computed from the list, not hard-coded.
HIGHEST="${TAGS[$((${#TAGS[@]} - 1))]}"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# extract_changelog VERSION -> section body on stdout (may be empty)
extract_changelog() {
  awk -v ver="$1" '
    index($0, "## [" ver "]") == 1 { f = 1; next }
    f && index($0, "## [") == 1 { exit }
    f && $0 ~ /^\[[^]]+\]: / { next }
    f { print }
  ' CHANGELOG.md
}

# has_content FILE -> success when FILE has any non-whitespace character
has_content() {
  grep -q '[^[:space:]]' "$1"
}

# Pass 1: decide and build every body before writing anything, so a tag with
# no usable body aborts the run before any release is created.
TO_CREATE=()
ERRORS=0
for tag in "${TAGS[@]}"; do
  if gh release view "$tag" --repo "$REPO" >/dev/null 2>&1; then
    echo "SKIP   $tag: release already exists"
    continue
  fi

  version="${tag#v}"
  body="$WORK/$tag.md"
  source_desc="CHANGELOG.md section"
  extract_changelog "$version" >"$body"

  if ! has_content "$body"; then
    # %(contents) on a lightweight tag returns the tagged COMMIT's message, so
    # only trust it when the tag is a real (annotated) tag object.
    if [ "$(git cat-file -t "refs/tags/$tag")" = "tag" ]; then
      git tag -l --format='%(contents)' "$tag" >"$body"
      source_desc="annotated tag message"
    fi
  fi

  if ! has_content "$body"; then
    echo "ERROR  $tag: no CHANGELOG.md section for $version and no annotated tag message; refusing to post an empty body" >&2
    ERRORS=$((ERRORS + 1))
    continue
  fi

  if [ "$tag" = "$HIGHEST" ]; then
    latest_flag="--latest"
  else
    latest_flag="--latest=false"
  fi

  echo "CREATE $tag: title='$tag' $latest_flag body=$source_desc"
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "----- body for $tag -----"
    cat "$body"
    echo "----- end body for $tag -----"
  fi
  TO_CREATE+=("$tag|$latest_flag")
done

if [ "$ERRORS" -ne 0 ]; then
  echo "error: $ERRORS tag(s) have no usable release body; nothing was created" >&2
  exit 1
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo "dry run: ${#TO_CREATE[@]} release(s) would be created in $REPO; nothing written"
  exit 0
fi

# Pass 2: create, oldest first.
CREATED=0
for entry in ${TO_CREATE[@]+"${TO_CREATE[@]}"}; do
  tag="${entry%%|*}"
  latest_flag="${entry#*|}"
  gh release create "$tag" \
    --repo "$REPO" \
    --verify-tag \
    --title "$tag" \
    --notes-file "$WORK/$tag.md" \
    "$latest_flag"
  CREATED=$((CREATED + 1))
done

echo "done: created $CREATED release(s) in $REPO"
