import { createConnection } from "node:net"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"

export type RpcSessionStatus = "open" | "closed" | "reopen" | "stash"

export type RpcEffectiveState = "permission" | "question" | "idle" | "busy" | "unknown" | null

export interface RpcSessionRow {
  session_id: string
  project: string
  cwd: string
  title: string
  branch: string | null
  cost: number
  status: RpcSessionStatus
  priority: number
  profile: string
  created_at_unix_ms: number
  updated_at_unix_ms: number
  last_activity_at_unix_ms?: number | null
  effective_state: RpcEffectiveState
  workspace: number | null
}

export interface ReconcilerRpcClient {
  request<T>(operation: string, args: Record<string, unknown>, options?: RpcRequestOptions): Promise<T>
}

export interface RpcRequestOptions {
  /** Use only after negotiating source_activity_swr_v1 === true; takes precedence over pending. */
  allowStaleActivity?: boolean
  /** Use only after negotiating source_projection_v1 === true; ignored for ineligible operations. */
  allowSourcePending?: boolean
  /** @internal Absolute milliseconds on the client's monotonic clock; set once per collection, not by callers. */
  preparationDeadline?: number
}

export type VariableCollectionOperation =
  | "list"
  | "match_prefix"
  | "list_priority"
  | "restore_candidates"
  | "active_kitty_targets"

export interface RpcRestoreCandidate {
  session_id: string
  cwd: string
  profile: string
  title: string
  preferred_restore_workspace: number | null
  preferred_restore_monitor: string | null
}

export interface RpcActiveKittyTarget {
  boot_id: string
  pid: number
  starttime_ticks: number
}

export class DaemonUnavailableError extends Error {
  constructor() {
    super("reconciler daemon unavailable")
    this.name = "DaemonUnavailableError"
  }
}

export class RpcTimeoutError extends DaemonUnavailableError {
  constructor() {
    super()
    this.name = "RpcTimeoutError"
    this.message = "reconciler request timed out"
  }
}

export class SourceProjectionLoadingError extends Error {
  constructor() {
    super("saved activity is still loading; retry")
    this.name = "SourceProjectionLoadingError"
  }
}

export class RpcResponseError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = "RpcResponseError"
  }
}

/** A client-side paging failure with an actionable daemon contract diagnostic. */
export class PagingClientError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = "PagingClientError"
  }
}

