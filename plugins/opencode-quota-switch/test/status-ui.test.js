import assert from "node:assert/strict"
import test from "node:test"
import { readFile } from "node:fs/promises"
import vm from "node:vm"
import tui from "opencode-quota-switch/tui"
import { QuotaStatus } from "opencode-quota-switch/rpc"

function transport(calls) {
  return { rpc(contract) {
    assert.equal(contract.id,QuotaStatus.id)
    return { async status(input, {location}) {
      calls.push({input,location}); return {text:"fixture report"}
    } }
  } }
}
test("the terminal slash command displays the RPC result in the active session's project and on the home screen", async () => {
  const calls = [], dialogs = []
  let page = {type:"session",sessionID:"ses_test"}
  let layer
  tui.setup({client:transport(calls),location:{directory:"/home"},keymap:{layer:fn=>{layer=fn()}},
    data:{session:{get:()=>({location:{directory:"/project"}})}},
    ui:{router:{current:()=>page},dialog:{alert:input=>dialogs.push(input)}}})
  assert.equal(layer.commands[0].slash.name,"quota-status")
  await layer.commands[0].run()
  assert.equal(calls[0].input.sessionID,"ses_test"); assert.equal(calls[0].location.directory,"/project")
  assert.equal(calls[0].input.timeZone,Intl.DateTimeFormat().resolvedOptions().timeZone)
  assert.deepEqual(dialogs[0],{title:"Quota status",message:"fixture report"})
  page = {type:"home"}; await layer.commands[0].run()
  assert.equal(calls[1].input.sessionID,undefined); assert.equal(calls[1].location.directory,"/home")
})
test("Desktop invokes the selected server and shows bounded error feedback without disclosing RPC errors", async () => {
  const entry = new URL(import.meta.resolve("opencode-quota-switch/gui-experimental"))
  const moduleExports = {}
  const command = Symbol("Command")
  vm.runInNewContext(await readFile(entry,"utf8"), {exports:moduleExports,require(name) {
    assert.equal(name,"@opencode/plugin/gui"); return {Command:command}
  }})
  let action
  const calls = [], dialogs = [], selected = {id:"ses_desktop",directory:"/remote",server:{client:transport(calls)}}
  moduleExports.default.setup({ add(type, fn) { assert.equal(type,command); action = fn() },
    get client() { throw new Error("wrong server") }, sessions:{current:()=>selected},
    dialogs:{alert:options=>dialogs.push(options)} })
  assert.equal(action.slash.name,"quota-status"); await action.run()
  assert.equal(calls[0].input.sessionID,"ses_desktop"); assert.equal(calls[0].location.directory,"/remote")
  assert.equal(dialogs[0].description,"fixture report")
  selected.server.client = {rpc() {throw new Error("private connection information")}}
  await action.run()
  assert.match(dialogs[1].description,/Quota status is unavailable/)
  assert.doesNotMatch(dialogs[1].description,/private connection information/)
})

test("the TUI shows control notices only for the active session and cleans up", () => {
  let listener, cleaned = false
  const notices = []
  const ctx = {
    keymap: { layer() {} },
    client: { rpc: () => ({ events: { on(name, fn) {
      assert.equal(name, "notice")
      listener = fn
      return () => { cleaned = true }
    } } }) },
    ui: { router: { current: () => ({ type: "session", sessionID: "current" }) }, toast: { show: msg => notices.push(msg) } },
  }
  const dispose = tui.setup(ctx)
  listener({ data: { sessionID: "elsewhere", message: "other job" } })
  listener({ data: { sessionID: "current", message: "Routing resumed · claude-agent/sonnet" } })
  assert.equal(notices.length, 1)
  assert.equal(notices[0].message, "Routing resumed · claude-agent/sonnet")
  dispose()
  assert.equal(cleaned, true)
})
