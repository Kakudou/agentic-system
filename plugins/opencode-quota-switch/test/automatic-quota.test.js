import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { accountFingerprint } from "../src/account.js"
import { accrue } from "../src/accrual.js"
import { readClaudeMonthly, readClaudeSubscription } from "../src/claude.js"
import { settings, modelRef } from "../src/config.js"
import { harness, limits } from "./fixtures.js"

const at = value => Date.parse(value + "T00:00:00Z")
const day = 86400000
const monday = at("2026-12-07")
const jan = at("2027-01-01")
const a = accountFingerprint("claude", {loggedIn:true, email:"a@example.test", orgId:"org1", authMethod:"claude.ai"})
const b = accountFingerprint("claude", {loggedIn:true, email:"a@example.test", orgId:"org2", authMethod:"claude.ai"})
const g = accountFingerprint("codex", {type:"chatgpt", email:"c@example.test", planType:"plus"})
const primary = modelRef("claude-agent/opus#high")
const fallback = modelRef("openai/gpt-6.2-sol#high")
const local = modelRef("local/reserve")
const config = {
  budgets: {
    "claude-agent": {meter:"claude", switchAt:85, workingDays:[1,2,3,4,5], modelScopes:{opus:"Opus"}},
    openai: {meter:"codex", switchAt:85, workingDays:[1,2,3,4,5]},
  },
  agents: { kinsho: {fallback:"openai/gpt-6.2-sol#high"}, fuhyo:{fallback:"openai/gpt-6.2-sol#high"} },
  lastResort:"local/reserve",
}
const spend = (used, limit=240, account=a, resetAt) => ({
  quotaAccount:account, subscription_type:"enterprise", rate_limits_available:true, rate_limits:{
    five_hour:null, seven_day:null,
    spend:{enabled:true, used:{amount_minor:used*100,currency:"USD",exponent:2},
      limit:{amount_minor:limit*100,currency:"USD",exponent:2},resets_at:resetAt},
    extra_usage:{is_enabled:true, monthly_limit:limit*100, used_credits:used*100, currency:"USD",decimal_places:2}
  },
  session:{total_cost_usd:9999}
})
const session = (used=10, short=10, account=b, reset=at("2026-12-11"), scopes=[]) => ({
  quotaAccount:account, subscription_type:"max", rate_limits_available:true, rate_limits:{
    five_hour:{utilization:short,resets_at:"2026-12-07T05:00:00Z"},
    seven_day:{utilization:used,resets_at:new Date(reset).toISOString()},
    model_scoped:scopes,
  }
})
function codex(h, weekly=1, short=1, account=g, reset=at("2026-12-11")) {
  h.result={...limits(short,weekly,h.at),quotaAccount:account}
  h.result.rateLimits.secondary.resetsAt=reset/1000
}
async function setup(extra={}) {
  const h=await harness({...config,pollSeconds:1,recheckSeconds:1,...extra})
  h.at=monday
  h.ctx.rpc.register=async (schema,handlers) => {
    h.rpc.set(schema.id,handlers)
    return {events:{emit:async (_n,v)=>h.notices.push(v.message)}}
  }
  h.notices=[]
  await h.reload()
  for (const id of ["kinsho","fuhyo"]) {
    h.agentModels.set(id,primary)
    h.sessions.set(id,{agent:id,model:primary})
  }
  h.catalog.push(primary,fallback,local)
  h.claudeResult=spend(0)
  codex(h)
  const prompt=h.prompt
  h.prompt=(id="kinsho")=>prompt(id)
  h.current=(id="kinsho")=>h.sessions.get(id).model
  h.run=(name,text="",id="kinsho")=>h.commands.get(name).execute({sessionID:id,prompt:{text}})
  h.status=(id="kinsho")=>h.rpc.get("quota-switch").status({sessionID:id,timeZone:"UTC"})
  h.dispatch=(id="kinsho")=>h.hooks["session.experimental.model.resolve"]({sessionID:id,kind:"primary",model:h.current(id)})
  return h
}

