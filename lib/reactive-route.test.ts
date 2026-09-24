import { expect, test } from "bun:test"
import { mkdtemp, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

test("the runtime loader keeps a symlinked tracker reactive after starting on home", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tracker-route-runtime-"))
  const root = dirname(import.meta.dir)
  const linked = join(directory, "session-tracker-v2")
  try {
    await symlink(root, linked, "dir")
    // Runtime loaders are process-wide. A child exercises the real host/module
    // boundary without changing the imports used by the rest of the test suite.
    const child = Bun.spawn([process.execPath, "--eval", `
      import { strict as assert } from "node:assert"
      import { createRuntimePlugin } from "@opentui/core/runtime-plugin"
      import { createTestKeymap } from "@opentui/keymap/testing"
      const solid = require("solid-js/dist/solid.js")
      Bun.plugin(createRuntimePlugin({ additional: { "solid-js": solid } }))
      const { createStore, reconcile } = await import("solid-js/store/dist/store.js")
      const { startSessionTracker } = await import(process.argv.at(-1) + "/tui.ts")
      const { keymap, cleanup } = createTestKeymap()
      const [route, setRoute] = createStore({ type: "home" })
      const published = [], opened = [], toasts = []
      let dispose
      const sessions = {
        root: { id: "root", title: "main", directory: "/isolated" },
        child: { id: "child", parentID: "root", title: "agent", directory: "/isolated" },
        other: { id: "other", title: "next", directory: "/isolated" },
      }
      // Match the host's store-to-route adapter and the scoped plugin getter.
      const hostRoute = {
        get current() {
          return route.type === "session"
            ? { name: "session", params: { sessionID: route.sessionID } }
            : { name: "home" }
        },
      }
      const api = {
        keymap,
        route: { get current() { return hostRoute.current } },
        state: { session: { get: id => sessions[id] } },
        event: { on: () => () => {} },
        ui: { toast: value => toasts.push(value.message) },
        lifecycle: { onDispose: callback => { dispose = callback } },
      }
      const directlyObserved = []
      const disposeHost = solid.createRoot(dispose => {
        solid.createComputed(() => directlyObserved.push(hostRoute.current.name))
        return dispose
      })
      const state = id => ({ schemaVersion: 1, sessionID: id, lifecycle: "open", terminal: "open" })
      await startSessionTracker(api, {
        source: { async get() { throw Error("unexpected SDK read") } },
        tracker: {
          async open(id) { opened.push(id); return state(id) },
          async close() { throw Error("unexpected close") },
          async setLifecycle() { throw Error("unexpected organization change") },
          async observe(id) {
            return { sessionID: id, title: id, directory: "/isolated", lifecycle: "open",
              terminal: "open", activity: "stopped", observedAt: 1 }
          },
        },
        publisher: {
          async publish(value) { published.push(value.sessionID) },
          async clear() {},
          async remove() {},
        },
        later() { throw Error("healthy navigation must not need a timer") },
      })
      async function settled() { for (let i = 0; i < 40; i++) await Promise.resolve() }
      assert.deepEqual(opened, [])
      setRoute(reconcile({ type: "session", sessionID: "root" }))
      await settled()
      assert.deepEqual(directlyObserved, ["home", "session"])
      assert.deepEqual(opened, ["root"])
      assert.deepEqual(published, ["root"])
      setRoute(reconcile({ type: "session", sessionID: "child" }))
      await settled()
      assert.deepEqual(opened, ["root"])
      assert.deepEqual(published, ["root", "root"])
      setRoute(reconcile({ type: "home" }))
      await settled()
      setRoute(reconcile({ type: "session", sessionID: "other" }))
      await settled()
      assert.deepEqual(opened, ["root", "other"])
      assert.deepEqual(published, ["root", "root", "other"])
      assert.deepEqual(toasts, [])
      await dispose()
      cleanup()
      setRoute(reconcile({ type: "session", sessionID: "root" }))
      await settled()
      assert.deepEqual(opened, ["root", "other"])
      disposeHost()
      console.log("reactive route boundary passed")
    `, linked], { cwd: root, stdout: "pipe", stderr: "pipe" })
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" })
    expect(stdout.trim()).toBe("reactive route boundary passed")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
