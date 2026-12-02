# Clone Recipe

Commands for `04-git-snapshot`. Placeholders: `<url>` is the repository URL, `<dest>` is the new empty destination directory, `<ref>` is a branch or tag, `<sha>` is a commit.

## Preconditions

- `<url>` is `https://`, public, with no embedded credentials.
- `<dest>` does not exist, and its parent is the host's session scratch area.
- No credentials are used at any step. If the host asks for authentication, the repository is not public for this purpose: stop with `BLOCKED`.

## Default: latest commit of the default branch

```bash
GIT_TERMINAL_PROMPT=0 GIT_LFS_SKIP_SMUDGE=1 \
  timeout 300 git -c core.hooksPath=/dev/null \
  clone --depth 1 --single-branch --no-tags <url> <dest>
```

Notes:

- No `--recurse-submodules`. Submodule content is not fetched; report a `.gitmodules` file if present.
- No `--filter`. Exact search needs the file contents present.
- Run the command from a neutral working directory, not from inside another repository.

## A specific branch or tag

Add `--branch <ref>` to the default command. It accepts a branch or a tag name.

## A specific commit

```bash
mkdir <dest>
git -C <dest> init
git -C <dest> remote add origin <url>
GIT_TERMINAL_PROMPT=0 timeout 300 git -C <dest> -c core.hooksPath=/dev/null fetch --depth 1 origin <sha>
git -C <dest> -c core.hooksPath=/dev/null checkout --detach FETCH_HEAD
```

Some hosts refuse to serve an arbitrary commit. If so, report the refusal; do not fall back to a different method silently.

## When history matters

Start from the default clone, then deepen only as far as the question needs:

```bash
GIT_TERMINAL_PROMPT=0 timeout 300 git -C <dest> fetch --deepen <n>
GIT_TERMINAL_PROMPT=0 timeout 300 git -C <dest> fetch --shallow-since=<date>
```

A full `git fetch --unshallow` can be very large. Use it only when the question requires it and say so in the report.

## Verify

```bash
git -C <dest> rev-parse HEAD
git -C <dest> rev-parse --abbrev-ref HEAD
git -C <dest> ls-files | wc -l
du -sh <dest>
test -f <dest>/.gitmodules && echo "submodules declared, not fetched"
```

## Failure handling

| Situation | Action |
| --- | --- |
| Authentication requested, 401, 403, or repository not found | Stop. Report `BLOCKED`. Do not retry with a token |
| Timeout | Report it. Do not loop. A smaller ref or a manual decision is the next step |
| `<dest>` exists | Stop. Report. Never reuse or overwrite |
| Host refuses the requested commit | Report the refusal |

## Cleanup

Leave snapshots in the host's scratch area; it owns their lifecycle. Remove one only when asked, and only the directory this skill created.
