import { afterEach, expect, test } from "bun:test"
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openCodexRpc } from "./rpc"

const directories: string[] = []
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }) })
function server(body: string) {
  const home = mkdtempSync(join(tmpdir(), "tracker-codex-rpc-")); directories.push(home)
  const executable = join(home, "codex-test")
  writeFileSync(executable, `#!${process.execPath}\nimport {createInterface} from "node:readline";\n${body}\n`)
  chmodSync(executable, 0o700)
  return { codexHome: home, databasePath: join(home, "state_5.sqlite"), executable, timeoutMs: 1000 }
}

test.each([false, true])("RPC resolves Codex with desktop PATH, preserving PATH precedence (%s)", async (onPath) => {
  const options = server(`
    createInterface({input:process.stdin}).on("line",line=>{
      const m=JSON.parse(line); if(m.id)process.stdout.write(JSON.stringify({id:m.id,result:{executable:process.argv[1]}})+"\\n");
    });
  `)
  const localBin = join(options.codexHome, ".local", "bin")
  const pathBin = join(options.codexHome, "path-bin")
  mkdirSync(localBin, { recursive: true }); mkdirSync(pathBin)
  copyFileSync(options.executable, join(localBin, "codex"))
  if (onPath) copyFileSync(options.executable, join(pathBin, "codex"))
  const rpc = await openCodexRpc({ ...options, executable: undefined,
    env: { HOME: options.codexHome, PATH: pathBin },
  })
  try {
    const result = await rpc.request<{ executable: string }>("probe", {})
    expect(result.executable).toBe(join(onPath ? pathBin : localBin, "codex"))
  } finally { await rpc.close() }
})

test("stdio RPC initializes once, ignores events, binds storage and closes its process", async () => {
  const options = server(`
    const input=createInterface({input:process.stdin});
    input.on("line",line=>{
      const m=JSON.parse(line); if(!m.id)return;
      process.stderr.write("private diagnostic must remain captured\\n");
      process.stdout.write(JSON.stringify({method:"thread/started",params:{}})+"\\n");
      const result=m.method==="initialize"?{}:{
        method:m.method,params:m.params,home:process.env.CODEX_HOME,sqlite:process.env.CODEX_SQLITE_HOME,
        internal:process.env.SESSION_TRACKER_INTERNAL_RPC,args:process.argv.slice(2)
      };
      process.stdout.write(JSON.stringify({id:m.id,result})+"\\n");
    });
  `)
  const rpc = await openCodexRpc(options)
  try {
    const result = await rpc.request<{ method: string; params: unknown; home: string; sqlite: string; internal: string; args: string[] }>("thread/attachment/list", { threadId: "example" })
    expect(result).toMatchObject({ method: "thread/attachment/list", params: { threadId: "example" }, home: options.codexHome, sqlite: options.codexHome, internal: "1" })
    expect(result.args.slice(0, 2)).toEqual(["app-server", "--stdio"])
    expect(result.args).not.toContain("--remote")
  } finally { await rpc.close() }
})

test("RPC rejects errors without exposing response or startup diagnostic contents", async () => {
  const options = server(`
    createInterface({input:process.stdin}).on("line",line=>{
      const m=JSON.parse(line); if(!m.id)return;
      process.stdout.write(JSON.stringify(m.method==="initialize"?{id:m.id,result:{}}:{id:m.id,error:{code:-32602,message:"private key and chat contents"}})+"\\n");
    });
  `)
  const rpc = await openCodexRpc(options)
  try {
    await expect(rpc.request("thread/attachment/add", {})).rejects.toThrow("Codex rechazó la operación de metadata (-32602)")
  } finally { await rpc.close() }
})

test("RPC startup timeout and missing executable settle without leaving background processes", async () => {
  const options = server("setInterval(()=>{},1000)")
  await expect(openCodexRpc({ ...options, timeoutMs: 40 })).rejects.toThrow("Timeout")
  await expect(openCodexRpc({ ...options, executable: join(options.codexHome, "missing") })).rejects.toThrow("No se pudo iniciar")
})

test("RPC rejects malformed messages and non-native database filenames", async () => {
  const options = server('process.stdout.write("null\\n"); setInterval(()=>{},1000)')
  await expect(openCodexRpc(options)).rejects.toThrow("no válida")
  await expect(openCodexRpc({ ...options, databasePath: join(options.codexHome, "elsewhere.sqlite") })).rejects.toThrow("state_5.sqlite")
})

test("the connection deadline bounds a request even when its individual timeout is longer", async () => {
  const options = server(`
    createInterface({input:process.stdin}).on("line",line=>{
      const m=JSON.parse(line);
      if(m.method==="initialize")process.stdout.write(JSON.stringify({id:m.id,result:{}})+"\\n");
    });
  `)
  const rpc = await openCodexRpc({ ...options, timeoutMs: 1000, totalTimeoutMs: 350 })
  try { await expect(rpc.request("thread/attachment/list", {})).rejects.toThrow("Timeout total") }
  finally { await rpc.close() }
})
