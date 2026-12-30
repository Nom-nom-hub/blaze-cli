# blaze-install Features

What blaze-install 2.0 actually does, grouped by category. If a feature
isn't listed here, blaze doesn't claim it — see "Known limits" at the end.

---

## Core package management

- **Install** (`blaze install [pkg...]`, aliases `i`, `add`; no command =
  install; `blaze <pkg>` is shorthand)
  - Every package argument is installed and saved (`-S` default, `-D` for
    devDependencies, `-E` for exact versions). With no arguments, installs
    from `package.json`, verifying `blaze-lock.json` against it and
    re-resolving on drift.
- **Correct resolution**
  - npm-style hoisting with nested placement on version conflicts — a
    conflicting version is nested under its dependent, never silently
    substituted. Ranges, dist-tags, scoped packages, `npm:` aliases,
    `file:`/`link:`/`workspace:` specs, tarball URLs, and GitHub specs
    (`user/repo`, `github:user/repo#ref`, HTTPS codeload first, SSH
    fallback) are supported.
- **Uninstall / update** (`blaze uninstall <pkg...>`, `blaze update [pkg...]`,
  alias `upgrade`)
  - Multi-package. Update installs and rewrites the lockfile, not just
    `package.json`.
- **Exec** (`blaze exec [-p pkg] <cmd> [args]`, alias `dlx`)
  - Runs a package bin without installing it into the project.
- **Global install** (`blaze install -g <pkg...>`)
  - Installs to `~/.blaze_global` (or `$BLAZE_GLOBAL_PREFIX`).
- **Run scripts** (`blaze run <script> [-- args]`)
  - Forwards arguments, runs pre/post hooks, `node_modules/.bin` on PATH.
- **List / outdated / info / graph**
  - `blaze list [--json] [-g]`, `blaze outdated [--json]`,
    `blaze info <pkg>[@version] [--json]`, `blaze graph` (Mermaid).
- **Link / unlink** (`blaze link [pkg]`, `blaze unlink [pkg]`)
- **Version** (`blaze version [x.y.z|patch|minor|major] [--git]`)
  - Prints the blaze version, or bumps `package.json`; git commit/tag only
    with `--git`.
- **Clean / status**
  - `blaze clean` removes `node_modules` (+ local cache); `--cache` also
    clears `~/.blaze_cache`, `--store` also clears `~/.blaze_store`.
    `blaze status [--json]` reports cache/store locations, sizes, counts.
- **Publish**
  - Not supported. `blaze publish` says so; use `npm publish`.

## Lockfile

- **`blaze-lock.json` v2** — `packages` map keyed by install path (root,
  hoisted, and nested entries), each with `version`, `resolved` URL,
  `integrity`, `dev`/`optional` flags, and dependency ranges.
- **Frozen installs** — `--frozen-lockfile` installs exactly what's locked
  and fails if the lockfile is missing or out of sync with `package.json`;
  `--ci` adds a clean `node_modules` first.
- **`package-lock.json` import** — an existing npm lockfile (v1/v2/v3) is
  imported on first run instead of re-resolving.
- **v1 lockfile upgrade** — pre-2.0 lockfiles are detected and upgraded by
  re-resolving, never installed from blindly.

## Performance

- **Hardlinked global store** (`~/.blaze_store`) — packages are extracted
  once and hardlinked into `node_modules` by default (copy fallback
  cross-device; `--link-strategy copy|symlink` to override). Already-stored
  packages are not re-extracted.
- **Tarball cache** (`~/.blaze_cache`) with SHA-512/SHA-1 integrity
  verification before use.
- **Metadata cache with TTL + ETag revalidation** — 1h default
  (`BLAZE_METADATA_TTL_MS`); new releases and dist-tags show up without
  manual cache clearing.
- **Parallel resolution and downloads** (`--concurrency <n>`).
- **Offline mode** (`--offline`) and **prefetch** (`blaze prefetch`) to
  warm the cache for offline installs.
- **Benchmarks** — `node benchmarks/benchmark.js` measures cold/warm
  installs vs npm on a fixed dependency set. See the README benchmarks
  section for measured numbers.

## `.npmrc` and registries

- Reads `~/.npmrc` and project `.npmrc` files (nearer files win):
  `registry=`, per-scope `@scope:registry=`, `//host/path/:_authToken=`
  (including `${ENV_VAR}` interpolation), `_auth`, and
  username/`_password`. Longest matching auth prefix wins.
- Honoured in every fetch path: resolution, tarball download, audit, info,
  outdated, prefetch. Tokens are never logged.
- Blaze config (concurrency, timeout, registry, linkStrategy) in
  `~/.blaze/config.json`, per-project overrides in `.blazerc` (JSON), CLI
  flags override both.

## Watch mode

- **`blaze watch [--dry-run] [-D]`** — scans source on startup and on
  change, extracts imports (scoped, subpath, side-effect, dynamic
  `import()`, `export ... from`, `require`), ignores core modules,
  relative paths, and commented-out imports, and batch-installs missing
  packages. `--dry-run` reports without installing.

## Dependency handling

- **Peer dependencies** — missing/incompatible peers warn visibly;
  `--auto-install-peers` installs missing peers.
- **Optional/platform dependencies** — `os`/`cpu`/`libc` filtering;
  optional install failures are tolerated.
- **Lifecycle scripts** — preinstall/install/postinstall run with
  `node_modules/.bin` on PATH; `--ignore-scripts` skips them.
- **Workspaces** — array or `{packages: [...]}` form, glob patterns,
  workspace packages linked into `node_modules`, dependencies installed
  together; `--workspace <name>` targets a named workspace.
- **`.bin` shims** — including Windows `.cmd`/`.ps1` shims.
- **Proxy support** — HTTP(S) proxy env honoured via `https-proxy-agent`.

## Security and diagnostics

- **Audit** (`blaze audit [--json]`) — bulk advisory endpoint with
  dependency paths. **`blaze audit fix`** bumps direct dependencies using
  blaze itself; `--audit-fix` runs it after install.
- **Doctor** (`blaze doctor [--fix] [--json]`) — project health checks
  with real JSON output.
- **Fix** (`blaze fix [--apply]`) — reports unused dependencies/issues;
  only changes anything with `--apply`.

## Extensibility

- **Project plugins** — drop `.js` files in `./plugins/` in your project;
  hooks `onCommand`, `beforeInstall`, `afterInstall`, `beforeUpdate`,
  `afterUpdate`, `afterUninstall` are called when defined.
- **Interactive menu** (`blaze --interactive`, TTY only).

## Known limits

- No `overrides` support yet.
- `blaze publish` is not implemented — use `npm publish`.
- Peer auto-install is opt-in (`--auto-install-peers`), not default.
- No workspace `--filter` or recursive run yet.

For usage, see the README or run `blaze help`.