test("canonical preset uses automatic calendar policy and defaults to 85%, M-F, rollover", async()=>{
  const preset=JSON.parse(await readFile(new URL("../examples/opencode.json",import.meta.url)))
  const out=settings(preset.plugins[0].options)
  for(const budget of out.budgets.values()) {
    assert.equal(budget.normal.auto,true)
    assert.deepEqual(budget.normal.pacing,{switchAt:"auto",workingDays:[1,2,3,4,5]})
    for(const rule of Object.values(budget.normal.rules)) assert.equal(rule.switchAt,85)
  }
  const minimal=settings({budgets:{openai:{meter:"codex"}}}).budgets.get("openai").normal
  assert.equal(minimal.rules.weekly.switchAt,85)
  assert.deepEqual(settings({budgets:{openai:{meter:"codex",windows:{daily:{switchAt:5}}}}}).budgets.get("openai").normal.pacing,
    {switchAt:5,workingDays:[1,2,3,4,5]})
  const custom=settings({budgets:{openai:{meter:"codex",switchAt:80,windows:{weekly:{switchAt:90},daily:{switchAt:5,rollover:true}},workingDays:[1,3,5]}}}).budgets.get("openai").normal
  assert.equal(custom.rules.weekly.switchAt,90)
  assert.deepEqual(custom.pacing,{switchAt:5,workingDays:[1,3,5]})
  for(const workingDays of [[],[0],[1,1],[8],"weekdays"]) assert.throws(()=>settings({budgets:{openai:{meter:"codex",workingDays}}}),/workingDays/)
  assert.throws(()=>settings({budgets:{openai:{meter:"codex",windows:{monthly:{switchAt:101}}}}}),/switchAt/)
})
test("monetary fields convert minor units precisely, preserve dollars and disregard session estimates",()=>{
  const value=readClaudeMonthly(spend(46.31,500),monday)
  assert.deepEqual(value.money,{used:46.31,limit:500,currency:"USD"})
  assert.equal(value.used,9.262)
  assert.equal(value.resetAt,jan)
  const legacy=spend(46.31,500)
  delete legacy.rate_limits.spend
  assert.deepEqual(readClaudeMonthly(legacy,monday),value)
  for (const invalid of ["USD?",null]) {
    const bad=spend(0)
    bad.rate_limits.spend.limit.currency=invalid
    bad.rate_limits.extra_usage.currency=invalid
    assert.equal(readClaudeMonthly(bad,monday),null)
  }
  assert.equal(readClaudeMonthly(spend(0,0),monday).used,100)
  assert.equal(readClaudeMonthly(spend(0,240,a,"2026-12-01T00:00:00Z"),monday),null)
})
test("detect spend-only vs rolling with overage; missing or invalid windows do not become zero",()=>{
  assert.equal(readClaudeSubscription(spend(1),null,monday).subscription,"dollars")
  const both={...session(),rate_limits:{...session().rate_limits,spend:spend(0).rate_limits.spend}}
  assert.equal(readClaudeSubscription(both,null,monday).subscription,"session")
  const personal={...spend(1),subscription_type:"max"}
  assert.equal(readClaudeSubscription(personal,null,monday).unavailable,true)
  const broken=spend(0); broken.rate_limits.spend.used.amount_minor=null; broken.rate_limits.extra_usage.used_credits=null
  assert.equal(readClaudeSubscription(broken,null,monday).unavailable,true)
})
test("weekday counts and accrued allowance use actual calendar periods, weekends and leap years",()=>{
  const daily={switchAt:"auto",workingDays:[1,2,3,4,5]}
  for(const [date,reset,days] of [["2026-12-07","2027-01-01",23],["2027-02-01","2027-03-01",20],["2028-02-01","2028-03-01",21],["2027-01-01","2027-02-01",21]]) {
    const p=accrue({name:"monthly",window:{used:0,resetAt:at(reset)},cutoff:85,daily,at:at(date)})
    assert.equal(p.totalDays,days)
    assert.ok(Math.abs(p.allocation-85/days)<1e-8)
  }
  const weekend=accrue({name:"monthly",window:{used:3,resetAt:jan},cutoff:85,daily,at:at("2026-12-05")})
  assert.equal(weekend.currentAllocation,0)
  assert.equal(weekend.elapsed,4)
  assert.equal(weekend.nextAt,monday)
  assert.ok(weekend.available>0)
  // Mid-day rolling weekly reset: exactly five eligible calendar slots, no sixth
  // allocation for the last partial day.
  const end=at("2026-12-11")+12*3600000
  const last=accrue({name:"weekly",window:{used:20,resetAt:end},cutoff:85,daily,at:end-1000})
  assert.equal(last.totalDays,5); assert.equal(last.allocation,17); assert.equal(last.effective,85)
  assert.equal(last.currentAllocation,0)
  assert.equal(accrue({name:"weekly",window:{used:4,resetAt:null},cutoff:85,daily,at:monday}),null)
  const idle=accrue({name:"weekly",window:{used:0,resetAt:null},cutoff:85,daily,at:monday})
  assert.equal(idle.available,17)
})
test("cumulative rollover and temporary bonus borrow from future allowance, never permanent cutoff",()=>{
  const daily={switchAt:5,workingDays:[1,2,3,4,5]}
  const reset=at("2026-12-14")
  const get=(date,used,adjustment=0)=>accrue({name:"weekly",window:{used,resetAt:reset},cutoff:85,daily,at:at(date),adjustment})
  assert.equal(get("2026-12-07",2).available,3)
  assert.equal(get("2026-12-08",2).available,8)
  assert.equal(get("2026-12-09",2).available,13)
  assert.equal(get("2026-12-07",8,5).available,2)
  assert.equal(get("2026-12-08",8).available,2)
  assert.equal(get("2026-12-08",8,-100).effective,0)
  assert.equal(get("2026-12-08",8,100).effective,85)
})
test("corporate monthly and personal session routing detect account changes with one configuration",async()=>{
  const h=await setup()
  h.claudeResult=spend(40)
  await h.prompt(); assert.deepEqual(h.current(),primary)
  assert.match((await h.status()).text,/Monthly  \$40\.00 \/ \$240\.00 · 16\.667% used/)
  h.tick(); h.claudeResult=spend(45)
  await h.prompt(); assert.deepEqual(h.current(),fallback)
  assert.match((await h.status()).text,/Daily accrued allowance · 0% · \$0\.00 available now/)
  assert.equal([...h.stored.keys()].some(k=>k.startsWith("quota-reset/")||k.startsWith("quota-daily/")),false)
  h.tick(); h.claudeResult=session()
  await h.prompt(); assert.deepEqual(h.current(),primary)
  assert.match((await h.status()).text,/Subscription: session \/ weekly · account verified/)
  h.tick(); h.claudeResult=session(10,85)
  await h.prompt(); assert.deepEqual(h.current(),fallback)
  h.dispose()
})
test("resize is shared, additive, account-scoped, persisted, and does not change hard cutoff",async()=>{
  const h=await setup()
  h.claudeResult=spend(45)
  await h.prompt(); assert.deepEqual(h.current(),fallback)
  await h.run("quota-resize","claude-agent +5%")
  assert.deepEqual(h.current(),primary)
  await h.prompt("fuhyo"); assert.deepEqual(h.current("fuhyo"),primary)
  assert.match(h.notices.at(-1),/adjustment 0% → \+5%/)
  await h.run("quota-resize","claude-agent +2%")
  assert.match(h.notices.at(-1),/\+5% → \+7%/)
  const key=[...h.stored.keys()].find(k=>k.startsWith("quota-resize/"))
  assert.equal(h.stored.get(key).delta,7)
  const state=[...h.stored]
  await h.status(); assert.deepEqual([...h.stored],state)
  await h.reload(); await h.prompt(); assert.deepEqual(h.current(),primary)
  h.tick(); h.claudeResult=spend(45,240,b)
  await h.prompt(); assert.deepEqual(h.current(),fallback)
  h.tick(); h.claudeResult=spend(45)
  await h.prompt(); assert.deepEqual(h.current(),primary)
  await h.run("quota-resize","claude-agent -10%")
  assert.deepEqual(h.current(),fallback)
  assert.equal(h.stored.get(key).delta,-3)
  await h.run("quota-resize","claude-agent +100%")
  assert.ok(h.stored.get(key).delta<=100)
  h.tick(); h.claudeResult=spend(204)
  await h.prompt(); assert.deepEqual(h.current(),fallback,"resize cannot bypass 85%")
  await h.run("quota-resize","claude-agent reset")
  assert.equal(h.stored.has(key),false)
  h.dispose()
})
test("resize expires at midnight without refunding real usage, monthly reset starts new period",async()=>{
  const h=await setup()
  h.claudeResult=spend(45)
  await h.run("quota-resize","claude-agent +5%")
  assert.deepEqual(h.current(),primary)
  h.at=monday+day; h.claudeResult=spend(53); codex(h)
  await h.prompt(); assert.deepEqual(h.current(),primary)
  assert.match((await h.status()).text,/Temporary adjustment 0%/)
  h.at=jan; h.claudeResult=spend(0); codex(h,0,0,g,jan+7*day)
  await h.prompt(); assert.deepEqual(h.current(),primary)
  assert.match((await h.status()).text,/Monthly  \$0\.00 \/ \$240\.00/)
  h.dispose()
})
test("live identity is required; malformed data and account switches do not reuse old cooldown",async()=>{
  const h=await setup()
  h.claudeResult=spend(0)
  await h.prompt(); assert.deepEqual(h.current(),primary)
  await h.retry(primary,429,true,"kinsho")
  assert.deepEqual(h.current(),fallback)
  const keys=[...h.stored.keys()].filter(k=>k.startsWith("budget-auto-outage/"))
  assert.equal(keys.length,1)
  h.claudeResult=spend(0,240,b); h.tick()
  await h.prompt(); assert.deepEqual(h.current(),primary)
  h.claudeResult=spend(0,240,null); h.tick()
  await h.prompt(); assert.deepEqual(h.current(),fallback)
  assert.match((await h.status()).text,/Account identity unavailable/)
  await h.run("quota-resize","claude-agent +5%")
  assert.match(h.notices.at(-1),/Cannot verify active subscription or account/)
  h.dispose()
})
test("refresh, pause and resume retain adjustment, re-evaluate selection and show new command results",async()=>{
  const h=await setup()
  h.claudeResult=spend(45)
  await h.run("quota-resize","claude-agent +5%")
  const key=[...h.stored.keys()].find(k=>k.startsWith("quota-resize/"))
  await h.run("quota-refresh")
  assert.match(h.notices.at(-1),/accrued usage and adjustments preserved/)
  await h.run("quota-pause")
  const reads=h.claudeReads
  await h.prompt(); await h.run("quota-resize","claude-agent -5%")
  assert.equal(h.claudeReads,reads)
  assert.equal(h.stored.get(key).delta,5)
  await h.run("quota-resume")
  assert.match(h.notices.at(-1),/Paused → active/)
  await h.run("quota-resize","reset")
  assert.equal(h.stored.has(key),false)
  assert.deepEqual(h.current(),fallback)
  h.dispose()
})
test("account fingerprint does not expose raw identity and declines unidentified workspace accounts",()=>{
  assert.notEqual(a,b); assert.match(a,/^[0-9a-f]{64}$/); assert.doesNotMatch(a,/example|org1/)
  assert.equal(accountFingerprint("claude",{loggedIn:true,email:"a@example.test"}),null)
  assert.equal(accountFingerprint("codex",{type:"chatgpt",email:"a@example.test",planType:"team"}),null)
  assert.notEqual(accountFingerprint("codex",{type:"chatgpt",email:"a@example.test",planType:"team",workspaceId:"x"}),
    accountFingerprint("codex",{type:"chatgpt",email:"a@example.test",planType:"team",workspaceId:"y"}))
})

