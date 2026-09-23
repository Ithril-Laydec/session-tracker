import { createComputed, createRoot, on } from "solid-js"

/** OpenCode exposes the route as a Solid getter; its plugin loader shares this runtime. */
export function watchRoute(
  read: () => string | undefined,
  changed: () => void,
  solid = { createComputed, createRoot, on },
): () => void {
  return solid.createRoot((dispose) => {
    // The caller performs the initial read explicitly so it can await persistence.
    solid.createComputed(solid.on(read, changed, { defer: true }))
    return dispose
  })
}
