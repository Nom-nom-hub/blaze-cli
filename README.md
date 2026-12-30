<p align="center">
  <img src="https://raw.githubusercontent.com/Nom-nom-hub/blaze-cli/main/blaze-dark.png" alt="blaze-install logo" width="260"/>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/blaze-install"><img src="https://img.shields.io/npm/v/blaze-install.svg?style=flat-square" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/blaze-install"><img src="https://img.shields.io/npm/dw/blaze-install.svg?style=flat-square" alt="npm downloads"></a>
  <a href="https://github.com/Nom-nom-hub/blaze-cli/blob/main/LICENSE"><img src="https://img.shields.io/npm/l/blaze-install?style=flat-square" alt="license"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/node/v/blaze-install?style=flat-square" alt="node version"></a>
  <a href="https://github.com/Nom-nom-hub/blaze-cli/actions/workflows/ci.yml"><img src="https://github.com/Nom-nom-hub/blaze-cli/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://github.com/Nom-nom-hub/blaze-cli/issues"><img src="https://img.shields.io/github/issues/Nom-nom-hub/blaze-cli?style=flat-square" alt="GitHub issues"></a>
  <a href="https://github.com/Nom-nom-hub/blaze-cli/pulls"><img src="https://img.shields.io/github/issues-pr/Nom-nom-hub/blaze-cli?style=flat-square" alt="GitHub pull requests"></a>
  <a href="https://github.com/Nom-nom-hub/blaze-cli/stargazers"><img src="https://img.shields.io/github/stars/Nom-nom-hub/blaze-cli?style=flat-square" alt="GitHub stars"></a>
  <a href="https://github.com/Nom-nom-hub/blaze-cli/commits/main"><img src="https://img.shields.io/github/last-commit/Nom-nom-hub/blaze-cli?style=flat-square" alt="GitHub last commit"></a>
  <img src="https://img.shields.io/badge/Open%20Source-MIT-brightgreen?style=flat-square" alt="Open Source"/>
</p>

# blaze-install

A fast npm alternative for Node.js. Blaze installs the same `node_modules`
tree npm does — hoisted where it can, nested where versions conflict — from
a hardlinked global store, with a real lockfile, `.npmrc` private-registry
support, and one feature npm doesn't have: **`blaze watch` installs missing
imports as you write them.**

Requires Node.js >= 18.

<p align="center">
  <a href="https://nom-nom-hub.github.io/blaze-cli/"><img src="https://raw.githubusercontent.com/Nom-nom-hub/blaze-cli/main/docs/blaze-demo.gif" alt="blaze demo: blaze watch installs missing imports as you write them, multi-package install, run and exec" width="960"/></a>
</p>

## Install

```sh
npm install -g blaze-install   # provides the `blaze` command
# or, without installing:
npx blaze-install install
```

## Quick start

```sh
blaze install                  # install from package.json (+ blaze-lock.json)
blaze install react react-dom  # add packages (every argument is installed)
blaze install -D typescript    # add as devDependencies
blaze lodash                   # shorthand for: blaze install lodash
blaze watch                    # auto-install missing imports while you code
blaze install --ci             # frozen lockfile install for CI
```

## Why blaze

- **Correct tree.** The resolver hoists like npm and nests conflicting
  versions under the dependent that needs them. A version conflict is never
  silently substituted with whichever copy resolved first.
- **Hardlinked store.** Packages are extracted once into `~/.blaze_store`
  and hardlinked into `node_modules` (copy fallback across devices,
  symlink opt-in via `--link-strategy`). Repeat installs don't re-download
  or re-extract. Tarballs are integrity-checked (SHA-512/SHA-1) before use.
- **A lockfile you can trust.** `blaze-lock.json` (v2) records resolved
  URLs and integrity hashes for every package, nested ones included.
  `--frozen-lockfile` / `--ci` fail if the lockfile is missing or out of
  sync with `package.json`. An existing `package-lock.json` is imported on
  first run, so adopting blaze doesn't mean re-resolving the world.
- **`.npmrc` that works.** Default and per-scope registries, `_authToken`
  (including `${ENV_VAR}` interpolation), `_auth`, and
  username/`_password` — honoured by resolution, tarball download, audit,
  info, outdated, and prefetch. Private registries just work.
- **Watch mode.** `blaze watch` scans your source and installs packages as
  imports appear — scoped packages, subpath imports (`lodash/fp`),
  side-effect imports, dynamic `import()`, and `export ... from` included.
  `--dry-run` reports without installing.
- **Fresh metadata.** Registry metadata is cached with a TTL (1h default,
  `BLAZE_METADATA_TTL_MS`) and ETag revalidation, so new releases show up
  without manually clearing a cache.
- **Everyday verbs.** Multi-package install/uninstall/update, `exec`/`dlx`,
  global installs (`-g`), `--omit=dev`, `-S`/`-D`/`-E`, script argument
  forwarding with pre/post hooks, workspaces, offline installs from cache.
