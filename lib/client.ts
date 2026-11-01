/** Native IDs remain opaque; consumers qualify identity when combining clients. */
export type Client = "opencode" | "codex" | "claude"
export interface SessionRef { sessionID: string; client?: Client }

export function clientOf(reference: Pick<SessionRef, "client">): Client {
  return reference.client ?? "opencode"
}

/** Preserve existing OpenCode keys and qualify Codex IDs throughout shared consumers. */
export function sessionKey(reference: SessionRef): string {
  return clientOf(reference) === "opencode" ? reference.sessionID : `${clientOf(reference)}:${reference.sessionID}`
}

export function sessionRef(key: string): SessionRef {
  if (key.startsWith("claude:")) return { client: "claude", sessionID: key.slice(7) }
  return key.startsWith("codex:") ? { client: "codex", sessionID: key.slice(6) } : { sessionID: key }
}
