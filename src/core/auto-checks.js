import { fail } from "../errors.js"

// Inspect Git blobs only. Even a make dry run can execute shell expressions.
export async function detectChecks(workspace) {
  const makefile = await workspace.readBaselineFile("Makefile")
  if (makefile !== undefined) {
    const targets = new Set()
    for (const line of makefile.split("\n")) {
      const rule = /^ *(lint|test|check)[ \t]*:{1,2}(?![:=])/.exec(line)
      if (rule) targets.add(rule[1])
    }
    if (targets.has("test")) {
      return ["lint", "test", "check"].filter((name) => targets.has(name))
        .map((name) => ({ name, command: `make -f Makefile ${name}`, kind: name }))
    }
  }

  const go = workspace.hasBaselineFile("go.mod")
  const manifest = await workspace.readBaselineFile("package.json")
  let npm = false
  if (manifest !== undefined) {
    let script
    try {
      script = JSON.parse(manifest)?.scripts?.test
    } catch {
      fail("checks_missing", "Invalid package.json. Set options.checks explicitly.")
    }
    npm = typeof script === "string" && script.trim().length > 0
  }
  if (go && npm) fail("checks_missing", "Found both Go and npm tests. Set options.checks explicitly.")
  if (go) return [{ name: "test", command: "go test ./...", kind: "test" }]
  if (npm) {
    const command = workspace.hasBaselineFile("package-lock.json") ? "npm ci --ignore-scripts && npm test" : "npm test"
    return [{ name: "test", command, kind: "test" }]
  }
  fail("checks_missing", "No supported test command at the repository root. Set options.checks explicitly.")
}
