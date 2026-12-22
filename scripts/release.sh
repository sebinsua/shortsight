#!/bin/bash
# Release all three packages: bump, commit, tag, push, publish with a 2FA code each, and create the GitHub release.
# Usage: scripts/release.sh <version> <notes.md>. If it stops part-way, run it again.
set -euo pipefail

stop() {
	echo "$1" >&2
	exit 1
}

version="${1:-}"
notes="${2:-}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && -s "$notes" ]] || stop "Usage: scripts/release.sh <version> <notes.md>"
notes="$(cd "$(dirname "$notes")" && pwd)/$(basename "$notes")"
cd "$(dirname "$0")/.."

[ "$(git branch --show-current)" = main ] || stop "Not on main."
[ -z "$(git status --porcelain)" ] || stop "There are uncommitted changes. Notes can be kept outside the repository."
npm whoami >/dev/null 2>&1 || stop "Not logged in to npm. Run: npm login"
gh auth status >/dev/null 2>&1 || stop "Not logged in to GitHub. Run: gh auth login"
git fetch -q origin main
git merge-base --is-ancestor origin/main HEAD || stop "main is behind origin/main. Pull first."

if [ "$(git log -1 --format=%s)" != "Release v$version" ]; then
	! git rev-parse -q --verify "refs/tags/v$version" >/dev/null || stop "v$version is already tagged on another commit."
	# The packages require each other at exactly this version.
	VERSION="$version" node --input-type=module <<'JS'
import { readFileSync, writeFileSync } from "node:fs";
const names = ["sightread", "shorthand-code", "pi-shorthand"];
const edit = (path, change) => {
	const json = JSON.parse(readFileSync(path, "utf8"));
	change(json);
	writeFileSync(path, `${JSON.stringify(json, null, "\t")}\n`);
};
const bump = (manifest) => {
	manifest.version = process.env.VERSION;
	for (const listed of [manifest.dependencies, manifest.peerDependencies])
		for (const name of names) if (listed?.[name]) listed[name] = process.env.VERSION;
};
for (const name of names) edit(`packages/${name}/package.json`, bump);
edit("package-lock.json", ({ packages }) => names.forEach((name) => bump(packages[`packages/${name}`])));
JS
	git commit -q -m "Release v$version" package-lock.json packages/*/package.json
fi

git rev-parse -q --verify "refs/tags/v$version" >/dev/null || git tag "v$version"
[ "$(git rev-parse "v$version^{commit}")" = "$(git rev-parse HEAD)" ] || stop "v$version is tagged on another commit."
git push --atomic origin main "v$version"

skipped=
for package in sightread shorthand-code pi-shorthand; do
	while :; do
		read -rp "2FA code for $package (Enter to skip it): " code
		if [ -z "$code" ]; then
			skipped="$skipped $package"
			break
		fi
		npm publish -w "$package" --otp "$code" && break
		echo "$package wasn't published. Try a new code, or press Enter to skip it."
	done
done

if [ -n "$skipped" ]; then
	read -rp "Skipped:$skipped. Create the GitHub release anyway? [y/N] " answer
	[ "$answer" = y ] || stop "No GitHub release yet. Run this again to finish, skipping what's already published."
fi
gh release create "v$version" --verify-tag --title "shortsight $version" --notes-file "$notes"
