import { Plugin } from "@opencode/plugin/tui"
import { BoxRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js"
import { hidePlanBlock } from "./plan-block.js"
import { activeRoles, relayParent, syncRole } from "./progress.js"
import { planStatus, relayRpc, runRequest } from "./run-command.js"

export default Plugin.define({
  id: "review-relay",
  setup(context) {
    const { data, keymap, markdown, renderer, ui, theme } = context
    const unregister = markdown.registerCodeBlockRenderer("relay-plan", (block, context) => {
      if (!hidePlanBlock(block, context)) return context.defaultRender()
      // Returning null would render the original code block.
      return new BoxRenderable(renderer, { visible: false, height: 0 })
    })
    const [counter, setCounter] = createSignal<{ sessionID: string; count: number }>()
    const removeCounter = ui.slot({
      append: "prompt.footer.status",
      render(input) {
        const count = () => input.sessionID && counter()?.sessionID === input.sessionID ? counter()?.count : 0
        return (
          <Show when={count()}>
            <box flexDirection="row" onMouseUp={() => keymap.dispatch("relay.sessions")}>
              <text fg={theme.text.muted}>{`${keymap.shortcuts("relay.sessions")[0] ?? "/relay"} `}</text>
              <text fg={theme.text.base}>{`${count()} worker${count() === 1 ? "" : "s"}`}</text>
            </box>
          </Show>
        )
      },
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
        const plan = createMemo(() => {
          const id = input.sessionID
          const info = data.session.get(id)
          if (info?.agent === "plan") return planStatus(info, data.session.status(id), data.session.message.list(id))
        })
        const draft = createMemo(() => {
          const id = input.sessionID
          const pending = data.session.pending.list(id).findLast(m =>
            m.type === "synthetic" && m.payload.description?.startsWith("Relay · "))
          const last = pending?.type === "synthetic" ? pending.payload :
            data.session.message.list(id).findLast(m => m.type === "synthetic" && m.description?.startsWith("Relay · "))
          if (last && "description" in last && last.description?.endsWith(" · Draft saved · /relay")) return last.text
        })
        createEffect(() => setCounter({ sessionID: input.sessionID, count: roles().length }))
        onCleanup(() => setCounter(undefined))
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
            title: parent() ? "Return to Relay parent" : roles().length ? "Open Relay session" : "Show Relay draft",
            bind: "alt+r",
            palette: true,
            slash: { name: "relay" },
            enabled: roles().length > 0 || !!parent() || !!draft(),
            async run() {
              const from = input.sessionID
              const back = parent()
              if (back) return open(back)
              if (!roles().length) {
                const message = draft()
                if (message) {
                  const dialog = ui.dialog.alert({ title: "Relay draft · not approved", message })
                  ui.dialog.set({ size: "large" })
                  await dialog
                }
                return
              }
              const [now, setNow] = createSignal(Date.now())
              const timer = setInterval(() => setNow(Date.now()), 1000)
              try {
                const selection = ui.dialog.select({
                  title: "Relay workers",
                  get options() {
                    return roles().map(row => ({
                      title: row.label,
                      description: row.activity,
                      footer: `${row.model}  ${Math.max(0, Math.floor((now() - row.start) / 1000))}s`,
                      value: row.id,
                    }))
                  },
                })
                ui.dialog.set({ size: "large" })
                const selected = await selection
                if (selected && input.sessionID === from && roles().some(row => row.id === selected)) open(selected)
              } finally {
                clearInterval(timer)
              }
            },
          }],
        }))
        return (
          <Show when={parent()} keyed fallback={
            <Show when={plan()}>
              <text flexShrink={0} paddingLeft={1} fg={theme.text.base}>{plan()}</text>
            </Show>
          }>
            {id => (
              <box flexShrink={0} paddingLeft={1} onMouseUp={() => open(id)}>
                <text fg={theme.text.base}>← Back to Relay</text>
              </box>
            )}
          </Show>
        )
      },
    })
    return () => {
      unregister()
      removeCounter()
      removePanel()
    }
  },
})
