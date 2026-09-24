import { expect, test } from "bun:test"
import { createInteractionHooks } from "./server"
import { interactionCommand, interactionSession } from "./lib/interaction-command"

type Client = Parameters<typeof createInteractionHooks>[0]
type PublishInput = Parameters<Client["tui"]["publish"]>[0]
type MessageOutput = Parameters<NonNullable<ReturnType<typeof createInteractionHooks>["chat.message"]>>[1]

function fixture(publish: (input: PublishInput) => Promise<unknown>, timeoutMs?: number) {
  return createInteractionHooks({ tui: { publish } }, timeoutMs)
}

const output = { message: { role: "user" }, parts: [{ type: "text", text: "private prompt" }] } as MessageOutput

test("only the actual chat.message hook emits a structural TUI interaction signal", async () => {
  const sent: PublishInput[] = []
  const hooks = fixture(async (input) => { sent.push(input) })
  await hooks["chat.message"]!({ sessionID: "ses_root", messageID: "msg_user" }, output)
  expect(sent).toHaveLength(1)
  expect(sent[0]?.body).toEqual({ type: "tui.command.execute", properties: { command: interactionCommand("ses_root") } })
  expect(JSON.stringify(sent)).not.toContain("private prompt")
  // No generic bus listener: history, assistant and compaction replay updates
  // never get reinterpreted as user actions.
  expect(hooks.event).toBeUndefined()
  await hooks.dispose!()
  await hooks["chat.message"]!({ sessionID: "ses_root" }, output)
  expect(sent).toHaveLength(1)
})

test("an unavailable or stalled TUI does not block the user's message", async () => {
  const failed = fixture(async () => { throw new Error("disconnected") })
  await failed["chat.message"]!({ sessionID: "ses_root" }, output)
  let signal: AbortSignal | undefined
  const stalled = fixture(async (input) => {
    signal = input?.signal ?? undefined
    return new Promise(() => {})
  }, 5)
  await stalled["chat.message"]!({ sessionID: "ses_root" }, output)
  expect(signal?.aborted).toBe(true)
})

test("only exact namespaced interaction commands yield a session identity", () => {
  expect(interactionSession(interactionCommand("ses_root"))).toBe("ses_root")
  for (const command of ["prompt.submit", "session-tracker.user-message:", "session-tracker.user-message:ses_a\nses_b"]) {
    expect(interactionSession(command)).toBeUndefined()
  }
})
