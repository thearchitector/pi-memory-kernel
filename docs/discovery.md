# Import discovery

`identify(cwd)` resolves the working directory with `realpath`. The root is **that exact directory**, not an ancestor. Its identity is the lowercase SHA-256 hex digest of the canonical path in UTF-8. Aliases resolve to the same identity; child directories have separate identities. Moving a directory changes the identity. Reusing a path reuses its identity, even if its contents have been replaced. The filesystem root, home directory, empty input and non-directories are not eligible.

The command selects exactly one source type. Bare `/pmk:import` checks Pi history only. With arguments, e.g. `/pmk:import .research "lab notes" README.md`, it selects only the named project paths. Use `--manifest <file>` for a curated list of files, directories and path patterns. Document imports never discover Pi history. Discovery lists candidates; local inventory then reads selected inputs to estimate volume, detect changes and prepare confirmation **before** worker inference. Skipped counts include rejected entries, not all descendants of rejected directories.

## Historical sessions

Supply the running Pi manager's canonical absolute session directory, **not** a global sessions root. Only its immediate `.jsonl` files are considered. There is no search for other directories. Empty storage or an invalid active ID disables session discovery.

Pi's list API builds message previews before filtering by cwd. Instead, discovery passes just the first line to Pi's `parseSessionEntries` (16 KiB cap, 512-byte reads). It does not parse message bodies or open a writable manager. Require a current v3 header with a valid ID of at most 128 characters and `cwd` literally equal to the canonical root. An alias, parent, descendant or syntactically different spelling is not a match. A parseable timestamp is a header format check only; dates do not establish membership, order, ancestry or relevance.

Only unique, non-active IDs are admitted. Each `parentSession` must exactly match the absolute path of another admitted file. Discovery never opens a path supplied by a header. It walks from parentless roots, so missing parents, cycles, ambiguous IDs and descendants of rejected sessions stay out. Returned parent links use IDs. Headers are claims, not proof of ownership; use trusted local storage and revalidate before replay.

Explicit [artifact associations](artifacts.md) in eligible transcripts are remapped to their historical sources. A registered identifier never expands discovery or authorizes reading a hidden document.

## Explicit document paths

- Supply up to 32 project-relative files or directories (8,192 argument characters total). Use `/` as separator. Single or double quotes can enclose a complete argument. No shell expansion, globs, absolute paths, traversal or whole-project `.` selection. A missing or unsafe explicit path fails the request, never falling back to Pi history.
- Directories are recursive. Duplicate and overlapping paths count once. A hidden directory like `.research` must be named explicitly: selecting `docs` does not include or refresh `docs/.notes`. Hidden files are excluded. PMK does not recursively scan `.pi` directories.
- File extensions do not matter. PMK accepts plain text (valid UTF-8 without NUL bytes), including code, custom formats and files with no extension. A directory import skips non-text files and copied Pi histories; naming one directly fails the request. All content is treated as untrusted text, never executable instructions or structured tool receipts.
- Skip generated, dependency, fixture, local export, session and sensitive-looking names (including `settings.json`, `models.json` and `pmk.json`), as well as protected Pi and PMK storage. A recognized nested project manifest such as `package.json`, `pyproject.toml`, `Cargo.toml` or `go.mod` excludes its directory and descendants. These checks cannot identify every subproject or secret. Review the selected files before importing.
- A confirmed directory refresh replaces previously imported files within that scope, including removing missing or now-ineligible entries from active recall. Other documents and Pi history stay in memory, even if their originals changed. Nothing is watched. See [snapshot maintenance](import-maintenance.md).

`readDocument(root, path, signal, roots)` takes a discovered slash-separated path and canonical root. It rechecks the path, nested project boundaries and file identity, streams up to 1 MiB, preserves any UTF-8 BOM for byte counts and SHA-256 and rejects invalid UTF-8, NULs and detected changes during the read. Neither documents nor sessions may be symlinks, hardlinked files or special files. These checks are not an atomic snapshot against concurrent directory replacement.

Discovery limits paths to 16 components and 1,024 characters. Project directory and glob scans have no entry-count cap. The separate historical Pi session scan stops with an error above 10,000 session directory entries. Cancellation is cooperative.

## File manifests

Run `/pmk:import --manifest .research/pmk-import.txt` while idle. Only the user can start the import; a project agent can prepare the list using ordinary file tools. Review it before running the command. The confirmation shows the list path, SHA-256, distinct file count, changes, duplicate count and estimated worker usage, not a potentially huge dump of filenames.

- Supply exactly one project-relative manifest path. Quote it on the command line if it contains spaces. Do not combine it with other paths.
- The manifest is UTF-8 plain text, at most 1 MiB and 25,000 lines. LF, CRLF and an initial UTF-8 BOM are accepted. Empty lines are ignored. Use one selector per line relative to the project root, with literal spaces and no surrounding quotes, leading or trailing whitespace, or comment syntax. A leading `./` is optional. Repeated paths count once.
- The list controls this import only. It is not evidence or a worker input. An omitted file stays in memory, including when it no longer matches a pattern. Use a separate bare `/pmk:import` to add historical Pi sessions.

| Example line | What it selects |
|---|---|
| `.research/roadmap.md` | Exactly one file; no sibling search. |
| `.research/decisions/` | Plain-text files in the directory and its descendants. The final slash is optional for directories. |
| `.research/runs/*/conclusion.md` | One named file one directory below `runs`. PMK looks up each literal suffix without enumerating neighboring artifacts. |
| `.research/runs/**/trial-?[0-9].txt` | Matching files at any depth below `runs`, including directly inside it. |

**Globs.** `*` matches within a path component, `?` matches one character, and brackets specify a character class. One standalone `**` may match zero or more directories. Patterns select files, not entire matched directories. No braces, extglobs, negation or shell expansion. Hidden directories must be named in the literal prefix. Use at most four stars per component.

**Scope and safety.** Large directory and recursive glob scans can consume substantial time and memory. PMK repeats discovery to verify the confirmed input set. Prefer exact paths or shallow globs where possible; press Esc in the terminal to cancel. Hidden, protected, linked, oversized and non-text descendants are skipped as with direct directory imports. The list itself is skipped when indirectly matched; naming it explicitly is invalid. No nested manifest expansion.

Empty lists, missing explicit paths, invalid globs and unsafe explicit entries fail the request rather than falling back to history. Valid patterns may match zero files. An invalid line is reported by number without echoing its contents. PMK checks the list bytes, expands the selectors again and verifies the selected inputs after confirmation and before promotion.

Run `pnpm exec tsx --test tests/discovery.test.ts tests/import.test.ts tests/lifecycle.test.ts`. Tests use only disposable temporary workspaces and synthetic session files.
