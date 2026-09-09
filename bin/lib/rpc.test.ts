import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { getEventListeners, once } from "node:events"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type Server, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  DaemonUnavailableError,
  hasExactPagingV1Capability,
  PagingClientError,
  requestVariableCollection,
  type ReconcilerRpcClient,
  resolveReconcilerSocket,
  RPC_DEADLINE_MS,
  RpcResponseError,
  RpcTimeoutError,
  type RpcSessionRow,
  UnixReconcilerRpcClient,
  type UnixReconcilerRpcOptions,
} from "./rpc"

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })))
})

async function temporarySocket(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "session-tracker-rpc-"))
  temporaryDirectories.push(directory)
  return join(directory, "reconciler.sock")
}

async function listen(server: Server, socketPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(socketPath, () => {
      server.off("error", reject)
      resolve()
    })
  })
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve())
  })
}

function row(overrides: Partial<RpcSessionRow> = {}): RpcSessionRow {
  return {
    session_id: "ses_rpc",
    project: "/project",
    cwd: "/project",
    title: "RPC session",
    branch: "main",
    cost: 3.5,
    status: "open",
    priority: 2,
    profile: "personal",
    created_at_unix_ms: 1_704_067_200_000,
    updated_at_unix_ms: 1_704_067_201_000,
    effective_state: "idle",
    workspace: 3,
    ...overrides,
  }
}

interface TestRequest {
  v: number
  kind: string
  request_id: string
  op: string
  args: Record<string, unknown>
  allow_source_pending?: boolean
  allow_stale_activity?: boolean
}

interface TestReply {
  ok: boolean
  data: unknown
  error?: { code: string; message?: string }
  request_id?: string
}

async function withDaemon(
  replyFor: (request: TestRequest) => TestReply | undefined,
  run: (client: UnixReconcilerRpcClient, requests: TestRequest[], sockets: Set<Socket>) => Promise<void>,
  options: Omit<UnixReconcilerRpcOptions, "socketPath"> = {},
): Promise<void> {
  const socketPath = await temporarySocket()
  const requests: TestRequest[] = []
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.once("close", () => sockets.delete(socket))
    socket.once("data", (line) => {
      const request = JSON.parse(line.toString()) as TestRequest
      requests.push(request)
      const reply = replyFor(request)
      if (reply) socket.end(`${JSON.stringify({ v: 1, kind: "reply", request_id: request.request_id, ...reply })}\n`)
    })
  })
  await listen(server, socketPath)
  try {
    await run(new UnixReconcilerRpcClient({ socketPath, ...options }), requests, sockets)
  } finally {
    for (const socket of sockets) socket.destroy()
    await close(server)
  }
}

