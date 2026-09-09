export type SessionStatus = "open" | "closed" | "reopen" | "stash"
export type EffectiveState = "permission" | "question" | "idle" | "busy" | "unknown" | null

export interface Session {
  session_id: string
  project: string
  title: string
  status: SessionStatus
  cost?: number
  created_at: string
  updated_at: string
  last_activity_at?: string
  priority?: number
  cwd?: string
  branch?: string
  profile?: string
  effective_state?: EffectiveState
  workspace?: number | null
}

export interface DetailLine {
  agent: string // "main" | "sub-1" | "sub-2" ...
  action: "skill" | "read"
  name: string // skill name or file basename
  timestamp?: number // epoch ms for chronological sorting
}

export interface ViewState {
  cursor: number
  searchMode: boolean
  searchQuery: string
  currentFilter: string | null
  renderScrollOffset: number
  detailMode: boolean
  priorityMode?: boolean
}

export interface FilterOptions {
  project?: string | null
  searchQuery?: string
}

export type VisualLine =
  | { type: "session"; rowIndex: number }
  | { type: "separator" }
  | { type: "detail"; sessionRowIndex: number; detail: DetailLine }
  | { type: "detail-empty"; sessionRowIndex: number }

export interface Colors {
  reset: string
  bold: string
  dim: string
  green: string
  yellow: string
  blue: string
  gray: string
  cyan: string
  white: string
  inverse: string
  bgSelected: string
}

export interface AnsiCodes {
  clearScreen: string
  hideCursor: string
  showCursor: string
  moveTo: (row: number, col: number) => string
  clearLine: string
}
