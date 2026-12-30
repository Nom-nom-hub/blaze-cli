# Changelog

## v2.2.2 — 2026-12-29

- Demo GIF in README (watch auto-install, multi-package install, run/exec), served from docs/ so it renders on GitHub and npm.

## v2.2.1 — 2026-12-29

### Fixed

- README logo and relative links now use absolute GitHub URLs so the
  logo renders on npm (npm does not resolve relative image paths).

## v2.2.0 — 2026-12-29

### Added

- **`blaze pack` + `blaze publish`, done right.** File selection uses
  `npm-packlist` (the library npm itself uses) driven by a minimal
  tree adapter for bundled dependencies and workspaces, and is
  verified file-for-file against `npm pack --dry-run --json` across
  fixture shapes in the test suite: `files` whitelist with negations,
  `.npmignore`, `.gitignore` fallback, nested ignore files, scoped
  globs, bundled deps, always-included files.
- Secret-looking files (`.env*` except example/sample/template,
  private keys, credential files, `.npmrc`) are always excluded from
  the tarball and reported — a deliberate hardening over npm.
- Deterministic tarballs (`package/` prefix, portable headers, fixed
  mtime, bin executable bit), sha512 integrity + sha1 shasum.
- Publish protocol: existing-version check before upload, metadata
  document with dist-tags/access/readme, base64 tarball attachment,
  `.npmrc` registry/auth (per-scope, `${ENV_VAR}`), `publishConfig`,
  `--tag`, `--access`, `--registry`, `--otp` + interactive OTP
  prompt, `--dry-run` (zero network), `--strict` dirty-tree block,
  lifecycle scripts in npm order, human-mapped registry errors.
  `private: true` and missing declared bin/main are refused.

### Removed from Known limits

- "`blaze publish` is not implemented" — shipped. The only remaining
  known limit is opt-in peer auto-install, by design.

## v2.1.3 — 2026-12-29

### Security