test("Claude CLI verifies account identity on both sides of the no-prompt get_usage request", async()=>{
  const {readClaudeLimits}=await import("../src/claude.js")
  const {execFile}=await import("node:child_process")
  const peer=new URL("./claude-peer.js",import.meta.url)
  const calls=[]
  const run=(command,args,options,callback)=>{
    assert.equal(command,"claude")
    calls.push(args[0])
    assert.equal(options.shell,false)
    const actual=args[0]==="auth"?args:["ok"]
    return execFile(process.execPath,[peer.pathname,...actual],options,callback)
  }
  const value=await readClaudeLimits({identify:true,timeoutMs:3000,run})
  assert.deepEqual(calls,["auth","-p","auth"])
  assert.match(value.quotaAccount,/^[a-f0-9]{64}$/)
  assert.doesNotMatch(JSON.stringify(value),/fixture@example|fixture-org/)
  let auth=0
  const race=(command,args,options,callback)=>{
    if (args[0]==="auth") {
      queueMicrotask(()=>callback(null,JSON.stringify({loggedIn:true,authMethod:"claude.ai",email:"a@example.test",orgId:"org"+(++auth)})))
      return {}
    }
    return run(command,args,options,callback)
  }
  await assert.rejects(readClaudeLimits({identify:true,timeoutMs:3000,run:race}),/account changed during quota lookup/)
})