describe("source projection transport", () => {
  const ticket = "550e8400-e29b-41d4-a716-446655440000"
  const pending = { ok: false, data: { ticket }, error: { code: "SOURCE_PROJECTION_PENDING" } }
  const paging = {
    operations: ["list_page", "match_prefix_page", "list_priority_page", "restore_candidates_page", "active_kitty_targets_page"],
    default_limit: 100, max_limit: 250, max_reply_bytes: 65_536,
  }

  test.each([true, false])("SWR takes precedence with only the stale flag on the wire (precise capability %p)", async (precise) => {
    const loading: boolean[] = []
    const result = [row({ last_activity_at_unix_ms: 123_456 })]
    await withDaemon(
      (request) => ({ ok: true, data: request.op === "status"
        ? { capabilities: { source_activity_swr_v1: true, source_projection_v1: precise } }
        : result }),
      async (client, requests) => {
        expect(await requestVariableCollection<RpcSessionRow>(client, "list", { project: null })).toEqual(result)
        expect(requests).toEqual([
          { v: 1, kind: "request", request_id: expect.any(String), op: "status", args: {} },
          { v: 1, kind: "request", request_id: expect.any(String), op: "list", args: { project: null }, allow_stale_activity: true },
        ])
        expect(loading).toEqual([])
      },
      { onProjectionPending: (active) => loading.push(active), now: () => { throw new Error("SWR must not start a preparation budget") } },
    )
  })

  test.each(["list", "list_priority", "match_prefix", "restore_candidates", "active_kitty_targets"] as const)("SWR negotiation flags only eligible %s starts, unpaged or paged", async (operation) => {
    for (const paged of [false, true]) {
      await withDaemon(
        (request) => request.op === "status"
          ? { ok: true, data: { capabilities: { source_activity_swr_v1: true, source_projection_v1: true, ...(paged ? { paging_v1: paging } : {}) } } }
          : { ok: true, data: paged ? { items: [row()], next_cursor: request.args.cursor === null ? "next" : null, total: 2 } : [row()] },
        async (client, requests) => {
          expect(await requestVariableCollection(client, operation, {})).toEqual(paged ? [row(), row()] : [row()])
          const op = paged ? `${operation}_page` : operation
          const eligible = ["list", "list_priority", "match_prefix"].includes(operation)
          expect(requests.map(({ op, allow_stale_activity }) => [op, allow_stale_activity])).toEqual([
            ["status", undefined], [op, eligible ? true : undefined], ...(paged ? [[op, undefined]] : []),
          ])
          for (const request of requests) expect(request).not.toHaveProperty("allow_source_pending")
        },
      )
    }
  })

  test.each([undefined, false, null, 0, 1, "true", {}, []].map((advertised) => ({ advertised })))("unadvertised or malformed SWR preserves precise and legacy fallback (%j)", async ({ advertised }) => {
    for (const precise of [true, false]) {
      const loading: boolean[] = []
      await withDaemon(
        (request) => request.op === "status"
          ? { ok: true, data: { capabilities: { source_activity_swr_v1: advertised, source_projection_v1: precise } } }
          : request.op === "list" && precise ? pending : { ok: true, data: [row()] },
        async (client, requests) => {
          expect(await requestVariableCollection(client, "list", {})).toEqual([row()])
          expect(requests.map(({ op, allow_source_pending }) => [op, allow_source_pending])).toEqual([
            ["status", undefined], ["list", precise ? true : undefined], ...(precise ? [["projection_result", undefined]] : []),
          ])
          for (const request of requests) expect(request).not.toHaveProperty("allow_stale_activity")
          expect(loading).toEqual(precise ? [true, false] : [])
        },
        { pollIntervalMs: 0, onProjectionPending: (active) => loading.push(active) },
      )
    }
  })

  test("SWR retains the single-exchange timeout without preparation, loading or replay", async () => {
    const loading: boolean[] = []
    await withDaemon(
      (request) => request.op === "status" ? { ok: true, data: { capabilities: { source_activity_swr_v1: true } } } : undefined,
      async (client, requests) => {
        await expect(requestVariableCollection(client, "list", {}))
          .rejects.toMatchObject({ name: "RpcTimeoutError", message: "reconciler request timed out" })
        expect(requests.map(({ op }) => op)).toEqual(["status", "list"])
        expect(loading).toEqual([])
        expect(RPC_DEADLINE_MS).toBe(2_000)
      },
      { deadlineMs: 25, onProjectionPending: (active) => loading.push(active), now: () => { throw new Error("unexpected preparation budget") } },
    )
  })

  test.each(["negotiated", "direct"])("unexpected pending on %s SWR fails clearly without polling or replay", async (mode) => {
    const loading: boolean[] = []
    await withDaemon(
      (request) => request.op === "status"
        ? { ok: true, data: { capabilities: { source_activity_swr_v1: true, source_projection_v1: true } } }
        : { ...pending, error: { code: "SOURCE_PROJECTION_PENDING", message: "preparing history" } },
      async (client, requests) => {
        const result = mode === "negotiated" ? requestVariableCollection(client, "list", {})
          : client.request("list", {}, { allowStaleActivity: true, allowSourcePending: true })
        await expect(result).rejects.toMatchObject({
          name: "RpcResponseError", code: "SOURCE_PROJECTION_PENDING",
          message: "reconciler returned pending activity for a stale-activity request",
        })
        expect(requests.map(({ op }) => op)).toEqual(mode === "negotiated" ? ["status", "list"] : ["list"])
        expect(loading).toEqual([])
      },
      { onProjectionPending: (active) => loading.push(active) },
    )
  })

  test.each([undefined, false, 1, "true", true])("negotiates source projection only for strict true on the existing status request (%p)", async (advertised) => {
    await withDaemon(
      (request) => ({ ok: true, data: request.op === "status" ? { capabilities: { source_projection_v1: advertised } } : [row()] }),
      async (client, requests) => {
        expect(await requestVariableCollection(client, "list", { project: null })).toEqual([row()])
        expect(requests.map(({ op, allow_source_pending }) => [op, allow_source_pending])).toEqual([
          ["status", undefined], ["list", advertised === true ? true : undefined],
        ])
        if (advertised !== true) expect(requests[1]).not.toHaveProperty("allow_source_pending")
      },
    )
  })

  test.each(["precise", "swr"])("serializes %s opt-in only for eligible starts and leaves other envelopes unchanged", async (mode) => {
    const options = { allowSourcePending: true, allowStaleActivity: mode === "swr" }
    const flag = mode === "swr" ? "allow_stale_activity" : "allow_source_pending"
    await withDaemon(() => ({ ok: true, data: [] }), async (client, requests) => {
      for (const op of ["list", "list_priority", "match_prefix"]) {
        await client.request(op, {}, { ...options })
        expect(requests.at(-1)?.[flag]).toBe(true)
        for (const cursor of [undefined, null, "next"]) {
          await client.request(`${op}_page`, { cursor }, { ...options })
          if (cursor == null) expect(requests.at(-1)?.[flag]).toBe(true)
          else expect(requests.at(-1)).not.toHaveProperty(flag)
        }
      }
      for (const op of ["status", "session_detail", "set_status", "prepare_launch", "restore_candidates", "restore_candidates_page", "active_kitty_targets", "active_kitty_targets_page", "projection_result"]) {
        await client.request(op, { session_id: "ses_rpc" }, { ...options })
        expect(requests.at(-1)).toEqual({
          v: 1, kind: "request", request_id: expect.any(String), op, args: { session_id: "ses_rpc" },
        })
      }
      expect(requests).toHaveLength(21)
      expect(requests.filter(({ op }) => op === "status")).toHaveLength(1)
      for (const request of requests) expect(request).not.toHaveProperty(mode === "swr" ? "allow_source_pending" : "allow_stale_activity")
    })
  })

  test.each(["list", "list_priority", "match_prefix", "restore_candidates", "active_kitty_targets"] as const)("negotiated %s pages opt in only eligible first pages", async (operation) => {
    await withDaemon(
      (request) => request.op === "status"
        ? { ok: true, data: { capabilities: { source_projection_v1: true, paging_v1: paging } } }
        : { ok: true, data: { items: [row()], next_cursor: request.args.cursor === null ? "next" : null, total: 2 } },
      async (client, requests) => {
        expect(await requestVariableCollection(client, operation, {})).toEqual([row(), row()])
        expect(requests.map(({ op, allow_source_pending }) => [op, allow_source_pending])).toEqual([
          ["status", undefined],
          [`${operation}_page`, ["list", "list_priority", "match_prefix"].includes(operation) ? true : undefined],
          [`${operation}_page`, undefined],
        ])
      },
    )
  })

  test.each([
    { op: "list", args: {}, allow: false },
    { op: "set_status", args: {}, allow: true },
    { op: "prepare_launch", args: {}, allow: true },
    { op: "restore_candidates", args: {}, allow: true },
    { op: "list_page", args: { cursor: "next" }, allow: true },
  ])("unexpected pending never polls or replays a non-opted-in operation (%j)", async ({ op, args, allow }) => {
    const loading: boolean[] = []
    await withDaemon(() => pending, async (client, requests) => {
      await expect(client.request(op, args, { allowSourcePending: allow }))
        .rejects.toMatchObject({ code: "SOURCE_PROJECTION_PENDING" })
      expect(requests).toHaveLength(1)
      expect(requests[0]).not.toHaveProperty("allow_source_pending")
      expect(loading).toEqual([])
    }, { onProjectionPending: (active) => loading.push(active) })
  })

  test.each([
    null, {}, { ticket: null }, { ticket: "invalid" },
    { ticket: ticket.replace("41d4", "11d4") }, { ticket: ticket.replace("a716", "7716") },
  ])("rejects malformed pending tickets before polling (%j)", async (data) => {
    const loading: boolean[] = []
    await withDaemon(() => ({ ...pending, data }), async (client, requests) => {
      await expect(client.request("list", {}, { allowSourcePending: true })).rejects.toMatchObject({ code: "INVALID_MESSAGE" })
      expect(requests).toHaveLength(1)
      expect(loading).toEqual([])
    }, { onProjectionPending: (active) => loading.push(active) })
  })

  test.each<{ reply: TestReply; code: string; message?: string }>([
    { reply: { ok: false, data: {}, error: { code: "TITLE_SOURCE_UNAVAILABLE", message: "source failed" } }, code: "TITLE_SOURCE_UNAVAILABLE", message: "source failed" },
    { reply: { ok: false, data: {}, error: { code: "SOURCE_PROJECTION_EXPIRED" } }, code: "SOURCE_PROJECTION_EXPIRED", message: "saved activity preparation expired; retry" },
    { reply: { ...pending, data: { ticket: "550e8400-e29b-41d4-a716-446655440001" } }, code: "INVALID_MESSAGE" },
    { reply: { ...pending, data: {} }, code: "INVALID_MESSAGE" },
    { reply: { ok: true, data: [], request_id: "wrong-poll-id" }, code: "INVALID_MESSAGE" },
    { reply: { ok: true, data: "x".repeat(65_536) }, code: "INVALID_MESSAGE" },
  ])("failed polling preserves the error and clears loading without replay ($code)", async ({ reply, code, ...expected }) => {
    const loading: boolean[] = []
    await withDaemon((request) => request.op === "list" ? pending : reply, async (client, requests) => {
      await expect(client.request("list", {}, { allowSourcePending: true }))
        .rejects.toMatchObject({ name: "RpcResponseError", code, ...expected })
      expect(requests.map(({ op }) => op)).toEqual(["list", "projection_result"])
      expect(loading).toEqual([true, false])
    }, { pollIntervalMs: 0, onProjectionPending: (active) => loading.push(active) })
  })

  test.each(["exchange", "preparation"])("withheld poll replies retain the distinct %s deadline error", async (bound) => {
    const loading: boolean[] = []
    const controller = new AbortController()
    await withDaemon((request) => request.op === "list" ? pending : undefined, async (client, requests) => {
      await expect(client.request("list", {}, { allowSourcePending: true, preparationDeadline: bound === "preparation" ? 15 : undefined }))
        .rejects.toMatchObject({ name: bound === "exchange" ? "RpcTimeoutError" : "SourceProjectionLoadingError" })
      expect(requests.map(({ op }) => op)).toEqual(["list", "projection_result"])
      expect(loading).toEqual([true, false])
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
    }, { signal: controller.signal, now: () => 0, pollIntervalMs: 0, deadlineMs: 25, onProjectionPending: (active) => loading.push(active) })
  })

  test.each(["before request", "during initial reply"])("abort %s does not poll or create loading state", async (when) => {
    const controller = new AbortController()
    const loading: boolean[] = []
    if (when === "before request") controller.abort()
    await withDaemon(() => { controller.abort(); return undefined }, async (client, requests) => {
      await expect(requestVariableCollection(client, "list", {})).rejects.toMatchObject({ name: "AbortError" })
      expect(requests.map(({ op }) => op)).toEqual(when === "before request" ? [] : ["status"])
      expect(loading).toEqual([])
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
    }, { signal: controller.signal, deadlineMs: 25, onProjectionPending: (active) => loading.push(active) })
  })

  test("default pending callbacks never write console output", async () => {
    const spies = (["log", "error", "warn"] as const).map((method) => spyOn(console, method).mockImplementation(() => {}))
    try {
      await withDaemon((request) => request.op === "list" ? pending : { ok: true, data: [] }, async (client) => {
        await client.request("list", {}, { allowSourcePending: true })
        for (const spy of spies) expect(spy).not.toHaveBeenCalled()
      }, { pollIntervalMs: 0 })
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  })

  test("submits once and polls a stable ticket until the unchanged payload completes", async () => {
    const loading: boolean[] = []
    let polls = 0
    const result = [row({ last_activity_at_unix_ms: 123_456 })]
    await withDaemon(
      (request) => request.op === "list" || ++polls < 3 ? pending : { ok: true, data: result },
      async (client, requests) => {
        expect(await client.request<RpcSessionRow[]>("list", { project: null }, { allowSourcePending: true })).toEqual(result)
        expect(requests.map(({ op }) => op)).toEqual(["list", "projection_result", "projection_result", "projection_result"])
        expect(new Set(requests.map(({ request_id }) => request_id)).size).toBe(4)
        expect(requests[0].allow_source_pending).toBe(true)
        for (const request of requests.slice(1)) {
          expect(request.args).toEqual({ ticket })
          expect(request).not.toHaveProperty("allow_source_pending")
        }
        expect(loading).toEqual([true, false])
      },
      { pollIntervalMs: 0, onProjectionPending: (active) => loading.push(active) },
    )
  })

  test("exhausts one 30-second monotonic preparation budget without replay", async () => {
    let now = 1_000
    let polls = 0
    const loading: boolean[] = []
    await withDaemon(
      (request) => {
        if (request.op === "list") return pending
        now += 15_000
        return ++polls < 3 ? pending : { ok: true, data: [] }
      },
      async (client, requests) => {
        await expect(client.request("list", {}, { allowSourcePending: true }))
          .rejects.toMatchObject({ name: "SourceProjectionLoadingError", message: "saved activity is still loading; retry" })
        expect(requests.map(({ op }) => op)).toEqual(["list", "projection_result", "projection_result"])
        expect(loading).toEqual([true, false])
      },
      { now: () => now, pollIntervalMs: 0, onProjectionPending: (active) => loading.push(active) },
    )
  })

  test("the bounded snapshot retry does not reset the collection preparation budget", async () => {
    let now = 0
    let starts = 0
    await withDaemon(
      (request) => {
        if (request.op === "status") return { ok: true, data: { capabilities: { source_projection_v1: true, paging_v1: paging } } }
        if (request.op === "list_page") {
          if (request.args.cursor !== null) return { ok: false, data: {}, error: { code: "snapshot-expired" } }
          starts++
          return { ...pending, data: { ticket: starts === 1 ? ticket : "550e8400-e29b-41d4-a716-446655440001" } }
        }
        now += starts === 1 ? 20_000 : 10_000
        return { ok: true, data: { items: [row()], next_cursor: starts === 1 ? "next" : null, total: starts === 1 ? 2 : 1 } }
      },
      async (client, requests) => {
        await expect(requestVariableCollection(client, "list", {}))
          .rejects.toMatchObject({ message: "saved activity is still loading; retry" })
        expect(requests.map(({ op }) => op)).toEqual(["status", "list_page", "projection_result", "list_page", "list_page", "projection_result"])
        expect(requests[3]).not.toHaveProperty("allow_source_pending")
      },
      { now: () => now, pollIntervalMs: 0 },
    )
  })

  test("abort during a poll reply closes the socket and clears loading and listeners", async () => {
    const controller = new AbortController()
    const loading: boolean[] = []
    await withDaemon(
      (request) => {
        if (request.op === "list") return pending
        controller.abort()
        return undefined
      },
      async (client, requests, sockets) => {
        await expect(client.request("list", {}, { allowSourcePending: true })).rejects.toMatchObject({ name: "AbortError" })
        await Promise.all([...sockets].map((socket) => once(socket, "close")))
        expect(sockets.size).toBe(0)
        expect(requests.map(({ op }) => op)).toEqual(["list", "projection_result"])
        expect(loading).toEqual([true, false])
        expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
      },
      { signal: controller.signal, deadlineMs: 25, pollIntervalMs: 0, onProjectionPending: (active) => loading.push(active) },
    )
  })

  test("the preparation budget bounds the default polling delay without sending an early poll", async () => {
    await withDaemon(
      (request) => request.op === "list" ? pending : { ok: true, data: [] },
      async (client, requests) => {
        await expect(client.request("list", {}, { allowSourcePending: true, preparationDeadline: 15 }))
          .rejects.toMatchObject({ name: "SourceProjectionLoadingError" })
        expect(requests.map(({ op }) => op)).toEqual(["list"])
      },
      { now: () => 0 },
    )
  })

  test("abort during a poll delay clears its listener and loading without polling", async () => {
    const controller = new AbortController()
    const loading: boolean[] = []
    let listenersDuringWait = 0
    await withDaemon(
      (request) => request.op === "list" ? pending : { ok: true, data: [] },
      async (client, requests) => {
        await expect(client.request("list", {}, { allowSourcePending: true })).rejects.toMatchObject({ name: "AbortError" })
        expect(requests.map(({ op }) => op)).toEqual(["list"])
        expect(loading).toEqual([true, false])
        expect(listenersDuringWait).toBe(1)
        expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
      },
      {
        signal: controller.signal, pollIntervalMs: 100,
        onProjectionPending: (active) => {
          loading.push(active)
          if (active) setTimeout(() => {
            listenersDuringWait = getEventListeners(controller.signal, "abort").length
            controller.abort()
          }, 0)
        },
      },
    )
  })
})

describe("UnixReconcilerRpcClient", () => {
  test("reports a request timeout when a connected daemon withholds its reply", async () => {
    expect(RPC_DEADLINE_MS).toBe(2_000)
    const socketPath = await temporarySocket()
    const requests: string[] = []
    const server = createServer((socket) => {
      socket.once("data", (line) => requests.push(JSON.parse(line.toString()).op))
    })
    await listen(server, socketPath)

    try {
      const client = new UnixReconcilerRpcClient({ socketPath, deadlineMs: 25 })
      try {
        await client.request("list", { project: null })
        throw new Error("request unexpectedly succeeded")
      } catch (error) {
        expect(error).toBeInstanceOf(RpcTimeoutError)
        expect(error).toBeInstanceOf(DaemonUnavailableError)
        expect((error as Error).message).toBe("reconciler request timed out")
      }
      expect(requests).toEqual(["list"])
    } finally {
      await close(server)
    }
  })

  test("sends a v1 list request to a fake daemon and returns its complete row DTO", async () => {
    const socketPath = await temporarySocket()
    const requests: Array<Record<string, unknown>> = []
    const server = createServer((socket) => {
      socket.setEncoding("utf8")
      socket.once("data", (line: string) => {
        const request = JSON.parse(line) as Record<string, unknown>
        requests.push(request)
        socket.end(`${JSON.stringify({ v: 1, kind: "reply", request_id: request.request_id, ok: true, data: [row()] })}\n`)
      })
    })
    await listen(server, socketPath)

    try {
      const client = new UnixReconcilerRpcClient({ socketPath, requestId: () => "550e8400-e29b-41d4-a716-446655440000" })
      const rows = await client.request<RpcSessionRow[]>("list", { project: null })

      expect(requests).toEqual([{
        v: 1,
        kind: "request",
        request_id: "550e8400-e29b-41d4-a716-446655440000",
        op: "list",
        args: { project: null },
      }])
      expect(rows).toEqual([row()])
    } finally {
      await close(server)
    }
  })

  test.each(["absent", "refused"])("maps %s daemon sockets to the explicit unavailable error without a fallback", async (kind) => {
    const socketPath = await temporarySocket()
    if (kind === "refused") await writeFile(socketPath, "")
    const client = new UnixReconcilerRpcClient({ socketPath, deadlineMs: 250 })

    try {
      await client.request("list", { project: null })
      throw new Error("request unexpectedly succeeded")
    } catch (error) {
      expect(error).toBeInstanceOf(DaemonUnavailableError)
      expect((error as Error).message).toBe("reconciler daemon unavailable")
    }
  })

  test("keeps premature connection closure distinct from a request timeout", async () => {
    const socketPath = await temporarySocket()
    const server = createServer((socket) => {
      socket.once("data", () => socket.end())
    })
    await listen(server, socketPath)

    try {
      const client = new UnixReconcilerRpcClient({ socketPath, deadlineMs: 250 })
      try {
        await client.request("list", { project: null })
        throw new Error("request unexpectedly succeeded")
      } catch (error) {
        expect(error).toBeInstanceOf(DaemonUnavailableError)
        expect((error as Error).message).toBe("reconciler daemon unavailable")
      }
    } finally {
      await close(server)
    }
  })

  test("uses the explicit runtime directory before the XDG runtime fallback", () => {
    expect(resolveReconcilerSocket({
      SESSION_RECONCILER_RUNTIME_DIR: "/runtime/explicit",
      XDG_RUNTIME_DIR: "/runtime/xdg",
    })).toBe("/runtime/explicit/reconciler.sock")
    expect(resolveReconcilerSocket({ XDG_RUNTIME_DIR: "/runtime/xdg" }))
      .toBe("/runtime/xdg/opencode-session-reconciler/reconciler.sock")
  })
})

describe("paging_v1 capability validation", () => {
  test("accepts only the exact advertised paging capability contract", () => {
    expect(hasExactPagingV1Capability({
      capabilities: {
        paging_v1: {
          operations: [
            "list_page",
            "match_prefix_page",
            "list_priority_page",
            "restore_candidates_page",
            "active_kitty_targets_page",
          ],
          default_limit: 100,
          max_limit: 250,
          max_reply_bytes: 65_536,
        },
      },
    })).toBe(true)
  })

  test("rejects absent, reordered, and extended paging capability metadata", () => {
    expect(hasExactPagingV1Capability({ capabilities: {} })).toBe(false)
    expect(hasExactPagingV1Capability({
      capabilities: {
        paging_v1: {
          operations: [
            "match_prefix_page",
            "list_page",
            "list_priority_page",
            "restore_candidates_page",
            "active_kitty_targets_page",
          ],
          default_limit: 100,
          max_limit: 250,
          max_reply_bytes: 65_536,
        },
      },
    })).toBe(false)
    expect(hasExactPagingV1Capability({
      capabilities: {
        paging_v1: {
          operations: [
            "list_page",
            "match_prefix_page",
            "list_priority_page",
            "restore_candidates_page",
            "active_kitty_targets_page",
          ],
          default_limit: 100,
          max_limit: 250,
          max_reply_bytes: 65_536,
          future_extension: true,
        },
      },
    })).toBe(false)
  })
})

describe("paged variable collections", () => {
  test("validates status then aggregates ordered list pages with the original filter and row cost", async () => {
    const socketPath = await temporarySocket()
    const requests: Array<{ op: string; args: Record<string, unknown> }> = []
    const server = createServer((socket) => {
      socket.setEncoding("utf8")
      socket.once("data", (line: string) => {
        const request = JSON.parse(line) as { request_id: string; op: string; args: Record<string, unknown> }
        requests.push({ op: request.op, args: request.args })
        const data = request.op === "status"
          ? {
              capabilities: {
                paging_v1: {
                  operations: [
                    "list_page",
                    "match_prefix_page",
                    "list_priority_page",
                    "restore_candidates_page",
                    "active_kitty_targets_page",
                  ],
                  default_limit: 100,
                  max_limit: 250,
                  max_reply_bytes: 65_536,
                },
              },
            }
          : request.args.cursor === null
            ? { items: [row({ session_id: "ses_first", cost: 1.25 }), row({ session_id: "ses_second", cost: 2.5 })], next_cursor: "cursor-2", total: 3 }
            : { items: [row({ session_id: "ses_third", cost: 3.75 })], next_cursor: null, total: 3 }
        socket.end(`${JSON.stringify({ v: 1, kind: "reply", request_id: request.request_id, ok: true, data })}\n`)
      })
    })
    await listen(server, socketPath)

    try {
      const client = new UnixReconcilerRpcClient({ socketPath })
      const rows = await requestVariableCollection<RpcSessionRow>(client, "list", { project: "/project" })

      expect(rows.map((entry) => entry.session_id)).toEqual(["ses_first", "ses_second", "ses_third"])
      expect(rows.map((entry) => entry.cost)).toEqual([1.25, 2.5, 3.75])
      expect(requests).toEqual([
        { op: "status", args: {} },
        { op: "list_page", args: { project: "/project", cursor: null, limit: 250 } },
        { op: "list_page", args: { project: "/project", cursor: "cursor-2", limit: 250 } },
      ])
    } finally {
      await close(server)
    }
  })

  test("pages every variable operation through immutable 8,612-row Unix snapshots despite concurrent mutation", async () => {
    const socketPath = await temporarySocket()
    const collections = new Map<string, Array<{ id: string; cost: number }>>([
      ["list", Array.from({ length: 8_612 }, (_, index) => ({ id: `list-${index}`, cost: index + 0.5 }))],
      ["match_prefix", Array.from({ length: 8_612 }, (_, index) => ({ id: `match-${index}`, cost: index + 0.5 }))],
      ["list_priority", Array.from({ length: 8_612 }, (_, index) => ({ id: `priority-${index}`, cost: index + 0.5 }))],
      ["restore_candidates", Array.from({ length: 8_612 }, (_, index) => ({ id: `restore-${index}`, cost: index + 0.5 }))],
      ["active_kitty_targets", Array.from({ length: 8_612 }, (_, index) => ({ id: `kitty-${index}`, cost: index + 0.5 }))],
    ])
    const pageOperations = [
      ["list", "list_page", { project: "/project" }],
      ["match_prefix", "match_prefix_page", { prefix: "ses_" }],
      ["list_priority", "list_priority_page", { project: null, cwd: null }],
      ["restore_candidates", "restore_candidates_page", {}],
      ["active_kitty_targets", "active_kitty_targets_page", {}],
    ] as const
    const snapshots = new Map<string, Array<{ id: string; cost: number }>>()
    const pageRequests: Array<{ op: string; args: Record<string, unknown> }> = []
    let nextSnapshot = 0
    const server = createServer((socket) => {
      socket.setEncoding("utf8")
      socket.once("data", (line: string) => {
        const request = JSON.parse(line) as { request_id: string; op: string; args: Record<string, unknown> }
        if (request.op === "status") {
          socket.end(`${JSON.stringify({
            v: 1,
            kind: "reply",
            request_id: request.request_id,
            ok: true,
            data: {
              capabilities: {
                paging_v1: {
                  operations: ["list_page", "match_prefix_page", "list_priority_page", "restore_candidates_page", "active_kitty_targets_page"],
                  default_limit: 100,
                  max_limit: 250,
                  max_reply_bytes: 65_536,
                },
              },
            },
          })}\n`)
          return
        }
        const mapping = pageOperations.find(([, page]) => page === request.op)
        if (!mapping) throw new Error(`unexpected operation: ${request.op}`)
        pageRequests.push({ op: request.op, args: request.args })
        const [legacy] = mapping
        const cursor = request.args.cursor
        let snapshotId: string
        let offset: number
        if (cursor === null) {
          snapshotId = `${legacy}-${nextSnapshot++}`
          snapshots.set(snapshotId, [...collections.get(legacy)!])
          collections.set(legacy, [{ id: `${legacy}-mutated`, cost: -1 }])
          offset = 0
        } else {
          const [id, encodedOffset] = String(cursor).split(":")
          snapshotId = id
          offset = Number(encodedOffset)
        }
        const snapshot = snapshots.get(snapshotId)!
        const limit = Number(request.args.limit)
        const items = snapshot.slice(offset, offset + limit)
        const nextOffset = offset + items.length
        const data = {
          items,
          next_cursor: nextOffset < snapshot.length ? `${snapshotId}:${nextOffset}` : null,
          total: snapshot.length,
        }
        socket.end(`${JSON.stringify({ v: 1, kind: "reply", request_id: request.request_id, ok: true, data })}\n`)
      })
    })
    await listen(server, socketPath)

    try {
      const client = new UnixReconcilerRpcClient({ socketPath })
      for (const [operation, pageOperation, filters] of pageOperations) {
        const prefix = operation === "match_prefix"
          ? "match"
          : operation === "list_priority"
            ? "priority"
            : operation === "active_kitty_targets"
              ? "kitty"
              : operation === "restore_candidates"
                ? "restore"
                : "list"
        const initialIds = Array.from({ length: 8_612 }, (_, index) => `${prefix}-${index}`)
        const result = await requestVariableCollection<{ id: string; cost: number }>(client, operation, filters)
        expect(result).toHaveLength(8_612)
        expect(result.map((entry) => entry.id)).toEqual(initialIds)
        expect(result[0]!.cost).toBe(0.5)
        expect(result.at(-1)!.cost).toBe(8_611.5)
        const operationRequests = pageRequests.filter((request) => request.op === pageOperation)
        expect(operationRequests).toHaveLength(35)
        for (const request of operationRequests) {
          expect(request.args).toMatchObject({ ...filters, limit: 250 })
        }
      }
    } finally {
      await close(server)
    }
  })

  test("restarts one expired snapshot from page one and never combines its rows with the replacement", async () => {
    const socketPath = await temporarySocket()
    const calls: Array<{ operation: string; args: Record<string, unknown> }> = []
    let pageCalls = 0
    const server = createServer((socket) => {
      socket.setEncoding("utf8")
      socket.once("data", (line: string) => {
        const request = JSON.parse(line) as { request_id: string; op: string; args: Record<string, unknown> }
        calls.push({ operation: request.op, args: request.args })
        if (request.op === "status") {
          socket.end(`${JSON.stringify({
            v: 1,
            kind: "reply",
            request_id: request.request_id,
            ok: true,
            data: { capabilities: { paging_v1: { operations: ["list_page", "match_prefix_page", "list_priority_page", "restore_candidates_page", "active_kitty_targets_page"], default_limit: 100, max_limit: 250, max_reply_bytes: 65_536 } } },
          })}\n`)
          return
        }
        pageCalls += 1
        if (pageCalls === 2) {
          socket.end(`${JSON.stringify({ v: 1, kind: "reply", request_id: request.request_id, ok: false, data: {}, error: { code: "snapshot-expired", message: "snapshot expired" } })}\n`)
          return
        }
        const data = pageCalls === 1
          ? { items: [row({ session_id: "ses_stale" })], next_cursor: "expired", total: 2 }
          : { items: [row({ session_id: "ses_fresh" })], next_cursor: null, total: 1 }
        socket.end(`${JSON.stringify({ v: 1, kind: "reply", request_id: request.request_id, ok: true, data })}\n`)
      })
    })
    await listen(server, socketPath)

    try {
      const rows = await requestVariableCollection<RpcSessionRow>(new UnixReconcilerRpcClient({ socketPath }), "list", { project: null })

      expect(rows.map((entry) => entry.session_id)).toEqual(["ses_fresh"])
      expect(calls).toEqual([
        { operation: "status", args: {} },
        { operation: "list_page", args: { project: null, cursor: null, limit: 250 } },
        { operation: "list_page", args: { project: null, cursor: "expired", limit: 250 } },
        { operation: "list_page", args: { project: null, cursor: null, limit: 250 } },
      ])
    } finally {
      await close(server)
    }
  })

  test("stops immediately on invalid cursors and malformed non-advancing page metadata", async () => {
    const invalidCursorCalls: string[] = []
    const invalidCursorClient: ReconcilerRpcClient = {
      request: async <T>(operation: string) => {
        invalidCursorCalls.push(operation)
        if (operation === "status") return {
          capabilities: {
            paging_v1: {
              operations: ["list_page", "match_prefix_page", "list_priority_page", "restore_candidates_page", "active_kitty_targets_page"],
              default_limit: 100,
              max_limit: 250,
              max_reply_bytes: 65_536,
            },
          },
        } as T
        throw new RpcResponseError("invalid-cursor", "cursor did not match the snapshot")
      },
    }
    try {
      await requestVariableCollection(invalidCursorClient, "list", { project: null })
      throw new Error("invalid cursor unexpectedly succeeded")
    } catch (error) {
      expect(error).toBeInstanceOf(PagingClientError)
      expect((error as PagingClientError).code).toBe("invalid-cursor")
      expect((error as Error).message).toContain("retry the command")
    }
    expect(invalidCursorCalls).toEqual(["status", "list_page"])

    const loopingClient: ReconcilerRpcClient = {
      request: async <T>(operation: string, args: Record<string, unknown>) => {
        if (operation === "status") return {
          capabilities: {
            paging_v1: {
              operations: ["list_page", "match_prefix_page", "list_priority_page", "restore_candidates_page", "active_kitty_targets_page"],
              default_limit: 100,
              max_limit: 250,
              max_reply_bytes: 65_536,
            },
          },
        } as T
        return {
          items: [row({ session_id: String(args.cursor ?? "first") })],
          next_cursor: "repeated",
          total: 3,
        } as T
      },
    }
    await expect(requestVariableCollection(loopingClient, "list", { project: null }))
      .rejects.toMatchObject({ code: "invalid-page" })

    let mismatchedTotalPage = 0
    const mismatchedTotalClient: ReconcilerRpcClient = {
      request: async <T>(operation: string) => {
        if (operation === "status") return {
          capabilities: {
            paging_v1: {
              operations: ["list_page", "match_prefix_page", "list_priority_page", "restore_candidates_page", "active_kitty_targets_page"],
              default_limit: 100,
              max_limit: 250,
              max_reply_bytes: 65_536,
            },
          },
        } as T
        mismatchedTotalPage += 1
        return mismatchedTotalPage === 1
          ? { items: [row()], next_cursor: "next", total: 2 } as T
          : { items: [row({ session_id: "ses_second" })], next_cursor: null, total: 3 } as T
      },
    }
    await expect(requestVariableCollection(mismatchedTotalClient, "list", { project: null }))
      .rejects.toMatchObject({ code: "invalid-page", message: expect.stringContaining("total changed") })
  })

  test("uses only the fitting legacy collection for absent or mismatched capabilities and surfaces an oversized reply", async () => {
    const fallbackCalls: string[] = []
    const fallbackClient: ReconcilerRpcClient = {
      request: async <T>(operation: string) => {
        fallbackCalls.push(operation)
        if (operation === "status") return { capabilities: {} } as T
        if (operation === "match_prefix") return [row({ session_id: "ses_legacy" })] as T
        throw new Error(`unexpected operation: ${operation}`)
      },
    }

    await expect(requestVariableCollection<RpcSessionRow>(fallbackClient, "match_prefix", { prefix: "ses" }))
      .resolves.toEqual([row({ session_id: "ses_legacy" })])
    expect(fallbackCalls).toEqual(["status", "match_prefix"])

    const oversizedCalls: string[] = []
    const oversizedLegacyClient: ReconcilerRpcClient = {
      request: async <T>(operation: string) => {
        oversizedCalls.push(operation)
        if (operation === "status") return {
          capabilities: {
            paging_v1: {
              operations: ["list_page", "match_prefix_page", "list_priority_page", "restore_candidates_page", "active_kitty_targets_page"],
              default_limit: 100,
              max_limit: 200,
              max_reply_bytes: 65_536,
            },
          },
        } as T
        throw new RpcResponseError("response-too-large", "response exceeds protocol limit")
      },
    }

    await expect(requestVariableCollection(oversizedLegacyClient, "list", { project: null }))
      .rejects.toMatchObject({ code: "response-too-large", message: expect.stringContaining("upgrade the daemon to paging_v1") })
    expect(oversizedCalls).toEqual(["status", "list"])
  })
})