- **`overrides` that stick.** npm-compatible `overrides` in package.json —
  plain pins, scoped names, `parent>child`, nested objects, `"$dep"`
  references — honoured by the resolver and recorded in the lockfile, so
  frozen installs verify them too.
- **Workspace filter + recursive run.** `blaze --filter pkg-a run build`,
  `blaze -r run test`, name/path globs (`@scope/*`, `packages/*`),
  `--if-present` to skip packages without the script.

## Commands

```text
blaze <command> [options]
blaze <package>[@range]        Shorthand for: blaze install <package>

init                           Create a new package.json
install [pkg...]               Install dependencies, or add packages
                               (aliases: i, add; no command = install)
uninstall <pkg...>             Remove packages (aliases: rm, remove)
update [pkg...]                Update within ranges, or named packages
                               to ^latest (alias: upgrade, up)
exec [-p pkg] <cmd> [args]     Run a package bin without installing it
                               into the project (alias: dlx)
run <script> [-- args]         Run a package.json script (pre/post hooks)
--filter <pat> run <script>    Run in matching workspace package(s)
-r, --recursive run <script>   Run in every workspace package
outdated [--json]              Show current / wanted / latest versions
audit [fix] [--json]           Security audit; fix bumps direct deps
list [--json] [-g]             List dependencies (alias: ls)
info <pkg>[@version] [--json]  Show registry info for a package
graph                          Print a Mermaid dependency graph
link [pkg] / unlink [pkg]      Link this package globally, or link a
                               globally linked package into node_modules
watch [--dry-run]              Watch source files and install missing
                               imports as they appear
prefetch                       Cache dependencies/tarballs for --offline
doctor [--fix] [--json]        Check project health
fix [--apply]                  Report unused deps / issues; --apply fixes
clean [--cache] [--store]      Remove node_modules (+ local cache);
                               --cache also clears ~/.blaze_cache,
                               --store also clears ~/.blaze_store
status [--json]                Cache/store locations, sizes and counts
version [x.y.z|patch|minor|major] [--git]
                               Print blaze version, or bump package.json
                               (git commit/tag only with --git)
pack [dir] [--dry-run] [--json] [--pack-destination <dir>]
                               Create the publish tarball (npm file rules)
publish [dir] [--tag <tag>] [--access public|restricted]
        [--registry <url>] [--otp <code>] [--dry-run] [--strict]
                               Publish to the registry (.npmrc auth)
help, --help                   Show this help
--version, -v                  Print blaze version
--interactive                  Interactive menu (TTY only)
```

Install options: `-S/--save`, `-D/--save-dev`, `-E/--save-exact`,
`-g/--global`, `--omit=dev`/`--production`, `--frozen-lockfile`, `--ci`,
`--ignore-scripts`, `--offline`, `--auto-install-peers`,
`--link-strategy <hardlink|copy|symlink>`, `--concurrency <n>`,
`--timeout <ms>`, `--workspace <name>`, `--no-lockfile`, `--audit-fix`,
`--json`, `--quiet`/`-q`. Run `blaze help` for the full list.

Package specs work the way npm users expect: registry ranges and dist-tags,
scoped packages, `npm:` aliases, `file:`/`link:`/`workspace:` specs, tarball
URLs, and GitHub specs (`user/repo`, `github:user/repo#ref` — installed
under the package's own name, HTTPS codeload first with SSH fallback for
private repos).

## `blaze watch` — imports install themselves

```sh
blaze watch            # install missing imports as they appear
blaze watch --dry-run  # report what would be installed, install nothing
blaze watch -D         # save auto-installed packages as devDependencies
```

The watcher scans your source on startup and on every change, extracts
every import form (`require`, static/side-effect/dynamic `import`,
`export ... from`, scoped and subpath specifiers), ignores Node core
modules, relative paths, and commented-out imports, and batch-installs
whatever is missing.

## Lockfile

`blaze-lock.json` v2 is modelled on `package-lock.json` v3: a `packages`
map keyed by install path (`""` is the root, `node_modules/foo`,
`node_modules/foo/node_modules/bar` for nested conflicts), each entry with
`version`, `resolved`, `integrity`, `dev`/`optional` flags, and dependency
ranges.

- Plain `blaze install` verifies the lockfile against `package.json` and
  re-resolves when they drift — editing `package.json` by hand is safe.
- `blaze install --frozen-lockfile` installs exactly what's locked and
  fails on drift. `--ci` is frozen + a clean `node_modules` first.
- No `blaze-lock.json` yet but a `package-lock.json` exists? Blaze imports
  it (v1/v2/v3 shapes) instead of re-resolving.
- A v1 (pre-2.0) `blaze-lock.json` is detected and upgraded by
  re-resolving; it is never installed from blindly.

## `.npmrc` / private registries

Blaze reads `~/.npmrc` and project `.npmrc` files (nearer files win), the
npm-compatible subset:

```ini
registry=https://registry.example.com/
@myco:registry=https://npm.myco.example.com/
//npm.myco.example.com/:_authToken=${NPM_TOKEN}
```

`${ENV_VAR}` interpolation is supported in values. Tokens are never logged.

Blaze's own config (concurrency, timeout, registry, linkStrategy) can live
in `~/.blaze/config.json` with per-project overrides in `.blazerc` (JSON);
CLI flags override both.

## Benchmarks

The benchmark script lives in [`benchmarks/`](https://github.com/Nom-nom-hub/blaze-cli/blob/main/benchmarks/benchmark.js):
cold (empty cache/store) vs warm (cache reused) installs of a fixed small
dependency set into temp projects, blaze vs npm, median of N runs, table +
JSON output.

```sh
node benchmarks/benchmark.js          # median of 3 per cell
node benchmarks/benchmark.js --runs 5 --json
```

Measured 2026-12-29, Node v24.22.1, Linux x64, median of 3 runs per cell,
fixed set (chalk, debug, is-odd, lodash, ms, semver), `--ignore-scripts`
both sides. Network conditions move cold numbers; warm is where the
hardlinked store shows.

| Install | blaze | npm |
| --- | --- | --- |
| Cold (empty cache) | 3.25s | 4.28s |
| Warm (cache reused) | 0.36s | 0.78s |

## Migrating from blaze 1.x

2.0 is a breaking release for lockfiles and install semantics:

- `blaze-lock.json` has a new v2 format. Old lockfiles are detected and
  upgraded automatically by re-resolving on the next install.
- Version conflicts now nest instead of silently reusing the first-resolved
  version, so some trees will gain nested copies (that's the correct tree).
- Packages are hardlinked from the store by default instead of copied.
  Hardlinked files share inodes with the store — if a lifecycle script
  rewrites files inside its own package, use `--link-strategy copy`.
- `blaze upgrade` is now an alias of `update`, and
  `blaze audit fix` is a real subcommand.
- Multi-package arguments work everywhere (`install a b c`), watch sees
  scoped/subpath/side-effect/dynamic imports, and `.npmrc` registries/auth
  are honoured in every fetch path.

## Overrides

npm-compatible `overrides` pin transitive dependencies:

```json
{
  "overrides": {
    "shared": "1.5.0",
    "@scope/lib": "^2.0.0",
    "parent>child": "1.0.0",
    "parent": { ".": "1.0.0", "child": "2.0.0" },
    "other": "$shared"
  }
}
```

Longest matching parent path wins. Like npm, an override cannot
contradict a direct dependency — change the dependency itself, or use
`"$name"` to reuse its spec for transitive copies. Overrides are
recorded in `blaze-lock.json`; `--frozen-lockfile` fails if they drift.

## Workspaces

```sh
blaze --filter pkg-a run build     # one package, by name
blaze run --filter "@scope/*" test # glob, after the command works too
blaze -r run build                 # every workspace package
blaze -r run --if-present test     # skip packages without the script
blaze --filter packages/pkg-a install lodash
blaze -r install                   # root + all workspaces
```

Filters match exact names, name globs, root-relative paths, and path
globs. An unknown filter is an error, never a silent no-op. Recursive
run executes every selected package and exits with the first failure.

## Pack & publish

```sh
blaze pack --dry-run            # show exactly what would ship
blaze pack                      # write name-version.tgz
blaze publish --dry-run         # pack + summary, no network
blaze publish                   # publish to the .npmrc registry
blaze publish --access public   # scoped packages default to restricted
blaze publish --tag next --otp 123456
```

File selection follows npm's rules exactly — `files` whitelist,
`.npmignore`, `.gitignore` fallback, always-included
package.json/README/LICENSE/main/bin, bundled dependencies — using
the same `npm-packlist` library npm uses, verified file-for-file
against `npm pack` in the test suite. One deliberate hardening on
top: secret-looking files (`.env*` except `.env.example`, private
keys, credential files, `.npmrc`) are always excluded and reported,
even if `files` would include them.

Publishing refuses `private: true` packages and already-published
versions (checked before upload), warns on a dirty git tree
(`--strict` blocks), prints a summary before uploading, and runs
lifecycle scripts in npm order (`prepublishOnly`, `prepack`,
`prepare`, `postpack`, `publish`, `postpublish`). Registry and auth
come from `.npmrc` including per-scope registries and `${ENV_VAR}`
tokens; `publishConfig` registry/tag/access are honoured. If the
registry challenges for a one-time password, blaze prompts on a TTY
or takes `--otp <code>`.

## Known limits

Honest list, so you can decide with eyes open:

- Peer dependencies warn visibly; auto-install is opt-in
  (`--auto-install-peers`). That one is by design: silently
  auto-installing peers is how trees get weird.

## Development

```sh
npm ci
npm run build   # tsc: src/ -> lib/
npm test
npm run benchmark
```

## License

MIT — see [LICENSE](https://github.com/Nom-nom-hub/blaze-cli/blob/main/LICENSE).
