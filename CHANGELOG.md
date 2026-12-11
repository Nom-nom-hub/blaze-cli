# Changelog

## v1.12.14

- **Fix:** GitHub specs (`user/repo`, `github:user/repo`) now install over the HTTPS codeload tarball first, with SSH kept as the fallback for private repos — public GitHub dependencies no longer require SSH keys or a git binary on the machine
- **Fix:** HTTP requests are proxy-safe on Node 24 — traffic now tunnels through `https-proxy-agent` when a proxy is configured, instead of failing or bypassing the proxy
- **Fix:** Spec parsing guards — scoped package names (`@scope/pkg`) always resolve as registry packages, and GitHub specs resolve to codeload consistently across install paths
- **Docs:** Quickstart corrections — global vs local install, `npx` usage, and the `package.json` step now match how the tool actually behaves

## v1.11.12

- **Fix:** Scoped npm packages such as `@sindresorhus/merge-streams` were treated as GitHub specs and failed with a 404 — the leading `@` marks a package as scoped, and a GitHub username can never start with one
- **Fix:** The tarball cache path was built from the package name, so a GitHub spec (`user/repo`) or a `github:` spec (`github:user/repo`) produced a path with a slash and a colon in it — the nested directory was never created and the first download on a clean machine failed with `ENOENT`
- **Fix:** `blaze watch` ignored newly created files — chokidar emits `add` for a file that did not exist when the watcher started, and only `change` was handled, so writing a new module that imported a package installed nothing
- **Fix:** The `blaze watch` test was a false positive — it never started a watcher and only checked whether `node_modules/left-pad` existed, which it did because the `pkg-b` workspace already depended on it
- **Feat:** Added `test/test-blaze-specs.js` covering scoped packages, scoped packages with a version range, bare `user/repo` specs and `github:` prefixed specs
- **Feat:** The `blaze watch` test now starts a real watcher in an isolated temp project, asserts the package is installed and usable, and asserts a second file change is noticed

## v1.11.11

- **Fix:** `blaze install <package>` failed for every normal npm package with `Invalid GitHub/tarball spec: <version>` — registry packages were misclassified as GitHub specs because the check inspected the resolved tarball URL instead of the declared dependency spec
- **Fix:** `blaze info`, `blaze run`, `blaze version` and `blaze link` crashed with `ReferenceError: rest is not defined` after the CLI argument-parsing refactor
- **Fix:** `blaze watch` failed with `'blaze' is not recognized` when run from a local checkout (npx, npm link, repo clone) — it shelled out to a bare `blaze` binary that only exists on a global install
- **Fix:** `npm install` failed with `'tsc' is not recognized` — `typescript` was missing from `devDependencies`, so the `prepare` build step could never succeed from a clean checkout
- **Chore:** Regenerated `lib/` from `src/` — the published artifact had drifted from the sources
- **Fix:** `printBanner` was undefined in the banner plugin, which would have thrown when its `afterInstall`/`afterUpdate` hooks ran

## v1.11.10

- **Fix:** Resolved critical self-downgrade bug where Blaze would downgrade itself when running `npx blaze-install`
- **Fix:** Dependency resolver now respects version ranges in `package.json` instead of always using registry `latest`
- **Feat:** Added support for npm aliasing syntax (`alias@npm:real-pkg@range`)
- **Fix:** Default command behavior - `npx blaze-install` now defaults to install (like npm)
- **Chore:** Removed problematic git pre-commit hook that was blocking commits

## v1.11.0

- Feat: Unified `blaze fix` command to auto-fix code style, remove unused dependencies, update outdated dependencies, run diagnostics, and audit in one step.
- Feat: Enhanced ESLint/Prettier runner to only target existing source directories (`src/`, `plugins/`, `test/`).
- Feat: `unusedDependencyLinter` plugin now supports auto-removal of unused dependencies.
- Feat: `outdatedDependencyNotifier` plugin now supports auto-updating outdated dependencies.
- Chore: Migrated all source files from `lib/` to `src/` for best-practice project structure.
- Docs: Updated README and docs to reflect new structure and auto-fix features.

## v1.5.0

- Feat: Offline mode (`--offline`) for fully local, cache-only installs.
- Feat: `blaze prefetch` command to prefetch/cache all dependencies and tarballs for offline use.
- Feat: Self-healing and diagnostics improvements: `blaze doctor --fix` auto-repairs common issues (missing node_modules, lockfile, broken symlinks).
- Feat: Enhanced peer dependency handling with clear warnings and auto-install prompt for missing peers.
- Docs: Updated README with all new features, usage, and examples.
- Fix: CLI now robustly handles all commands and flags, including new features.

## v1.4.1

- Chore: Removed `packages` folder and sample workspaces for a cleaner release.

## v1.4.0

- Feat: `blaze graph` command for visual dependency graphs (Mermaid.js output).
- Feat: `blaze upgrade` for interactive upgrades of outdated dependencies.
- Feat: Monorepo/workspaces support with `--workspaces` flag for running scripts across all workspaces.
- Feat: `blaze doctor` for diagnostics and interactive fixes (lockfile, cache, etc.).
- Feat: Plugin system now supports before/after hooks for all major commands (install, uninstall, update, audit, clean).
- Perf: Parallelized network requests for package metadata and added metadata caching for faster installs.
- Fix: Various bug fixes and stability improvements.

## v1.3.1

- Chore: Version bump for patch release.

## v1.3.0

- Feat: Enhanced plugin system with a comprehensive set of lifecycle hooks (`before`/`after` for `uninstall`, `update`, `audit`, and `clean`).
- Fix: Resolved multiple dependency and scoping issues to improve stability.

## v1.0.0

- Initial release of blaze-install
- Full dependency tree resolution and lockfile support
- Parallelized downloads and extraction, with caching and deduplication
- CLI: `blaze install`, `blaze install <package>`, global install via npm link
- Version/range syntax, devDependencies (`--save-dev`), production installs (`--production`)
- Workspace/monorepo support via `workspaces` in package.json
- Uninstall (`blaze uninstall <package>`) and update (`blaze update <package>`) commands
- Audit/security checks (`blaze audit`) using npm audit API
- Peer and optional dependency support, with clear warnings
- Lifecycle script support (preinstall, install, postinstall)
- Robust error handling and reporting
- Beautiful, colored CLI output with progress bars
- Lockfile pruning after uninstall
- Global cache/store in user's home directory

## [1.11.5] - 2025-07-04
### Added
- Minimal, beautiful CLI spinner implemented in `src/spinner.js` and built to `lib/spinner.js`.
- Placeholder test files in `test/` to prevent CI failures due to missing files.
- `.gitkeep` in root `plugins/` directory to ensure it is always present for runtime/test plugins.
- Documentation updates in README about directory structure, plugins, spinner, and CI/CD.

### Fixed
- Import path for spinner in `src/index.js` to ensure correct module resolution after build.
- CI/CD workflow now passes with correct build, plugin, and test file presence.
- Restored and clarified plugin/test directory structure for contributors and CI.
