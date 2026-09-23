import { expect, test } from "bun:test"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import { makeSource, type SourceClient } from "./source"

const session = {
  id: "ses_root", directory: "/project", title: "Root",
  metadata: { anotherPlugin: { enabled: true } },
}

function fakeClient(): SourceClient {
  return {
    session: {
      get: async () => ({ data: session }),
      update: async () => ({ data: session }),
      status: async () => ({ data: {} }),
    },
    permission: { list: async () => ({ data: [] }) },
    question: { list: async () => ({ data: [] }) },
  }
}

function testFetch(handler: (input: RequestInfo | URL) => Promise<Response>): typeof fetch {
  return Object.assign(handler, { preconnect() {} })
}

test("reads the selected session without losing other plugins' metadata", async () => {
  const source = makeSource(fakeClient())
  expect(await source.get("ses_root")).toEqual(session)
})

test("rejects missing, mismatched or malformed sessions instead of fabricating session state", async () => {
  for (const data of [undefined, null, {}, { ...session, id: "ses_other" },
    { ...session, parentID: 12 }, { ...session, metadata: [] },
    { ...session, time: { archived: "yesterday" } }]) {
    const client = fakeClient()
    client.session.get = async () => ({ data })
    await expect(makeSource(client).get("ses_root")).rejects.toThrow("Invalid session response")
  }
  const client = fakeClient()
  client.session.get = async () => ({ data: session, error: { message: "denied" } })
  await expect(makeSource(client).get("ses_root")).rejects.toThrow("OpenCode request failed")
})

test("native SDK reads and updates metadata using its existing transport and directory", async () => {
  const requests: Request[] = []
  let saved: Record<string, unknown> = session
  const client = createOpencodeClient({
    baseUrl: "http://in-process.invalid", directory: "/project with spaces",
    headers: { authorization: "Bearer fixture" },
    fetch: testFetch(async (input) => {
      const request = input instanceof Request ? input : new Request(input)
      requests.push(request)
      if (request.method === "PATCH") {
        const body = await request.json() as { metadata: Record<string, unknown> }
        saved = { ...saved, metadata: body.metadata }
      }
      return Response.json(saved)
    }),
  })
  const source = makeSource(client)
  const before = await source.get("ses_root")
  const metadata = { ...before.metadata, tracker: { terminal: "open" } }
  await source.updateMetadata("ses_root", metadata)
  expect((await source.get("ses_root")).metadata).toEqual(metadata)
  expect(requests.map((request) => request.method)).toEqual(["GET", "PATCH", "GET"])
  for (const request of requests) {
    expect(new URL(request.url).origin).toBe("http://in-process.invalid")
    expect(new URL(request.url).pathname).toBe("/session/ses_root")
    expect(request.headers.get("authorization")).toBe("Bearer fixture")
    const scope = new URL(request.url).searchParams.get("directory")
      ?? decodeURIComponent(request.headers.get("x-opencode-directory") ?? "")
    expect(scope).toBe("/project with spaces")
  }
})

test("native SDK obtains a complete live snapshot without inferring activity from messages", async () => {
  const requested: string[] = []
  const statuses = { ses_root: { type: "retry", attempt: 1, next: 100 }, ses_child: { type: "busy" } } as const
  const permissions = [{ sessionID: "ses_child", id: "per_1" }]
  const questions = [{ sessionID: "ses_root", id: "que_1" }]
  const responses: Record<string, unknown> = { "/session/status": statuses, "/permission": permissions, "/question": questions }
  const client = createOpencodeClient({
    baseUrl: "http://in-process.invalid", directory: "/project",
    fetch: testFetch(async (input) => {
      const request = input instanceof Request ? input : new Request(input)
      const url = new URL(request.url)
      requested.push(url.pathname)
      expect(url.searchParams.get("directory")).toBe("/project")
      return Response.json(responses[url.pathname])
    }),
  })
  expect(await makeSource(client).live()).toEqual({ statuses, permissions, questions })
  expect(requested.sort()).toEqual(["/permission", "/question", "/session/status"])
})

test("malformed or missing live replies reject instead of becoming empty idle snapshots", async () => {
  for (const [target, data] of [
    ["status", undefined], ["status", null], ["status", []],
    ["status", { ses_root: { type: "new-unknown-status" } }],
    ["permission", undefined], ["permission", {}], ["permission", [{ id: "per_1" }]],
    ["question", null], ["question", [{ sessionID: 23 }]],
  ] as const) {
    const client = fakeClient()
    if (target === "status") client.session.status = async () => ({ data })
    else client[target].list = async () => ({ data })
    await expect(makeSource(client).live()).rejects.toThrow("Invalid live")
  }
})

test("all source operations have a deadline and abort the inherited SDK transport", async () => {
  for (const operation of ["get", "updateMetadata", "live"] as const) {
    const signals: AbortSignal[] = []
    const client = createOpencodeClient({
      baseUrl: "http://in-process.invalid",
      fetch: testFetch((input) => {
        const request = input instanceof Request ? input : new Request(input)
        signals.push(request.signal)
        // A broken transport may ignore abort; the adapter must still finish.
        return new Promise<Response>(() => {})
      }),
    })
    const source = makeSource(client, { timeoutMs: 10 })
    const pending = operation === "get" ? source.get("ses_root")
      : operation === "updateMetadata" ? source.updateMetadata("ses_root", {}) : source.live()
    await expect(pending).rejects.toThrow("timed out")
    expect(signals.length).toBe(operation === "live" ? 3 : 1)
    expect(signals.every((signal) => signal.aborted)).toBe(true)
  }
})

test("native HTTP failures reject reads, metadata writes and the whole live snapshot", async () => {
  const client = createOpencodeClient({
    baseUrl: "http://in-process.invalid",
    fetch: testFetch(async () => Response.json({ message: "unavailable" }, { status: 503 })),
  })
  const source = makeSource(client)
  await expect(source.get("ses_root")).rejects.toThrow()
  await expect(source.updateMetadata("ses_root", {})).rejects.toThrow()
  await expect(source.live()).rejects.toThrow()
})
