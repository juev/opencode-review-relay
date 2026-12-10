# opencode-review-relay

An OpenCode 2.x plugin that runs an approved Plan in isolated workspaces, with independent review before any changes reach your checkout.

## Use it

1. Select OpenCode's **Plan** agent and the planning model you want, e.g. Astra. Discuss the plan normally. The plugin asks the agent to end the proposed plan with a structured `relay-plan` block naming the steps, their scope, acceptance criteria and dependencies.
2. Leave Plan. OpenCode shows a confirmation form for that plan and its source snapshot. Choose **Run** to execute. Changing agents alone does not start the relay. Cancel leaves your files alone. The plan must be a completed response from the native Plan agent inside the current Plan entry and before the Plan exit; a Build response, an unfinished turn or a reverted transcript is never approved.
3. The relay posts short status receipts. It applies the approved combined change to your working files only after the final reviewer and all required checks pass. It does not stage or commit anything.

If your files change after the plan snapshot, keep your edits and plan again. There is no need to commit or stash pre-existing work.

## Install and configure

Requires OpenCode **2.5.1**, Node.js **22+**, Git (also for diff storage in non-Git directories), and a POSIX shell for checks. Run `npm ci` in the plugin checkout, then add it to `opencode.jsonc`:

```jsonc
{
  "model": "planning/astra",
  "plugins": [{
    "package": "/absolute/path/to/opencode-review-relay",
    "options": {
      "roles": {
        "orchestrator": { "provider": "routing", "model": "sol" },
        "worker": { "provider": "coding", "model": "flash" },
        "reviewer": { "provider": "reviewing", "model": "sol" }
      },
      "checks": [{ "name": "unit", "command": "npm test" }]
    }
  }]
}
```

Use provider/model IDs available in your OpenCode installation. Plan uses the model selected in OpenCode, not a `roles.planner` entry. The optional `roles.fixer` defaults to the worker's provider/model. At least one trusted check is required. See `opencode.jsonc.example` for all options.

| Option | Default | Meaning |
| --- | --- | --- |
| `maxParallel` | 2 | Concurrent independent Git steps (1–4); non-Git runs are sequential |
| `maxFixRounds` | 3 | Total fix dispatches across the run (0–10) |
| `maxDiffBytes` | 120000 | Diff size limit; truncated reviews cannot approve |
| `maxSteps` | 12 | Steps per plan (1–30) |
| `sessionTimeoutMs` | 1800000 | Idle wait limit for a role session |
| `keepSessions` | true | Keep successful child sessions for inspection |

## What runs

- **Plan:** OpenCode's native planning session and native rule discovery.
- **Orchestrator:** a tool-free model call that writes a bounded brief (objective, approach, guardrails, verification) for each worker or fixer. The plugin, not the model, controls ordering, scope, acceptance criteria and the approval gate. The orchestrator never reviews code and receives no child transcripts, raw check logs or diffs.
- **Worker/fixer:** fresh sessions in the candidate's stage. A fixer receives only the selected blocker IDs and evidence. They keep the operator's agent rules and add denials only: no shell, Code Mode, `cd`, subagent, web or out-of-stage filesystem access. Every native `read`/`write`/`edit`/`patch`/`grep`/`glob` path is resolved through existing symlinks by the public `tool.execute.before` hook and refused when it leaves the stage; edits stay in the stage.
- **Reviewer:** a fresh session with read/glob/grep tools, no write, edit or shell, and the exact candidate diff, not the worker's transcript. `blocking` findings trigger fixes with another fresh review. `minor` and `nit` are reported without blocking. A combined review and required checks run after all steps integrate.

The relay captures the exact policy of the request that produced the approved plan: the host's initial global/project/cwd rule epoch, every chronological instruction-update notice before that Plan response, and the guidance the planner read through native reads. The capture is bound to the request's own anchor and policy tail, so an uncaptured turn never inherits an earlier capture. Execution roles receive that block once as system state, including the tool-free orchestrator; `AGENTS.md` copies that exist only in a candidate stage, and the stage's chronological rule notices, are removed from role requests rather than re-injected. If an applicable `AGENTS.md` cannot be read (OpenCode treats `EACCES`/`EPERM` as absent) or the host's captured rules do not include it, the handoff refuses instead of approving a partial policy. The audit also follows the `read` calls serialised in that request: an ordinary nested read whose only applicable `AGENTS.md` is unreadable reports no instruction path at all, so the requested file and the request's own working directory are used to restore the directories OpenCode walked. That does not grant more tools or inherit the Plan conversation; each role's deny-only profile applies on top of the operator's agent and policy rules.

