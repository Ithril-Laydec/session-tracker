// Codex 0.163.0: tui/src/thread_color.rs (FNV-1a over the canonical UUID).
// Ordered accents from two-face 0.5.1's Catppuccin Mocha, the default dark theme.
// Order matters; this is not the alphabetical Catppuccin palette.
const accents = [
  "a6e3a1", "f5c2e7", "fab387", "cba6f7", "94e2d5", "89b4fa", "f9e2af",
  "eba0ac", "f38ba8", "89dceb", "f2cdcd", "74c7ec", "b4befe", "f5e0dc",
]

export function codexThreadColor(sessionID: string): string | undefined {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sessionID)) return
  let hash = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(sessionID.toLowerCase())) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n)
  }
  const hex = accents[Number(hash % BigInt(accents.length))]!
  return `38;2;${[0, 2, 4].map((offset) => parseInt(hex.slice(offset, offset + 2), 16)).join(";")}`
}
