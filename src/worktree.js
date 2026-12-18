import { execFile } from "node:child_process"
import { realpath } from "node:fs/promises"
import { isAbsolute } from "node:path"
import { promisify } from "node:util"
import { Parser } from "commonmark"

const exec = promisify(execFile)

function resemblesHeader(value) {
  const text = value.normalize("NFKC").replace(/[\p{Default_Ignorable_Code_Point}*_~`]/gu, "")
  return /relay\s*worktree\s*:|^[^\p{L}\p{N}\n]*relay\s*worktree\b/imu.test(text)
}

function proposalText(markdown) {
  const walker = new Parser().parse(markdown).walker()
  const text = []
  for (let event; (event = walker.next());) {
    if (!event.entering) continue
    const { type, literal } = event.node
    if (type === "text" || type === "code") text.push(literal)
    else if (["paragraph", "heading", "softbreak", "linebreak"].includes(type)) text.push("\n")
  }
  return text.join("")
}

// Rendered text can veto an ambiguous proposal, never authorize a move.
function containsHeader(markdown) {
  if (resemblesHeader(markdown) || resemblesHeader(proposalText(markdown))) return true
  // Inspect the source as one paragraph, regardless of block nesting. Remove
  // code delimiters first so they cannot suppress links or entity decoding.
  const inline = ". " + markdown.replaceAll("`", "").replace(/[\r\n]+/g, " ")
  return resemblesHeader(proposalText(inline))
}

export function validCheckout(branch, base) {
  return [branch, base].every(ref => typeof ref === "string" && /^[\w./-]+$/.test(ref) &&
    !ref.startsWith("-") && !ref.includes("..") &&
    ref.split("/").every(part => part && !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock"))) &&
    branch !== "HEAD" && !branch.startsWith("refs/")
}

// Accept literal refs, not options, revision expressions or Markdown examples.
export function worktreeIntent(plan) {
  const lines = plan.split(/\r\n?|\n/)
  const first = lines.findIndex(line => /[^ \t]/.test(line))
  if (first < 0) return
  const match = /^Relay worktree: `([\w./-]+)` from `([\w./-]+)`$/.exec(lines[first])
  if (!match && !containsHeader(plan)) return
  if (!match || /[^ \t]/.test(lines[first + 1] ?? "") ||
      containsHeader(lines.slice(first + 2).join("\n")) ||
      !validCheckout(match[1], match[2])) {
    throw new Error("Expected Relay worktree: `<new-branch>` from `<starting-ref>` on the first nonblank line, followed by a blank line or end of plan")
  }
  return { branch: match[1], base: match[2] }
}

async function permit(ctx, run, action, resource) {
  run.signal.throwIfAborted()
  await ctx.permission.assert({ sessionID: run.sessionID, agent: "build", action, resources: [resource] })
  run.signal.throwIfAborted()
}

function commands(ctx, run, cwd) {
  return async (...args) => {
    await permit(ctx, run, "shell", `git ${args.join(" ")}`)
    const { stdout, stderr } = await exec("git", args, { cwd, signal: run.signal })
    if (stderr && args[0] === "rev-parse") throw new Error(stderr.trim())
    return stdout.trimEnd()
  }
}

async function checkout(git, tree) {
  const [root, common, head] = (await git("rev-parse", "--path-format=absolute",
    "--show-toplevel", "--git-common-dir", "HEAD")).split("\n")
  if (root !== tree.directory || common !== tree.common || head !== tree.commit) {
    throw new Error(`Not a new worktree in the approved repository at ${tree.base}`)
  }
  return git("branch", "--show-current")
}

export async function verifyWorktree(ctx, run) {
  const tree = run.tree
  if (await checkout(commands(ctx, run, tree.directory), tree) !== tree.branch) {
    throw new Error(`Expected approved worktree branch ${tree.branch}`)
  }
}

export async function createWorktree(ctx, run, { branch, base }) {
  const source = commands(ctx, run, ctx.location.directory)
  await source("check-ref-format", "--branch", branch)
  if (await source("for-each-ref", "--format=%(refname)", `refs/heads/${branch}`)) {
    throw new Error(`Branch ${branch} already exists`)
  }
  const commit = await source("rev-parse", "--verify", "--end-of-options", `${base}^{commit}`)
  const [from, common] = (await source("rev-parse", "--path-format=absolute",
    "--show-toplevel", "--git-common-dir")).split("\n")
  const existing = (await source("worktree", "list", "--porcelain", "-z")).split("\0")
  const projectID = ctx.location.project.id
  // OpenCode 2.5.1's branch is the starting ref, not the new branch name.
  await permit(ctx, run, "worktree_create", branch)
  // An interrupt can land between permit resolving and this continuation.
  run.signal.throwIfAborted()
  run.creation = ctx.worktree.create({ projectID, from, branch: base, name: branch.replaceAll("/", "-") })
  const result = await run.creation
  run.created = result.directory
  run.signal.throwIfAborted()
  if (!isAbsolute(result.directory)) throw new Error("Expected an absolute worktree directory")
  const directory = await realpath(result.directory)
  if (existing.includes(`worktree ${directory}`)) throw new Error("OpenCode returned an existing checkout")
  await permit(ctx, run, "external_directory", `${directory}/*`)
  const tree = { directory, branch, base, commit, common, projectID }
  const target = commands(ctx, run, directory)
  if (await checkout(target, tree) !== branch) {
    await target("switch", "-c", branch)
    if (await checkout(target, tree) !== branch) throw new Error(`Cannot select approved branch ${branch}`)
  }
  await permit(ctx, run, "cd", directory)
  return tree
}
