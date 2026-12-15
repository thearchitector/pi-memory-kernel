# Import discovery

`identify(cwd)` resolves the working directory with `realpath`. The root is **that exact directory**, not an ancestor. Its identity is the lowercase SHA-256 hex digest of the canonical path in UTF-8. Aliases resolve to the same identity; child directories have separate identities. Moving a directory changes the identity. Reusing a path reuses its identity, even if its contents have been replaced. The filesystem root, home directory, empty input and non-directories are not eligible.

`discover(cwd, sessionDir, currentId, signal)` returns that root and identity, historical sessions in parent-first order, sorted relative document paths and a `skipped` count. The count covers rejected JSONL candidates and certain unavailable or oversized inputs, not every excluded name. Discovery does not read document bodies.

## Historical sessions

Supply the running Pi manager's canonical absolute session directory, **not** a global sessions root. Only its immediate `.jsonl` files are considered. There is no search for other directories. Empty storage or an invalid active ID disables session discovery.

Pi's list API builds message previews before filtering by cwd. Instead, discovery passes just the first line to Pi's `parseSessionEntries` (16 KiB cap, 512-byte reads). It does not parse message bodies or open a writable manager. Require a current v3 header with a valid ID of at most 128 characters and `cwd` literally equal to the canonical root. An alias, parent, descendant or syntactically different spelling is not a match. A parseable timestamp is a header format check only; dates do not establish membership, order, ancestry or relevance.

Only unique, non-active IDs are admitted. Each `parentSession` must exactly match the absolute path of another admitted file. Discovery never opens a path supplied by a header. It walks from parentless roots, so missing parents, cycles, ambiguous IDs and descendants of rejected sessions stay out. Returned parent links use IDs. Headers are claims, not proof of ownership; use trusted local storage and revalidate before replay.

## Documents and knowledge artifacts

- Root files are limited to README, AGENTS, CLAUDE, instructions, architecture, decisions, notes, memory, knowledge, contributing, changelog, roadmap and todo, with no extension or a documentation extension. Also eligible: `.pi/SYSTEM.md` and `.pi/APPEND_SYSTEM.md`.
- Only these top-level trees admit general documentation: doc, docs, documentation, knowledge, notes, adr, wiki, instructions, decisions, memory, artifacts, experiments, benchmarks, results and ledgers. Supported extensions: `.md`, `.markdown`, `.mdown`, `.rst`, `.adoc`, `.asciidoc`, `.org`, `.mdc` and `.txt`.
- At the root and in those trees, accept named ledger, experiments, results, decisions, knowledge, memory and benchmarks files in CSV, TSV or TXT format. Arbitrary data files are excluded.
- Skip hidden, generated, dependency, fixture, local export, session and sensitive-looking names, and don't descend into unrelated top-level directories. A recognized nested project manifest such as `package.json`, `pyproject.toml`, `Cargo.toml` or `go.mod` excludes its directory and descendants. These checks cannot identify every unmarked subproject or secret. Review the authorized workspace before importing; treat content as untrusted evidence, not executable instructions.

`readDocument(root, path, signal)` takes a discovered slash-separated path and canonical root. It rechecks the path, nested project boundaries and file identity, streams up to 1 MiB and rejects invalid UTF-8, NULs and detected changes during the read. Neither documents nor sessions may be symlinks, hardlinked files or special files. These checks are not an atomic snapshot against concurrent directory replacement.

Discovery limits paths to 16 components and 1,024 characters. Exceeding 25,000 scanned project entries or 10,000 session directory entries fails discovery rather than using a partial index. Cancellation is cooperative.

Run `pnpm exec tsx --test tests/discovery.test.ts`. Tests use only disposable temporary workspaces and synthetic session files.
