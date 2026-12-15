# opencode-review-relay

Run an approved OpenCode plan in isolated Git worktrees. Relay reviews each step, checks the combined result, then stages it and returns control to Build.

## Install

Requires OpenCode **2.5.1**, Node.js **22.19+**, Git **2.43+**, and `python3`. Automatic apply supports Linux x86-64 or arm64 on ext-family filesystems and Apple Silicon macOS on local, writable APFS with ownership enabled.

Add the npm package to `~/.config/opencode/opencode.jsonc` or a tracked project `opencode.jsonc`. An ignored project file alone cannot load Relay in isolated worktrees:

```jsonc
{
  "plugins": [{
    "package": "opencode-review-relay",
    "options": {
      "roles": {
        "worker": { "provider": "coding", "model": "flash" },
        "reviewer": { "provider": "reviewing", "model": "sol" }
      },
      "checks": [{ "name": "unit", "command": "npm ci && npm test" }]
    }
  }]
}
```

Replace the sample model IDs. Set `checks` to a non-empty list of commands or `"auto"`. The optional fixer defaults to the worker model. See [the full configuration example](opencode.jsonc.example) for the other options.

## Run a plan

1. Open a new or existing OpenCode session in a clean Git checkout on a branch with an existing commit. Select **Plan** and keep the session in that directory.
2. Discuss the plan and ask for a final proposal. The terminal shows a progress message while the model writes the hidden steps. Wait for the `/relay-run` hint above the prompt, then enter that command in **Plan** to approve the latest proposal. Relay verifies it, selects Build and blocks Build’s tools during the run.
3. Relay sends each step directly to its worker. Two independent read-only sessions review requirements and code in parallel. The first repair goes back to the author. Subsequent repairs and integration fixes use fresh sessions. Each repair triggers another review. Each step and the final integration review get their own `maxFixRounds` allowance (default: 3). Set it to `0` to stop at the first blocker.
4. After the combined checks and integration review pass, Relay stages the result with `git merge --squash` and resumes the idle Build session. Build follows your project rules for delivery. If the session changed or is busy, inspect `git diff --cached` and continue manually.

The terminal hides the `relay-plan` JSON in rendered Markdown. To inspect the steps before approval, set `session.markdown` to `"source"` in `~/.config/opencode/cli.json`. If the last answer has no complete plan, ask Plan to restate it.

Switching to Build yourself leaves Plan without starting Relay. If you configured `"approval": "form"`, remove that option before upgrading. Relay now accepts only `"command"`, the default.

Local edits or a change to the original branch or commit can block apply. Preserve your edits and start from a clean checkout before trying again. If apply is refused after review, the relay reports where it kept the reviewed commit.

### Recover an unfinished run

If a step or final review fails after Relay captured changes, open `/relay` in the parent session. The report shows the failure and a `git diff --binary` command. Run it to inspect the draft or redirect its output to a patch file. The draft has **not** passed review. Relay leaves your checkout untouched.

The private Git store lives under the system temporary directory. Export the patch before the system cleans it up. `refs/relay/base` points to the starting commit. Under `refs/relay/drafts/`, `completed` holds the last combined result, `step-<number>-<id>` holds a single parallel step on top of its starting tree, and `final` holds integration edits. Numbered suffixes identify earlier revisions. Parallel drafts can conflict.

Relay sends each reviewer the full Git diff and changed file list in one prompt. Final review covers the whole plan from the starting commit. Relay ignores the old `maxDiffBytes` option. If the model rejects the prompt because it exceeds the context window, export the draft and retry with a larger context window or a smaller plan.

### If Plan was interrupted

After a plugin reload, use `/relay-run` without sending another message. Relay can recover a completed plan if the checkout, plan and instructions still match and no other session event intervened.

If the snapshot is missing, ask Plan to refresh the proposal in the same session. Relay takes a new snapshot before the model answers. If the session moved or OpenCode compacted its history, start a new session in the intended checkout.

## Watch a run in the terminal

Click the worker count below the prompt, press **Alt+R** or type `/relay` to open **Relay workers**. The count includes active reviewers and fixers. Each row shows the step, role, activity, model and elapsed time. Parallel reviews have separate rows. The first repair shows **Fixer** with the original author's model.

Click a row or use **↑/↓** and **Enter** to open its transcript. **Esc** closes the list. To return to the parent, click **← Back to Relay** above the prompt, press **Alt+R** or use `/relay`. Navigation does not pause the run.

Relay posts the result or error in the parent chat when the run ends. Review notes and check log paths appear in the report. If they exceed the message limit, Relay sends the extra details separately.