The relay also refuses a handoff whose working directory it cannot prove. The native `cd` tool (present only with `experimental.machines`) calls `setCwd`, which changes the effective directory of later steps without writing a `location-switched` message, and a native move can be followed by a committed revert that removes the message. The plugin therefore does not treat the absence of a marker, or a fresh-looking transcript, as evidence that nothing moved. It requires a positive anchor: a live native `session.created` event, observed by this plugin instance on its own event subscription, carrying the plugin's own Location directory in `event.data.location`, for a session without a `parentID` (a fork carries one and is refused, as is an import with inherited history), and the event's durable `created` timestamp must match the host's own `session.get().time.created` while no committed context message predates that event. The timestamp check is what separates an ordinary import: pinned 2.5.1 `SessionTransfer.import` publishes the same top-level `session.created` at the destination, prepopulates the imported messages, and then rewrites the stored creation time to the exported session's historic value. A native creation stores the event time instead, so an imported session is refused as such rather than trusted on `parentID` alone or on a transcript shape. The first native prompt racing the event is tolerated because its messages were created at or after it. One case remains indistinguishable through the public API: an import whose stored `time.created` equals the import event's own millisecond (a forged payload aimed at the import instant, or an import landing in the same millisecond as the source session's creation) and that carries no messages looks exactly like a native creation. A real 2.5.1 probe exports an empty session, deletes it, and imports it into a second directory: the import emits a top-level `session.created` with no `parentID` at the destination and an empty context, but its event time is later than the restored stored creation time, so this implementation refuses it. Closing the remaining case needs an explicit, provably owned session-creation entry point in the host (for example a creation API that records its own origin or returns an identity the plugin itself created), which is a product decision and is not emulated here with custom commands or a weakened gate. A host that omits, replays or disconnects the creation stream, or whose `session.get` disagrees with the event, has no anchor and the handoff fails closed. The creation stream is live and volatile and is never replayed, so after a plugin reload or restart there is no anchor. Provenance is then frozen from the first conversation turn: the `core/environment` directory in that request must equal the anchor's creation directory, and every later request must still resolve to it. The first mismatch is a durable invalidation, and a fresh-looking first turn with no anchor is held pending, never trusted, so a reverted old session cannot bootstrap by erasing its messages. The creation proof, the held request and the invalidation share one bounded per-session record: eviction drops all three together, so an evicted session has no proof and a later request cannot mint one (it is held again and refused); the lifetimes are never allowed to diverge. A native `session.moved` event invalidates immediately and cancels an open form even when no message survives; a `session.forked` event invalidates as well. Directory changes are also technically prevented while planning: the `cd` tool is refused for every Plan turn and for any tracked relay session, and the request directory is re-checked when the form is offered and again when the run starts. A plan whose request resolved elsewhere, a session with inherited history, or a session the relay did not see created (including every still-existing session after a reload, even one that looks empty) offers nothing and reports the recovery: start a fresh session directly in the intended directory, switch to Plan before the first prompt, and do not move or `cd` it. This relies on the pinned 2.5.1 host publishing `session.created` with `data.sessionID`/`data.location` and delivering live events; a host that omits, replays or disconnects that stream has no anchor and the handoff fails closed. A compaction checkpoint (any `compaction` record that is not a `failed` attempt) is still refused because it drops the earlier `read` tool-call parts; a structured `location-switched` message, when present, remains an additional fail-closed signal. A stable session keeps the nested-read behavior above.

## Workspaces and trust

Start Plan on a clean, checked-out Git branch with an existing commit. Staged, unstaged or non-ignored untracked files block the relay; it never stashes them. Independent steps use detached worktrees from the approved base. Incompatible overlaps, a changed source branch or commit, and new local edits block integration. Once the combined candidate passes review and checks, `git merge --ff-only` advances the original branch, index and working tree to the exact reviewed commit. Nothing is pushed.

Automatic integration targets Linux x86-64 or arm64 on ext-family filesystems and Apple Silicon macOS on local, writable APFS with ownership enabled. Both require `python3` for the metadata preflight. The relay refuses paths where Git could change existing access or discard unsupported metadata such as ACLs or extended attributes. It refuses ambiguous APFS spellings and does not overwrite ignored files. On refusal after review it reports the approved commit and its private Git store. It does not reset or roll back the live checkout.

Ignored files are not copied; do not rely on local caches or untracked ignored configuration during checks. Nested repositories and submodules are not accepted by the snapshotter. Binary diffs identify changes without giving the reviewer a textual patch.

**This is not an OS sandbox.** A worktree prevents accidental collisions between cooperating writers, not access to the host. The native path check is a realpath boundary at `tool.execute.before`; it closes lexical/symlink escapes through the built-in tools, but a symlink swapped between the check and the tool's own resolution is a residual TOCTOU window, and trusted check commands still run with host access. The reviewer is limited by OpenCode tool policy. Keep heavy checks in CI. Use this plugin only on trusted repositories and configurations.

## Development

```sh
node --test test/plan-handoff.test.js test/opencode-rules.test.js test/stage.test.js
runtime=$(mktemp -d)
npm install --prefix "$runtime" @opencode/cli@2.5.1 @opencode/client@2.5.1
OPENCODE_RUNTIME="$runtime" python3 integration/verify-oc.py
```

The integration fixture drives the real OpenCode server, agent switch and confirmation form, with scripted local model endpoints rather than live accounts. It verifies role routes, `AGENTS.md`, fresh review, advisory approval, a blocking fix, failed checks, cancellation and refusal of a stale snapshot. The focused tests cover a non-Plan response, late and nested rule updates, unreadable `AGENTS.md`, exact request binding, realpath stage confinement, and working-directory provenance: a request whose cwd differs from the session Location, an inherited session with a completed turn, a fresh-looking session with no live creation event after a reload, a creation event from another Location or with a `parentID`, an import whose stored creation time or committed messages predate its event, a first request that races the creation event, a bounded-cache eviction that cannot resurrect an invalidated session, a late creation event that cannot re-anchor invalidated history, a silent cwd change that reverts, a `session.moved` event without a transcript marker, a `session.forked` event, the `cd` tool gate, confirmation-time invalidation, and refusal after a native `location-switched` or compaction checkpoint.

## License

MIT.
