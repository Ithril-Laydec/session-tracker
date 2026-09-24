import type { Hooks, PluginInput, PluginModule } from "@opencode-ai/plugin"
import { interactionCommand } from "./lib/interaction-command"

type PublishOptions = NonNullable<Parameters<PluginInput["client"]["tui"]["publish"]>[0]>
interface InteractionClient {
  tui: { publish(options: PublishOptions): Promise<unknown> }
}

export function createInteractionHooks(client: InteractionClient, timeoutMs = 250): Hooks {
  let disposed = false
  return {
    // Unlike message.updated, this hook is not fired for compaction replay,
    // assistant messages or internally generated continuation messages.
    "chat.message": async ({ sessionID }) => {
      if (disposed) return
      const abort = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.resolve().then(() => client.tui.publish({
            body: { type: "tui.command.execute", properties: { command: interactionCommand(sessionID) } },
            signal: abort.signal,
            throwOnError: true,
          })),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs) }),
        ])
      } catch {
        // Tracking must never prevent the user's message from being submitted.
      } finally {
        clearTimeout(timer)
        abort.abort()
      }
    },
    dispose: async () => { disposed = true },
  }
}

export default {
  id: "session-tracker-interaction",
  server: async ({ client }) => createInteractionHooks(client),
} satisfies PluginModule