test("provider account change after dispatch cannot attribute old quota failure to the new account",async()=>{
  const h=await setup()
  await h.prompt(); await h.dispatch()
  h.tick(); h.claudeResult=spend(0,240,b)
  await h.status()
  await h.retry(primary,429,true,"kinsho")
  await h.prompt()
  assert.deepEqual(h.current(),primary)
  const key=[...h.stored.keys()].find(k=>k.startsWith("budget-auto-outage/"))
  assert.ok(decodeURIComponent(key).includes(a))
  assert.ok(!decodeURIComponent(key).includes(b))
  h.dispose()
})
test("passive recovery detects account switch at poll interval without starting a request",async()=>{
  const h=await setup({backgroundRecovery:true})
  h.claudeResult=spend(204)
  await h.prompt(); assert.deepEqual(h.current(),fallback)
  assert.equal(h.stored.get("budget-wake/kinsho").due,monday+1000)
  h.at=monday+1000; h.claudeResult=session()
  await h.runTimers()
  assert.deepEqual(h.current(),primary)
  assert.equal(h.probes.length,0)
  h.dispose()
})

test("global reset clears inactive-account adjustments too",async()=>{
  const h=await setup()
  await h.run("quota-resize","claude-agent +5%")
  h.claudeResult=spend(0,240,b); h.tick()
  await h.run("quota-resize","claude-agent -3%")
  assert.equal([...h.stored.keys()].filter(k=>k.startsWith("quota-resize/")).length,2)
  await h.run("quota-resize","reset")
  assert.equal([...h.stored.keys()].filter(k=>k.startsWith("quota-resize/")).length,0)
  assert.match(h.notices.at(-1),/Additional stored adjustments cleared 1/)
  h.dispose()
})
test("overlapping dispatch waits for resize and cannot bypass a newly reduced allowance",async()=>{
  const h=await setup()
  h.claudeResult=spend(40)
  await h.prompt()
  const pending=[]
  h.claudeReader=()=>new Promise(resolve=>pending.push(resolve))
  h.tick()
  const until=async n=>{for(let i=0;i<200&&pending.length<n;i++) await new Promise(r=>setImmediate(r));assert.equal(pending.length,n)}
  const dispatch=h.dispatch().then(()=>null,e=>e)
  await until(1)
  const resized=h.run("quota-resize","claude-agent -5%")
  await until(2)
  pending[1](spend(40))
  pending[0](spend(40))
  await resized
  const error=await dispatch
  assert.ok(error instanceof Error)
  assert.match(error.message,/Quota changed before dispatch|blocked/)
  assert.deepEqual(h.current(),fallback)
  h.dispose()
})