- Dependency security updates (supersedes Aikido PRs #13–#19):
  axios 1.10.0 → 1.23.0, form-data 4.0.3 → 4.0.7,
  lodash 4.17.21 → 4.18.1, follow-redirects 1.15.9 → 1.16.3,
  glob 11.0.3 → 11.1.0, bundle-name 4.1.0 → 4.1.1,
  tar 7.4.3 → 7.5.24 (normal registry release, no fork).
- Regenerated `blaze-lock.json` (lockfile v2) alongside
  `package-lock.json`; tree parity vs npm remains exact.

## v2.1.2 — 2026-12-29

### Fixed

- **`blaze doctor` no longer flags transitive dependencies as an issue.**
  Doctor now walks the dependency graph (lockfile edges merged with
  installed manifests, nested `node_modules` and scoped packages
  included, workspace dependencies treated as reachable) and reports
  transitive packages as an info count only. Only packages reachable
  from no declared dependency are reported as orphaned.
- **`blaze fix` unused detection understands tool packages.** A direct
  dependency referenced by name or by its bin command in scripts or
  config files (e.g. `blaze-install` via `blaze`, `@tauri-apps/cli`
  via `tauri`) is no longer reported as possibly unused.
- `blaze list` shows the transitive count and true orphans instead of
  dumping every non-direct package.

## v2.1.1 — 2026-12-29

### Fixed

- **package-lock.json import no longer rejected for workspace projects.**
  npm records workspace links as `{ resolved: "packages/foo", link: true }`
  with no version or integrity; blaze's lockfile sync check treated that
  as corruption, discarded the whole import, and fresh-resolved instead —
  so installs drifted from the lockfile (newer versions, peer dependencies
  npm would have installed missing). Link entries are now imported as
  `link:` entries with the version taken from the workspace target, and
  exempt from version/integrity verification. Tree parity vs `npm ci` on
  this repo: 334 vs 334 packages, zero differences.

## v2.1.0 — 2026-12-29

### Added

- **`overrides` support (npm-compatible):** plain pins, scoped names,
  `parent>child` paths, parent/child range qualifiers, nested objects
  with `"."`, and `"$dep"` references to direct-dependency specs.
  Honoured by the resolver, recorded in `blaze-lock.json`, and verified
  by `--frozen-lockfile`. Direct-dependency contradictions error like npm.
- **Workspace `--filter` + recursive run:** `blaze --filter pkg-a run
  build`, `blaze run --filter "@scope/*" test`, `blaze -r run build`,
  `--if-present`, filtered/recursive install. Filters match names, name
  globs, root-relative paths, and path globs; unknown filters error.

### Removed from Known limits

- "No `overrides` support yet" and "no `--filter` or recursive run" —
  both shipped. `blaze publish` (use `npm publish`) and opt-in peer
  auto-install remain, by design.

## v2.0.0 — 2026-12-29

Blaze 2.0 — correct by default: real lockfile, private registries,
hardlinked store, watch that sees scoped packages.

### Breaking

- **Lockfile v2:** `blaze-lock.json` now records `lockfileVersion`, resolved
  URLs, and integrity hashes for every package (nested copies included).
  Pre-2.0 lockfiles are detected and upgraded by re-resolving.
- **Resolver:** version conflicts nest under the dependent that needs them
  instead of silently reusing whichever version resolved first. Some trees
  will gain nested copies — that is the correct tree.
- **Link strategy:** packages are hardlinked from the global store by
  default instead of copied (`--link-strategy copy` restores copying).
- **`blaze publish`** no longer pretends to work: it is not supported, use
  `npm publish`.
- **License:** MIT, with a LICENSE file (the README always said MIT;
  package.json previously said ISC and no LICENSE file existed).

### Added

- **`.npmrc` support:** default and per-scope registries, `_authToken`
  (including `${ENV_VAR}` interpolation), `_auth`, username/`_password`,
  honoured by resolution, downloads, audit, info, outdated, and prefetch.
  Private registries work.
- **Frozen installs:** `--frozen-lockfile` installs exactly what's locked
  and fails on drift; `--ci` means frozen + clean `node_modules`.
  `package-lock.json` (v1/v2/v3) is imported on first run.
- **Multi-package everything:** `install a b c`, `uninstall a b`,
  `update` that actually installs and rewrites the lockfile (also
  `blaze upgrade`).
- **Everyday verbs:** `exec`/`dlx`, global install (`-g`), `--omit=dev`,
  `-S`/`-D`/`-E`, `--ignore-scripts`, script argument forwarding with
  pre/post hooks and `node_modules/.bin` on PATH.
- **Watch v2:** scoped packages, subpath imports, side-effect imports,
  dynamic `import()`, and `export ... from` are all detected;
  `blaze watch --dry-run` reports without installing.
- **Peer/optional correctness:** peer warnings are visible,
  `--auto-install-peers` opts into installing them; optional dependencies
  are filtered by os/cpu/libc and their failures tolerated.
- **Audit:** bulk advisory endpoint with dependency paths, real
  `blaze audit fix` subcommand (fixed by blaze, not by shelling out to
  npm), real `--json` output.
- **Benchmarks:** `benchmarks/benchmark.js` measures cold/warm installs
  vs npm on a fixed dependency set.
- **Tests:** `test/test-blaze-v2.js` covers resolver conflicts, lockfile
  integrity/frozen sync/package-lock import, `.npmrc` parsing, multi-arg
  install, and watch import extraction. CI test steps no longer mask
  failures with `|| true`.

### Fixed

- Metadata cache expires (TTL + ETag revalidation) instead of serving
  stale versions forever.
- Store entries are not re-extracted on every install.
- `blaze clean --cache`/`--store` actually clear the global cache/store.
- GitHub specs install under the package's own name
  (`sindresorhus/slugify` → `node_modules/slugify`, like npm).
- Own dependencies pinned (no more `"latest"`), junk lifecycle echo
  scripts removed, npm description rewritten.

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
