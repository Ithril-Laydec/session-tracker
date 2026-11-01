// Codex 0.163.0: tui/src/thread_color.rs (FNV-1a over the canonical UUID).
// Ordered accents from two-face 0.5.1's Catppuccin Mocha, the default dark theme.
// Order matters; this is not the alphabetical Catppuccin palette.
import { stableThreadColor } from "../thread-color"

export function codexThreadColor(sessionID: string): string | undefined {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionID)) return
  return stableThreadColor(sessionID.toLowerCase())
}
