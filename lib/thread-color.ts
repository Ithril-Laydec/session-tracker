// Ordered Catppuccin Mocha accents shared by stable conversation identities.
const accents = [
  "a6e3a1", "f5c2e7", "fab387", "cba6f7", "94e2d5", "89b4fa", "f9e2af",
  "eba0ac", "f38ba8", "89dceb", "f2cdcd", "74c7ec", "b4befe", "f5e0dc",
]

/** Stable 64-bit FNV-1a assignment; independent of title, position and selection. */
export function stableThreadColor(identity: string): string {
  let hash = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(identity)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n)
  }
  const hex = accents[Number(hash % BigInt(accents.length))]!
  return `38;2;${[0, 2, 4].map((offset) => parseInt(hex.slice(offset, offset + 2), 16)).join(";")}`
}
