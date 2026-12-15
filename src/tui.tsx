import { Plugin } from "@opencode/plugin/tui"
import { BoxRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { hidePlanBlock } from "./plan-block.js"
import { activeRoles, relayParent, syncRole } from "./progress.js"
import { relayRpc, runRequest } from "./run-command.js"

export default Plugin.define({
  id: "review-relay",
  setup(context) {
    const { data, keymap, markdown, renderer, ui, theme } = context
    const unregister = markdown.registerCodeBlockRenderer("relay-plan", (block, context) => {
      if (!hidePlanBlock(block, context)) return context.defaultRender()
      // Returning null would render the original code block.
      return new BoxRenderable(renderer, { visible: false, height: 0 })
    })
    const removePanel = ui.slot({
      append: "session.composer.top",
      render(input) {
        // Attaching mid-turn or evicting a tab can leave a running session without its input.
        createEffect(() => {
          for (const id of data.session.active()) {
            // A finished role can disappear before the read completes.
            void syncRole(data.session, id, input.sessionID).catch(() => {})
          }
        })
        const roles = createMemo((previous) => activeRoles(data.session, input.sessionID, data.job, previous), [])
        const open = (sessionID: string) => ui.router.navigate({ type: "session", sessionID })
        const parent = createMemo(() => relayParent(data.session.get(input.sessionID)))
        keymap.layer(() => ({
          mode: "global", // Keep the command visible during slash completion.
          commands: [{
            id: "relay.run",
            title: "Approve and run the current Relay plan",
            palette: true,
            slash: { name: "relay-run" },
            enabled: !parent() && data.session.get(input.sessionID)?.agent === "plan",
            async run() {
              const sessionID = input.sessionID
              try {
                const info = data.session.get(sessionID)
                if (!info || info.agent !== "plan" || data.session.status(sessionID) !== "idle") {
                  throw new Error("Run /relay-run in Plan after the turn finishes.")
                }
                const request = runRequest(sessionID, data.session.message.list(sessionID))
                ui.toast.show({ message: `Checking Relay plan ${request.planHash.slice(0, 12)}…`, sessionID })
                const result = await context.client.rpc(relayRpc).run(request, { location: info.location })
                if (result && typeof result === "object" && "error" in result) throw new Error(String(result.error))
                ui.toast.show({ variant: "success", message: "Relay started", sessionID })
              } catch (error) {
                ui.toast.show({ variant: "error", message: error instanceof Error ? error.message : String(error), sessionID })
              }
            },
          }, {
            id: "relay.sessions",
            title: parent() ? "Return to Relay parent" : "Open Relay session",
            palette: true,
            slash: { name: "relay" },
            enabled: roles().length > 0 || !!parent(),
            async run() {
              const from = input.sessionID
              const back = parent()
              if (back) return open(back)
              const selected = await ui.dialog.select({
                title: "Review Relay",
                options: roles().map(row => ({ title: row.label, footer: row.model, value: row.id })),
              })
              if (selected && input.sessionID === from && roles().some(row => row.id === selected)) open(selected)
            },
          }],
        }))
        return (
          <Show when={roles().length > 0} fallback={
            <Show when={parent()} keyed>
              {id => (
                <box flexShrink={0} paddingLeft={1} onMouseUp={() => open(id)}>
                  <text fg={theme.text.base}>← Back to Relay</text>
                </box>
              )}
            </Show>
          }>
            {(_active) => {
              const [now, setNow] = createSignal(Date.now())
              const timer = setInterval(() => setNow(Date.now()), 1000)
              onCleanup(() => clearInterval(timer))
              return (
                <box flexShrink={0} paddingLeft={1}>
                  <text fg={theme.text.muted}>{`Review Relay  ·  ${roles().length} active  ·  /relay to open`}</text>
                  <For each={roles()}>{row => (
                    <box flexDirection="row" onMouseUp={() => open(row.id)}>
                      <text fg={theme.text.base} wrapMode="word" flexShrink={1}>{`● ${row.label}  ·  ${row.activity}`}</text>
                      <text fg={theme.text.muted} wrapMode="word" flexShrink={1}>{`  ${row.model}`}</text>
                      <text fg={theme.text.base} flexShrink={0}>{`  ${Math.max(0, Math.floor((now() - row.start) / 1000))}s`}</text>
                    </box>
                  )}</For>
                </box>
              )
            }}
          </Show>
        )
      },
    })
    return () => {
      unregister()
      removePanel()
    }
  },
})
