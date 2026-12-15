import test from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import pkg from "../package.json" with { type: "json" }

import { definition, PLUGIN_ID } from "../src/plugin.js"

test("the package exposes the Relay composer panel alongside its server", () => {
  assert.equal(pkg.exports["./tui"], "./src/tui.tsx")
  assert.ok(existsSync(new URL("../src/tui.tsx", import.meta.url)))
})

test("the installed @opencode/plugin accepts the exported definition", async (t) => {
  let sdk
  try {
    sdk = await import("@opencode/plugin")
  } catch (error) {
    if (error?.code === "ERR_MODULE_NOT_FOUND") {
      t.skip("@opencode/plugin is not installed in this checkout")
      return
    }
    throw error
  }
  const plugin = sdk.Plugin.define(definition)
  assert.equal(plugin.id, PLUGIN_ID)
  assert.equal(typeof plugin.setup, "function")
})