export const RPC_DEADLINE_MS = 2_000
export const PAGE_REQUEST_LIMIT = 250
const MAX_RPC_LINE_BYTES = 65_536
const PAGING_V1_OPERATIONS = [
  "list_page",
  "match_prefix_page",
  "list_priority_page",
  "restore_candidates_page",
  "active_kitty_targets_page",
] as const
const PAGE_OPERATION: Record<VariableCollectionOperation, string> = {
  list: "list_page",
  match_prefix: "match_prefix_page",
  list_priority: "list_priority_page",
  restore_candidates: "restore_candidates_page",
  active_kitty_targets: "active_kitty_targets_page",
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Returns true only for the exact pagination contract published by the daemon. */
export function hasExactPagingV1Capability(status: unknown): boolean {
  if (!isRecord(status) || !isRecord(status.capabilities) || !isRecord(status.capabilities.paging_v1)) {
    return false
  }
  const paging = status.capabilities.paging_v1
  const keys = Object.keys(paging).sort()
  if (keys.length !== 4 || keys.join("\u0000") !== "default_limit\u0000max_limit\u0000max_reply_bytes\u0000operations") {
    return false
  }
  return paging.default_limit === 100
    && paging.max_limit === PAGE_REQUEST_LIMIT
    && paging.max_reply_bytes === MAX_RPC_LINE_BYTES
    && Array.isArray(paging.operations)
    && paging.operations.length === PAGING_V1_OPERATIONS.length
    && paging.operations.every((operation, index) => operation === PAGING_V1_OPERATIONS[index])
}

interface PageData<T> {
  items: T[]
  next_cursor: string | null
  total: number
}

function pageData<T>(value: unknown): PageData<T> {
  const total = isRecord(value) ? value.total : undefined
  if (!isRecord(value)
    || !Array.isArray(value.items)
    || typeof total !== "number"
    || !Number.isSafeInteger(total)
    || total < 0
    || (value.next_cursor !== null && (typeof value.next_cursor !== "string" || value.next_cursor.length === 0))) {
    throw new PagingClientError("invalid-page", "reconciler pagination reply is invalid; retry the command")
  }
  return value as unknown as PageData<T>
}

function pagingError(error: unknown): Error {
  if (!(error instanceof RpcResponseError)) return error instanceof Error ? error : new Error(String(error))
  const guidance: Record<string, string> = {
    "invalid-cursor": "retry the command; the pagination cursor is invalid",
    "snapshot-expired": "retry the command; the pagination snapshot expired again",
    "row-too-large": "reduce the affected data or update the daemon; one result row exceeds the protocol limit",
    "response-too-large": "upgrade the daemon to paging_v1 or reduce the result; the response exceeds the protocol limit",
  }
  const action = guidance[error.code]
  return action
    ? new PagingClientError(error.code, `${error.message}; ${action}`)
    : error
}

async function collectPageSnapshot<T>(
  client: ReconcilerRpcClient,
  operation: VariableCollectionOperation,
  filters: Record<string, unknown>,
  options: RpcRequestOptions,
): Promise<T[]> {
  const items: T[] = []
  const seenCursors = new Set<string>()
  let cursor: string | null = null
  let expectedTotal: number | undefined

  while (true) {
    if (cursor !== null && !seenCursors.add(cursor)) {
      throw new PagingClientError("invalid-page", "reconciler pagination cursor repeated; retry the command")
    }
    const page: PageData<T> = pageData<T>(await client.request<unknown>(PAGE_OPERATION[operation], {
      ...filters,
      cursor,
      limit: PAGE_REQUEST_LIMIT,
    }, options))
    const total = expectedTotal ?? page.total
    if (expectedTotal === undefined) expectedTotal = total
    if (page.total !== total || items.length + page.items.length > total) {
      throw new PagingClientError("invalid-page", "reconciler pagination total changed; retry the command")
    }
    items.push(...page.items)
    if (page.next_cursor === null) {
      if (items.length !== expectedTotal) {
        throw new PagingClientError("invalid-page", "reconciler pagination ended before its advertised total; retry the command")
      }
      return items
    }
    if (page.items.length === 0 || items.length === expectedTotal || seenCursors.has(page.next_cursor)) {
      throw new PagingClientError("invalid-page", "reconciler pagination cursor did not advance; retry the command")
    }
    cursor = page.next_cursor
  }
}

/**
 * Reads an entire variable-size collection without mixing pagination snapshots.
 * Older daemons use their legacy collection only when it fits the protocol reply.
 * Prefers negotiated SWR; precise projection reads share one budget across pages and snapshot retry.
 */
export async function requestVariableCollection<T>(
  client: ReconcilerRpcClient,
  operation: VariableCollectionOperation,
  filters: Record<string, unknown>,
): Promise<T[]> {
  const status = await client.request<unknown>("status", {})
  const capabilities = isRecord(status) && isRecord(status.capabilities) ? status.capabilities : {}
  const allowStaleActivity = capabilities.source_activity_swr_v1 === true
  const options: RpcRequestOptions = {
    allowStaleActivity,
    allowSourcePending: !allowStaleActivity && capabilities.source_projection_v1 === true,
  }
  if (!hasExactPagingV1Capability(status)) {
    try {
      return await client.request<T[]>(operation, filters, options)
    } catch (error) {
      throw pagingError(error)
    }
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await collectPageSnapshot<T>(client, operation, filters, options)
    } catch (error) {
      if (error instanceof RpcResponseError && error.code === "snapshot-expired" && attempt === 0) continue
      throw pagingError(error)
    }
  }
  throw new PagingClientError("snapshot-expired", "reconciler pagination snapshot expired again; retry the command")
}

export interface UnixReconcilerRpcOptions {
  socketPath: string
  requestId?: () => string
  deadlineMs?: number
  /** Local I/O cancellation rejects with AbortError; it does not cancel the daemon's job. */
  signal?: AbortSignal
  /** Balanced true/false around each admitted deferred read; silent when omitted. */
  onProjectionPending?: (active: boolean) => void
  /** Test injections; production uses performance.now and 250 ms polling. */
  now?: () => number
  pollIntervalMs?: number
}

interface ReplyEnvelope {
  v: number
  kind: string
  request_id: string
  ok: boolean
  data: unknown
  error?: { code?: unknown; message?: unknown }
}

export function resolveReconcilerSocket(environment: Record<string, string | undefined>): string | undefined {
  const runtimeDirectory = environment.SESSION_RECONCILER_RUNTIME_DIR
    ?? (environment.XDG_RUNTIME_DIR ? join(environment.XDG_RUNTIME_DIR, "opencode-session-reconciler") : undefined)
  return runtimeDirectory ? join(runtimeDirectory, "reconciler.sock") : undefined
}

/** A short-lived v1 request client. It never opens tracker SQLite databases. */
export class UnixReconcilerRpcClient implements ReconcilerRpcClient {
  private readonly requestId: () => string
  private readonly deadlineMs: number
  private readonly now: () => number

  constructor(private readonly options: UnixReconcilerRpcOptions) {
    this.requestId = options.requestId ?? (() => crypto.randomUUID())
    this.deadlineMs = options.deadlineMs ?? RPC_DEADLINE_MS
    this.now = options.now ?? (() => performance.now())
  }

