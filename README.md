# Session Git

English | [中文](README.zh.md)

A DeepSeek Harness plugin that draws your forked sessions as a branch tree and merges a branch's finished work back into the main session as a digest, so you don't have to retype what the branch found.

Forking a session to explore is easy in Harness, but the main session can't see what happened in the fork: its conclusions, the files it changed, the commands it ran, the decisions you made there. Session Git brings that back.

## Features

- **Branch map**: the "Session Git" tab in the right sidebar shows the tree around the current session: where each branch forked, how many turns it has of its own, and how far it has been merged. The "Session Git" panel in the left sidebar lists every forked tree, with a three-way range (this tree / this workspace / all); the choice is remembered, and the number of trees outside the range is shown above the list so one click reveals them.
- **One-click merge**: in the main session, click "Merge here" on a branch; inside a branch, click "Merge into parent". Or type `/merge`.
- **Incremental merges**: merging the same branch again brings only what is new since the last merge. Add `--all` to start over from the fork point.
- **Silent by default**: the digest is queued and reaches the agent with your next message, without interrupting the conversation. A strip above the composer says the merge is queued. Add `--wake`, or write a note after `--`, to have the agent act right away.
- **Unmerged reminders**: when you come back to the main session and a branch has new work that isn't merged yet, the strip above the composer offers "Merge here" or "Ignore". It comes back once the branch completes another turn.
- **Seed forks are recognized**: since Harness 0.2.2 a fork no longer writes `parentSession` into the session header; it copies the parent's log into an inherited prefix instead. The plugin finds the parent from events in that prefix that name the log's owner (DeepSeek log delivery receipts, background job registrations), so new forks still land in the tree and `/branches` still knows the parent. A header parent (subagents, older forks) always wins. The recovered view is written back to the projection cache, so the sidebar list (which reads cold sessions from that cache without opening them) sees the parent too.
- **The agent can use it too**: the runtime context tells the agent which branches exist. When you say "bring in what the branch found", it can call `session_branches` and then `session_branch_merge`. What the agent reads this way counts as a merge too.

## Screenshots

The screenshots show the Chinese UI; the plugin's panels follow the Harness language, and command results follow the language of the conversation.

Inside a branch, the "Session Git" tab in the right sidebar merges it into its parent in one click:

![The branch map and the "Merge into parent" button](assets/screenshot-1.png)

Back in the main session, the agent already has the branch's conclusion, and the map marks the branch as merged:

![The main session's answer after the merge, with the branch map](assets/screenshot-2.png)

When branches have new work that isn't merged yet, a strip above the composer says so:

![The unmerged-work reminder above the composer](assets/screenshot-3.png)

Typing `/merge` on its own opens a branch picker:

![The /merge branch picker](assets/screenshot-4.png)

## Install

Requires DeepSeek Harness 0.2.1-rc.5 or later, but **not** 0.2.3 or later yet — prereleases included.

The range has a hard upper bound because Harness treats `engines.dsh` as a load gate: when the running version does not satisfy it, the plugin's whole layer is skipped at startup instead of being loaded partially. The bound is written as the next minor's `-0` prerelease (`>=0.2.1-rc.5 <0.2.3-0`) and moves only after `node scripts/drill.js` passes on a new version. The exact shape matters:

- A bound of `<0.2.3` without `-0` would still admit `0.2.3-alpha.4`: Harness evaluates the range with prereleases included. Writing the bound as `<0.2.3-0` closes that hole because `-0` is the lowest possible prerelease tag of that version, so every `0.2.3-alpha`, `-beta` or `-rc` sorts above the bound and is rejected.
- A bound on the next major (`<0.3.0-0`) would guard the wrong axis. Every breaking change so far landed inside a minor line, so the range is pinned to the last minor the upgrade drill passed against, not to the next major.

In DeepSeek Harness, open Plugins → Add plugin → Install a third-party plugin, and enter the GitHub repository address:

```
https://github.com/golemkit/dsh-session-git
```

Installing from GitHub needs this machine to reach GitHub. You can also download the repository and enter the absolute path of the plugin folder in the same dialog.

From the command line:

```bash
dsh plugin --profile web add github:golemkit/dsh-session-git
```

Restart Harness when it asks you to.

## Upgrading Harness

The load gate has no error dialog. If the running Harness version is outside `engines.dsh`, the plugin is skipped and the symptom is the whole panel disappearing — not a few missing trees — with nothing changed in the conversation. If that happens after a Harness upgrade:

1. Look at the terminal that started Harness for a line like `dsh: skipping profile bundle "dsh-session-git": ...`. That is the gate, not a plugin bug.
2. Install a plugin release that supports the new version, or pin Harness back into the supported range.
3. To run this release anyway, at your own risk, allow the exact runtime version:

   ```bash
   dsh plugin --profile web allow-version dsh-session-git@0.1.5 --dsh-version <exact DSH version> --accept-risk
   ```

   The exemption is stored in the profile's `compatibility.json`, keyed by plugin version + exact Harness version, so every new Harness version needs its own grant. `dsh plugin --profile web version-exemptions` lists the grants, and `dsh plugin --profile web revoke-version <plugin@version> --dsh-version <exact DSH version>` removes one.
4. Restart Harness after either change. Reloading the page alone is not enough: the client bundle is fixed at startup.

## Usage

### In the UI

1. Click "Branch into a new conversation" under a reply, or choose "Fork session" from the session's menu in the sidebar, and explore in the fork.
2. When you're done, open "Session Git" in the fork's right sidebar and click "Merge into parent". Or go back to the main session and click "Merge here" in the strip above the composer.
3. Send your next message in the main session as usual. The agent answers with the branch's digest in view.

Sidebar options:

- "Summary", "Full" and "Conclusion only" set how detailed the digest is.
- "Let the agent act right away" is the same as `--wake`.

### Commands

```
/merge [#number|title|id] [summary|full|last|Nturns] [--all] [--wake] [--up] [-- note]
/branches
```

| Form | Meaning |
| --- | --- |
| `/merge` | With one branch, merges it. With several, merges the only one with new work, or lists them for you to pick. Inside a branch that has no branches of its own, merges it into its parent. Typing `/merge` alone in the composer opens a branch picker. |
| `/merge #2` | Picks a branch by its number on the map. A title (partial match) or the first 4+ characters of a session id also work. |
| `summary` / `full` / `last` | How detailed the digest is; `summary` is the default. |
| Cap | When a digest exceeds `maxDigestChars` (24000 by default), `full` falls back to the most detailed version that fits and says so inside the digest; the card title carries `full` or `conclusion only` so the choice stays visible later. |
| `turns:3` | Only the most recent 3 turns, in full detail. |
| `--all` | Ignore earlier merges and start over from the fork point. |
| `--wake` | Wake the agent right after merging. |
| `--up` | Merge the current branch into its parent. |
| `-- note` | Everything after `--` is sent to the agent as your message, with the digest delivered alongside, so the agent starts at once. |
| `/branches` | Prints the branch map in the conversation. |

### What a digest contains

A digest is background material for the agent. Its sections, with step detail compressed first when it runs over the size limit:

1. How the branch relates to this session: where it forked and which turns this merge covers.
2. The branch's goal, if one was set.
3. Each turn: your message, the gist of the agent's reply, the tools it used, and work delegated to subagents.
4. Decisions you made in the branch, such as answers to the agent's questions.
5. Files changed and commands run.
6. The to-do list and compaction summaries.
7. The branch's final conclusion.

The digest opens by telling the agent that plans and to-dos from the branch are only a record and need your go-ahead, and that when both sessions share a working directory, the branch's file changes are already on disk and the actual files win.

## Configuration

Override the whole `config` of the entry with id `session-git` in your profile's `cordis.patch.yml`:

| Option | Default | Meaning |
| --- | --- | --- |
| `runtimeContext` | `true` | Tell the agent in its runtime context which branches this conversation has. Only rarely changing facts (the branch list and fork points) go there, so the context snapshot is not re-sent often. |
| `tools` | `true` | Give the agent the `session_branches` and `session_branch_merge` tools. |
| `maxDigestChars` | `24000` | Character budget for one digest, 2000–200000. |
| `maxContextBranches` | `8` | How many branches the runtime context lists at most. |
| `locale` | `auto` | Language of command results and digests: `auto` follows the conversation; `zh` or `en` forces one. |

## Known limitations

- A queued merge behaves like a queued message: if you press Stop, or restart Harness, before the agent reads it, Harness cancels it. The strip above the composer then shows the branch as not merged again; merge once more and nothing is lost.
- Silent merges don't appear in the conversation itself, because Harness doesn't render plain context injections. Their state shows in the strip above the composer and on the branch map.
- Sessions that are not user branches — subagents, and in newer Harness versions also side sessions — are left off the map; branches under them hang off the nearest visible session.
- Merging reads the session records on this machine. The plugin makes no network requests and sends your sessions nowhere.

## Development

```bash
npm test
```

```bash
npm run check
```

```bash
npm run drill
```

`npm test` runs the unit tests. `npm run check` is the pre-publish check: file list, exports, syntax, dependencies, style tokens, locale metadata and icon. The plugin depends on no npm packages: the Host half uses only Node built-ins, and Harness's module loader provides React to the client half.

`npm run drill` (the same as `node scripts/drill.js`) is the upgrade drill: read-only behavioral assertions against the **installed** Harness, telling you within seconds which of the host contracts this plugin depends on still hold. Run it after upgrading Harness and before publishing a plugin release. It never boots Harness; `--help` lists the details.

| Form | What it checks | Cost |
| --- | --- | --- |
| `node scripts/drill.js` / `--fast` (default) | The load gate (`--dump-config`: no `skipping profile bundle` line on stderr, and the plugin's layer header is present), the version reported by `dsh --version` against the install manifest, and the session contracts: projection cache reads, the `register()` thenable and the awaited handle, the fork end-seed marker and `cut`, and `snapshot()` on a live session | ~0.2–0.5 s (budget 1 s) |
| `--full` | `--fast` plus the diagnostic surface: no `Selected profile bundle "…" could not be loaded` error in `--dump-config-schema` | ~1.6–2 s (budget 3 s) |
| `--json` | Machine-readable per-check verdicts, timings and exit codes; with `--corpus`, the corpus report as JSON | — |
| `--corpus` | Report only, no assertions: how many seeded forks exist, how many are recognized, and how the number is derived. Recomputed on every run, never hard-coded | ~0.3 s |

Exit codes: `0` everything passed; `1` at least one check failed; `2` something was skipped or nothing could run — **a skip is not a pass**. The load-gate check needs a real, writable Harness profile (each `--dump-config` rewrites `<profile>/cordis.yml`, idempotently). With no installed Harness, or with an empty `DSH_HOME` that Harness initialises into a template profile without this plugin, those checks report SKIP plus the reason instead of passing. `DSH_HOME`, `DSH_PROFILE`, `DSH_BIN` and `DSH_INSTALL_ROOT` override discovery.

**A green `--fast` is not "every host contract verified".** It covers the scriptable subset of the six deterministic contracts. The seventh — no new deprecation warning after startup — needs a full `dsh web` boot plus a 30 s observation window, and is printed as `MANUAL` on every run rather than ever passing automatically. Scenario-level behaviour (panel rendering, subagent and side semantics, how a merge feels) stays manual on purpose.

## License

[MIT](LICENSE)
