import { clientOf } from "./client"
import type { ListingRow } from "./listing"

// Client identity is separate from per-conversation title accents.
const appearances = {
  claude: { label: "Claude", color: "38;2;217;119;87" }, // #d97757 terracotta
  codex: { label: "Codex", color: "38;2;96;141;204" }, // #608dcc medium blue
  opencode: { label: "OpenCode", color: "38;2;156;163;175" }, // #9ca3af gray
  local: { label: "Local", color: "38;2;249;226;175" }, // #f9e2af pale yellow
} as const

export function clientAppearance(row: Pick<ListingRow, "client" | "localProvider">) {
  return appearances[row.localProvider ? "local" : clientOf(row)]
}