  async request<T>(operation: string, args: Record<string, unknown>, options: RpcRequestOptions = {}): Promise<T> {
    const collectionStart = ["list", "list_priority", "match_prefix"].includes(operation)
      || (["list_page", "list_priority_page", "match_prefix_page"].includes(operation) && args.cursor == null)
    const allowStaleActivity = options.allowStaleActivity === true && collectionStart
    const allowSourcePending = options.allowSourcePending === true && collectionStart && !allowStaleActivity
    if (allowSourcePending) options.preparationDeadline ??= this.now() + 30_000
    let ticket: string | undefined
    try {
      let reply = await this.exchange(operation, args, allowSourcePending, options.preparationDeadline, allowStaleActivity)
      while (true) {
        if (this.options.signal?.aborted) throw new DOMException("The operation was aborted", "AbortError")
        this.preparationRemaining(options.preparationDeadline)
        if (reply.ok) return reply.data as T
        const code = typeof reply.error?.code === "string" ? reply.error.code : "INVALID_MESSAGE"
        if (code !== "SOURCE_PROJECTION_PENDING" || !allowSourcePending) {
          const message = allowStaleActivity && code === "SOURCE_PROJECTION_PENDING"
            ? "reconciler returned pending activity for a stale-activity request"
            : typeof reply.error?.message === "string" ? reply.error.message
            : code === "SOURCE_PROJECTION_EXPIRED" ? "saved activity preparation expired; retry"
            : "reconciler RPC request failed"
          throw new RpcResponseError(code, message)
        }
        const nextTicket = isRecord(reply.data) ? reply.data.ticket : undefined
        if (typeof nextTicket !== "string"
          || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(nextTicket)
          || (ticket !== undefined && ticket !== nextTicket)) {
          throw new RpcResponseError("INVALID_MESSAGE", "reconciler projection ticket is invalid or changed")
        }
        if (ticket === undefined) {
          ticket = nextTicket
          this.options.onProjectionPending?.(true)
        }
        const remaining = this.preparationRemaining(options.preparationDeadline)
        const interval = this.options.pollIntervalMs ?? 250
        await delay(Math.min(interval, remaining), undefined, { signal: this.options.signal })
        if (remaining <= interval) throw new SourceProjectionLoadingError()
        reply = await this.exchange("projection_result", { ticket }, false, options.preparationDeadline)
      }
    } finally {
      if (ticket !== undefined) this.options.onProjectionPending?.(false)
    }
  }

  private preparationRemaining(deadline?: number): number {
    const remaining = deadline === undefined ? Infinity : deadline - this.now()
    if (remaining <= 0) throw new SourceProjectionLoadingError()
    return remaining
  }

  private exchange(operation: string, args: Record<string, unknown>, allowSourcePending = false, preparationDeadline?: number, allowStaleActivity = false): Promise<ReplyEnvelope> {
    if (this.options.signal?.aborted) throw new DOMException("The operation was aborted", "AbortError")
    const remaining = this.preparationRemaining(preparationDeadline)
    const requestId = this.requestId()
    const line = `${JSON.stringify({
      v: 1, kind: "request", request_id: requestId, op: operation, args,
      ...(allowSourcePending ? { allow_source_pending: true } : {}),
      ...(allowStaleActivity ? { allow_stale_activity: true } : {}),
    })}\n`

    return new Promise<ReplyEnvelope>((resolve, reject) => {
      const socket = createConnection({ path: this.options.socketPath })
      let complete = false
      let received = ""
      const finish = (error?: Error, value?: ReplyEnvelope) => {
        if (complete) return
        complete = true
        clearTimeout(deadline)
        this.options.signal?.removeEventListener("abort", abort)
        socket.destroy()
        if (error) reject(error)
        else resolve(value as ReplyEnvelope)
      }
      const abort = () => finish(new DOMException("The operation was aborted", "AbortError"))
      const unavailable = () => finish(new DaemonUnavailableError())
      const deadline = setTimeout(
        () => finish(remaining <= this.deadlineMs ? new SourceProjectionLoadingError() : new RpcTimeoutError()),
        Math.min(this.deadlineMs, remaining),
      )

      socket.once("error", unavailable)
      socket.once("connect", () => {
        socket.write(line, (error) => {
          if (error) unavailable()
        })
      })
      socket.on("data", (chunk: Buffer) => {
        if (complete) return
        received += chunk.toString()
        if (Buffer.byteLength(received) > MAX_RPC_LINE_BYTES) {
          finish(new RpcResponseError("INVALID_MESSAGE", "reconciler RPC reply exceeds the protocol limit"))
          return
        }
        const newline = received.indexOf("\n")
        if (newline < 0) return
        let reply: ReplyEnvelope
        try {
          reply = JSON.parse(received.slice(0, newline)) as ReplyEnvelope
        } catch {
          finish(new RpcResponseError("INVALID_MESSAGE", "reconciler RPC reply is not valid JSON"))
          return
        }
        if (!isRecord(reply) || reply.v !== 1 || reply.kind !== "reply" || reply.request_id !== requestId || typeof reply.ok !== "boolean") {
          finish(new RpcResponseError("INVALID_MESSAGE", "reconciler RPC reply is invalid"))
          return
        }
        finish(undefined, reply)
      })
      socket.once("end", () => {
        if (!complete) unavailable()
      })
      this.options.signal?.addEventListener("abort", abort, { once: true })
      if (this.options.signal?.aborted) abort()
    })
  }
}
