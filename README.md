# opencode-review-relay

Run an approved OpenCode plan in isolated Git worktrees. After an independent review and your checks pass, the relay fast-forwards your local branch to the reviewed commit.

## Install

Requires OpenCode **2.5.1**, Node.js **22.19+**, Git **2.43+**, and `python3`. Automatic apply supports Linux x86-64 or arm64 on ext-family filesystems and Apple Silicon macOS on local, writable APFS with ownership enabled.

Add the npm package to `opencode.jsonc`:

```jsonc
{
  "plugins": [{
    "package": "opencode-review-relay",
    "options": {
      "roles": {
        "orchestrator": { "provider": "routing", "model": "sol" },
        "worker": { "provider": "coding", "model": "flash" },
        "reviewer": { "provider": "reviewing", "model": "sol" }
      },
      "checks": [{ "name": "unit", "command": "npm ci && npm test" }]
    }
  }]
}
```

Replace the sample model IDs and check command with ones that work in your project. At least one check is required. The optional fixer defaults to the worker model. See [the full configuration example](opencode.jsonc.example) for the other options.

## Run a plan

1. Start a fresh OpenCode session in a clean Git checkout on a branch with an existing commit. Select **Plan** before the first prompt. Use the planning model of your choice and keep the session in that directory.
2. Ask for the final plan. When it ends with a `relay-plan` block, switch out of **Plan** and choose **Run relay** in the confirmation form.
3. Follow the status messages. When all steps, the final review, and your checks pass, the relay advances your local branch. It does not push.

Local edits or a change to the original branch or commit can block apply. Preserve your edits and start from a clean checkout before trying again. If apply is refused after review, the relay reports where it kept the reviewed commit.

## Workspace limits

Stages do not contain ignored files such as local dependencies and caches. Make sure your checks can run from a fresh checkout. Submodules and nested repositories are unsupported. The relay refuses automatic apply where Git could discard ACLs, extended attributes, or other protected metadata.

Worktrees are not a sandbox. Check commands run with the OpenCode server user's access. Use the relay with repositories and checks you trust.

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