## Upgrading from 0.2.0

Relay now leaves HEAD unchanged. Build can commit or publish according to your instructions. Remove `roles.orchestrator` from existing configurations; Relay ignores it.

## Roles and plans

Relay supplies hidden `relay-worker`, `relay-reviewer` and `relay-fixer` profiles. Configure models in `roles` above. No agent files are required. With stock OpenCode, cycling agents still switches only between Build and Plan. The first step repair stays with its author; a fresh repair uses `relay-fixer` and defaults to the worker model.

Workers and fixers can run focused tests, take measurements and look up documentation. OpenCode permissions control `shell`, `bash`, `execute` (Code Mode), `webfetch` and `websearch`. Relay blocks these tools for reviewers. A worker’s own tests do not replace the configured checks.

To use your own profile, set `agent` on the role. If you omit `fixer`, it also inherits an explicit worker profile. Overrides must be available in every worktree. Relay does not change their visibility or relax its tool limits. Reviewers must return Relay JSON.

To migrate, remove the `agent` overrides and retire any redundant profile files from `~/.config/opencode/agents/`. Keep profiles with custom rules if you still need them; add `hidden: true` to their front matter to hide them from the switcher. Rename conflicting profiles or select them explicitly. Built-ins inherit the default agent’s permissions. Relay carries missing local denials into the session and stops if it cannot reconcile the two rule sets without granting access. See the [workflow contract](docs/specs/relay-workflow.md) for approval rules.

Use `dependsOn: []` for independent steps that write different files. Omitting the field makes the step depend on the previous one. Include verified symbols or invariants in each step's optional `context` string (800 characters). Relay passes up to 2,400 characters of the step's notes and its direct dependencies' notes to the step.

## Checks and logs

To use one configuration across projects, put the plugin entry in `~/.config/opencode/opencode.jsonc` and set `"checks": "auto"`. Relay reads tracked files at the root of the Git snapshot taken on Plan entry.

| Project files | Final checks |
| --- | --- |
| `Makefile` with a literal `test:` rule | `make -f Makefile lint`, `make -f Makefile test`, `make -f Makefile check`, in that order. Relay skips missing `lint` and `check` rules. |
| `go.mod` | `go test ./...` |
| `package.json` with a non-empty `scripts.test` | `npm test`, or `npm ci --ignore-scripts && npm test` with `package-lock.json`. |

Make takes precedence. Without a `test:` rule, Relay needs exactly one match: Go or npm. Otherwise it stops before approval. For custom checks, copy the plugin entry with its roles into the project's `opencode.jsonc` and replace `"auto"` with a command list. The list replaces automatic selection.

`prepare`, `generate` and `stepChecks` accept command lists only. Omit unused lists. `prepare` runs in every new worktree and may populate ignored dependencies. `generate` runs after each worker or repair, before review. Include generated files in the reviewed change. `stepChecks` run on each step. `checks` remain mandatory for the combined result. A check that changes the candidate stops the run.

To keep full logs, set `checkLog` to the absolute path of a trusted Node script implementing `create -- /bin/sh -c <command>` and `record <kind> <exit-code> <log-path>`. The first call creates the file and prints its path. `kind` defaults to `check`; `test`, `build` and `lint` are also supported. Relay reports log paths to the parent and sends at most the last 800 characters of failed output to the repair session. Stage receipts never replace the parent session's verification.

## Workspace limits

Relay accepts up to 128 MiB per file, 256 MiB in total and 20,000 files per snapshot.

Stages do not contain ignored files such as local dependencies and caches. Make sure your checks can run from a fresh checkout. Submodules and nested repositories are unsupported.

Relay accepts `core.autocrlf` unset, `false` or `input`. With `input`, Git can report a clean checkout even when a file uses CRLF on disk and LF in the index. Relay compares the raw bytes and stops if they differ.

Relay refuses to stage changes that could discard ACLs, extended attributes or other protected metadata. On macOS, it allows `com.apple.provenance` as the only extended attribute on a file, directory or symlink. Git may replace or drop that tag when it replaces the file.

Worktrees are not a sandbox. Relay checks native file paths against the worktree. Shell commands from workers and fixers, like configured checks, run with the OpenCode server user’s access and can affect files outside the worktree.

## Development

```sh
npm ci
npm test
runtime=$(mktemp -d)
npm install --prefix "$runtime" @opencode/cli@2.5.1 @opencode/client@2.5.1
OPENCODE_RUNTIME="$runtime" python3 integration/verify-oc.py
```

The integration test drives an OpenCode server with scripted local model endpoints.

## License

[MIT](LICENSE)
