import type { LiveSnapshot, SessionSource, SourceSession } from "./model"

type Reply = { data?: unknown; error?: unknown }
type RequestOptions = { throwOnError: true; signal: AbortSignal }

export interface SourceClient {
  session: {
    get(parameters: { sessionID: string }, options: RequestOptions): Promise<Reply>
    update(parameters: { sessionID: string; metadata: Record<string, unknown> }, options: RequestOptions): Promise<Reply>
    status(parameters: undefined, options: RequestOptions): Promise<Reply>
  }
  permission: { list(parameters: undefined, options: RequestOptions): Promise<Reply> }
  question: { list(parameters: undefined, options: RequestOptions): Promise<Reply> }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function unwrap(reply: Reply): unknown {
  if (reply.error !== undefined) throw new Error("OpenCode request failed")
  return reply.data
}

function sessionFrom(reply: Reply, sessionID: string): SourceSession {
  const data = unwrap(reply)
  if (!record(data) || data.id !== sessionID
    || typeof data.directory !== "string" || typeof data.title !== "string"
    || (data.parentID !== undefined && typeof data.parentID !== "string")
    || (data.metadata !== undefined && !record(data.metadata))
    || (data.time !== undefined && (!record(data.time)
      || (data.time.archived !== undefined && (typeof data.time.archived !== "number" || !Number.isFinite(data.time.archived)))))) {
    throw new Error("Invalid session response")
  }
  return data as unknown as SourceSession
}

function statusesFrom(reply: Reply): LiveSnapshot["statuses"] {
  const data = unwrap(reply)
  if (!record(data) || !Object.values(data).every((status) => record(status)
    && (status.type === "idle" || status.type === "busy" || status.type === "retry"))) {
    throw new Error("Invalid live status response")
  }
  return data as LiveSnapshot["statuses"]
}

function requestsFrom(reply: Reply): Array<{ sessionID: string }> {
  const data = unwrap(reply)
  if (!Array.isArray(data) || !data.every((request) => record(request)
    && typeof request.sessionID === "string" && request.sessionID.length > 0)) {
    throw new Error("Invalid live pending-request response")
  }
  return data
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 2_000

export function makeSource(client: SourceClient, settings: { timeoutMs?: number } = {}): SessionSource {
  const timeoutMs = settings.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS

  async function bounded<T>(operation: string, run: (options: RequestOptions) => Promise<T>): Promise<T> {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        Promise.resolve().then(() => run({ throwOnError: true, signal: controller.signal })),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error(`OpenCode ${operation} timed out after ${timeoutMs}ms`)
            reject(error)
            controller.abort(error)
          }, timeoutMs)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      controller.abort()
    }
  }

  return {
    get(sessionID) {
      return bounded("session read", async (options) =>
        sessionFrom(await client.session.get({ sessionID }, options), sessionID))
    },
    updateMetadata(sessionID, metadata) {
      return bounded("metadata update", async (options) => {
        sessionFrom(await client.session.update({ sessionID, metadata }, options), sessionID)
      })
    },
    live() {
      return bounded("live snapshot", async (options) => {
        const [statuses, permissions, questions] = await Promise.all([
          client.session.status(undefined, options),
          client.permission.list(undefined, options),
          client.question.list(undefined, options),
        ])
        return {
          statuses: statusesFrom(statuses),
          permissions: requestsFrom(permissions),
          questions: requestsFrom(questions),
        }
      })
    },
  }
}
