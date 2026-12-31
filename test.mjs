// Offline tests: every hook, with fetch stubbed. No key, no network.
//
//   node test.mjs

import assert from "node:assert/strict"
import { NumesPlugin, _internal } from "./index.mjs"

const { nextReset, accountsOf, keyName, requestDeviceCode, waitForGrant } = _internal

const realFetch = globalThis.fetch
const calls = []
const callsByUrl = (part) => calls.filter((c) => c.url.includes(part))

function stub(routes) {
  calls.length = 0
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    const headers = new Headers(init?.headers)
    calls.push({ url, method: init?.method ?? "GET", headers, body: init?.body })
    for (const [part, handler] of Object.entries(routes)) {
      if (url.includes(part)) {
        const out = typeof handler === "function" ? handler(url, init) : handler
        return new Response(JSON.stringify(out.body ?? out), { status: out.status ?? 200 })
      }
    }
    return new Response(JSON.stringify({ error: { code: 404, message: "no stub for " + url } }), { status: 404 })
  }
}

const json = (body, status = 200) => ({ body, status })
const account = (key) => ({ type: "api", key })

const MODELS = {
  data: [
    {
      id: "openai/gpt-6-luna",
      name: "GPT-6 Luna",
      context_length: 1047576,
      maximum_output_length: 32768,
      billing_currency: "USD",
      architecture: {
        modality: "text+image->text",
        input_modalities: ["text", "image"],
        output_modalities: ["text"],
        tokenizer: "GPT",
      },
      pricing: { prompt: "0.0000001", completion: "0.0000004", request: "0", input_cache_read: "0.000000025" },
      supported_parameters: ["max_tokens", "temperature", "tools", "tool_choice"],
      reasoning: { supported_efforts: ["low", "high"] },
      top_provider: { context_length: 1047576, max_completion_tokens: 32768, is_moderated: false },
    },
    {
      id: "deepseek/flash:free",
      name: "DeepSeek Flash",
      context_length: 200000,
      maximum_output_length: null,
      billing_currency: "USD",
      architecture: { input_modalities: ["text"], output_modalities: ["text"] },
      pricing: { prompt: "0", completion: "0", request: "0" },
      supported_parameters: ["tools"],
      top_provider: { context_length: 200000, max_completion_tokens: null },
    },
    {
      id: "black-forest/flux-image",
      name: "FLUX Image",
      architecture: { input_modalities: ["text"], output_modalities: ["image"] },
      pricing: { prompt: "0", completion: "0" },
    },
    {
      id: "openai/text-embed-3",
      name: "Text Embedding 3",
      embeddings: true,
      architecture: { input_modalities: ["text"], output_modalities: ["embeddings"] },
      pricing: { prompt: "0.00000002", completion: "0" },
    },
  ],
}

// ── 1. config: the provider exists and is never empty before sign-in ────────
{
  const plugin = await NumesPlugin({ client: {} }, {})
  const cfg = {}
  await plugin.config(cfg)
  const provider = cfg.provider.numes
  assert.ok(provider, "provider numes is declared")
  assert.equal(provider.api, "https://api.numes.ai/api/v1")
  assert.equal(provider.npm, "@ai-sdk/openai-compatible")
  assert.ok(Object.keys(provider.models).length > 0, "config.models is not empty before login")
  const seed = provider.models["openai-gpt-6-luna"]
  assert.equal(seed.tool_call, true, "config static models use tool_call, not toolcall")
  assert.deepEqual(seed.modalities, { input: ["text", "image"], output: ["text"] })
  console.log("ok 1  config: provider + non-empty seed models")
}

// ── 2. provider.models: live list, flat ids, honest capabilities ────────────
{
  const plugin = await NumesPlugin({}, {})
  stub({ "/models": json(MODELS) })
  const listed = await plugin.provider.models({ models: {} }, { auth: account("sk-test") })
  const ids = Object.keys(listed)
  assert.deepEqual(ids.sort(), ["deepseek-flash:free", "openai-gpt-6-luna"], "image + embedding models dropped")
  assert.equal(listed["openai-gpt-6-luna"].api.id, "openai/gpt-6-luna", "upstream id keeps its slash")
  assert.equal(listed["openai-gpt-6-luna"].limit.context, 1047576)
  assert.equal(listed["openai-gpt-6-luna"].limit.output, 32768)
  assert.equal(listed["openai-gpt-6-luna"].capabilities.input.image, true, "input.image is a boolean")
  assert.equal(listed["openai-gpt-6-luna"].capabilities.toolcall, true)
  assert.equal(listed["openai-gpt-6-luna"].capabilities.output.image, false)
  assert.equal(listed["openai-gpt-6-luna"].cost.input, 0.1, "cost is per 1M tokens")
  assert.equal(listed["openai-gpt-6-luna"].cost.cache.read, 0.025)
  assert.equal(listed["openai-gpt-6-luna"].free, undefined, "a priced model is not free")
  assert.equal(listed["deepseek-flash:free"].free, true, "an unpriced model is free")
  assert.equal(listed["deepseek-flash:free"].capabilities.input.image, false)
  assert.equal(callsByUrl("/models")[0].headers.get("authorization"), "Bearer sk-test")
  console.log("ok 2  provider.models: mapping, capabilities, free, auth header")
}

// ── 3. usage: a key with a monthly cap ─────────────────────────────────────
{
  const plugin = await NumesPlugin({}, {})
  stub({
    "/key": json({
      data: {
        hash: "abc",
        label: "sk-...-v1-3f9a...c21e",
        name: "magpie",
        billing_currency: "USD",
        disabled: false,
        limit: 25,
        limit_remaining: 18.5,
        limit_reset: "monthly",
        usage: 6.5,
        usage_daily: 0.31,
        usage_weekly: 2.07,
        usage_monthly: 6.5,
        expires_at: null,
        is_management_key: false,
      },
    }),
  })
  const usage = await plugin.auth.usage(async () => account("sk-test"))
  const cap = usage.windows.find((w) => w.name.startsWith("key 额度"))
  assert.ok(cap, "a limit produces a routed window")
  assert.equal(cap.used, 26, "used is a finite percentage")
  assert.equal(cap.limit, 25)
  assert.equal(cap.amount, 6.5)
  assert.equal(cap.unit, "USD")
  assert.ok(cap.resetsAt > new Date().toISOString(), "resetsAt is a future UTC boundary")
  assert.equal(cap.span, 2592000)
  const daily = usage.windows.find((w) => w.name === "今日用量")
  assert.equal(daily.used, undefined, "display-only windows carry no used")
  assert.match(daily.display, /0\.31/)
  assert.equal(usage.plan, "magpie")
  assert.equal(usage.signIn, undefined)
  console.log("ok 3  usage: capped key → routed window + display-only daily")
}

// ── 4. usage: no cap → known 0% routing window + display-only daily ────────
{
  const plugin = await NumesPlugin({}, {})
  stub({
    "/key": json({ data: { label: "sk-x", name: "no-cap", billing_currency: "BTC", limit: null, limit_remaining: null, usage: 12, usage_daily: 3, usage_monthly: 9, is_management_key: false } }),
  })
  const usage = await plugin.auth.usage(async () => account("sk-test"))
  assert.equal(usage.windows.length, 2)
  const cap = usage.windows.find((w) => w.name === "key 额度")
  assert.equal(cap.used, 0, "uncapped key is a real 0% reading, not unknown")
  assert.match(cap.display, /无限额度/)
  const daily = usage.windows.find((w) => w.name === "今日用量")
  assert.equal(daily.used, undefined, "daily spend stays display-only")
  assert.match(daily.display, /sats/, "BTC keys display in sats")
  console.log("ok 4  usage: uncapped key reports known 0% without faking a limit")
}

// ── 5. usage: a management key also reads the account balance ──────────────
{
  const plugin = await NumesPlugin({}, { currency: "usd" })
  stub({
    "/key": json({ data: { label: "mk-x", name: "admin", limit: null, usage: 0, usage_daily: 0, is_management_key: true, billing_currency: undefined } }),
    "/credits": json({ data: { currency: "USD", total_credits: 50, total_usage: 12.75 } }),
  })
  const usage = await plugin.auth.usage(async () => account("mk-test"))
  const balance = usage.windows.find((w) => w.name === "账户余额")
  assert.ok(balance, "management key shows the account balance")
  assert.match(balance.display, /37\.25/)
  assert.ok(callsByUrl("/credits")[0].url.endsWith("currency=USD"), "currency comes from the plugin option")
  console.log("ok 5  usage: management key reads /credits")
}

// ── 6. usage: a refused key asks for a new sign-in, not a retry loop ───────
{
  const plugin = await NumesPlugin({}, {})
  stub({ "/key": json({ error: { code: 401, message: "invalid credentials" } }, 401) })
  const usage = await plugin.auth.usage(async () => account("sk-dead"))
  assert.equal(usage.signIn, "expired")
  console.log("ok 6  usage: 401 → signIn expired")
}

// ── 7. loader: bearer + base URL, and nothing invented ─────────────────────
{
  const plugin = await NumesPlugin({}, {})
  stub({ "/chat/completions": json({ ok: true }) })
  const loader = await plugin.auth.loader(async () => account("sk-live"))
  assert.equal(loader.baseURL, "https://api.numes.ai/api/v1")
  const res = await loader.fetch("https://api.numes.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  })
  assert.equal(res.status, 200)
  const sent = callsByUrl("/chat/completions")[0]
  assert.equal(sent.headers.get("authorization"), "Bearer sk-live")
  assert.equal(sent.headers.get("content-type"), "application/json")
  console.log("ok 7  loader: bearer injected, base URL exposed")
}

// ── 8. chat.headers: one upstream session per magpie session ───────────────
{
  const plugin = await NumesPlugin({}, {})
  const mine = { headers: {} }
  await plugin["chat.headers"]({ model: { providerID: "numes" }, sessionID: "ses_1" }, mine)
  assert.equal(mine.headers["x-session-id"], "ses_1")
  const other = { headers: {} }
  await plugin["chat.headers"]({ model: { providerID: "freecode" }, sessionID: "ses_1" }, other)
  assert.equal(other.headers["x-session-id"], undefined, "other providers are left alone")
  console.log("ok 8  chat.headers: sticky session, scoped to numes")
}

// ── 9. reset boundaries are UTC and never in the past ─────────────────────
{
  const now = new Date("2026-12-28T06:08:00Z") // a Monday
  assert.equal(nextReset("daily", now), "2026-12-29T00:00:00.000Z")
  assert.equal(nextReset("weekly", now), "2027-01-04T00:00:00.000Z", "Monday already → next Monday")
  assert.equal(nextReset("monthly", now), "2027-01-01T00:00:00.000Z")
  assert.equal(nextReset(null, now), undefined)
  const midweek = new Date("2026-12-30T23:59:00Z")
  assert.equal(nextReset("weekly", midweek), "2027-01-04T00:00:00.000Z")
  console.log("ok 9  nextReset: UTC boundaries")
}

// ── 10. device sign-in: the vendor's own client, not a client of ours ──────
{
  stub({
    "/auth/device": json({
      device_code: "dev_1",
      user_code: "ABCD-EFGH",
      verification_uri: "https://auth.numes.ai/realms/numes/device",
      verification_uri_complete: "https://auth.numes.ai/realms/numes/device?user_code=ABCD-EFGH",
      expires_in: 600,
      interval: 5,
    }),
  })
  const device = await requestDeviceCode()
  assert.equal(device.device_code, "dev_1")
  const sent = callsByUrl("/auth/device")[0]
  assert.equal(sent.method, "POST")
  const form = new URLSearchParams(String(sent.body))
  assert.equal(form.get("client_id"), _internal.DEVICE_CLIENT, "uses numes-cli-device")
  assert.match(form.get("scope"), /offline_access/, "offline_access so a re-login refreshes")
  console.log("ok 10 device code: client_id + scope")
}

// ── 11. full browser login: approve → mint a key → verify it ──────────────
{
  const plugin = await NumesPlugin({}, {})
  stub({
    "/protocol/openid-connect/auth/device": json({
      device_code: "dev_2",
      user_code: "ZZZZ-YYYY",
      verification_uri: "https://auth.numes.ai/realms/numes/device",
      verification_uri_complete: "https://auth.numes.ai/realms/numes/device?user_code=ZZZZ-YYYY",
      expires_in: 600,
      interval: 5,
    }),
    "/protocol/openid-connect/token": json({ access_token: "jwt_abc", refresh_token: "ref_1", expires_in: 300 }),
    "/app/v1/accounts/acc_1/keys": (url, init) => {
      const body = JSON.parse(String(init.body))
      assert.equal(body.billing_currency, "USD")
      assert.match(body.name, /^magpie /)
      return json({ data: { hash: "h1" }, key: "sk-minted" }, 201)
    },
    "/app/v1/accounts": json({
      data: [
        { id: "acc_1", name: "Example User", email: "user@example.com", currency: "USD" },
        { id: "acc_2", name: "Team", currency: "BTC" },
      ],
    }),
    "/api/v1/key": json({ data: { hash: "h1", label: "sk-…", name: keyName(), billing_currency: "USD" } }),
  })

  const method = plugin.auth.methods[0]
  assert.equal(method.type, "oauth")
  const flow = await method.authorize()
  assert.match(flow.url, /user_code=ZZZZ-YYYY/, "magpie opens the approval page")
  assert.match(flow.instructions, /ZZZZ-YYYY/, "the code is shown in the instructions")
  assert.equal(flow.method, "auto")

  const result = await flow.callback(undefined, {})
  assert.equal(result.type, "success")
  assert.equal(result.key, "sk-minted", "the minted key is what magpie stores")
  assert.equal(result.access, "sk-minted", "and the oauth slot holds the same key")
  assert.equal(result.refresh, undefined, "no oauth refresh token magpie might spend")
  assert.equal(result.accountId, "user@example.com", "the card shows a human name")
  assert.equal(result.uid, "acc_1")
  assert.equal(result.metadata.billing_currency, "USD")
  assert.equal(callsByUrl("/app/v1/accounts")[0].headers.get("authorization"), "Bearer jwt_abc")
  const created = callsByUrl("/app/v1/accounts/acc_1/keys")[0]
  assert.equal(created.headers.get("authorization"), "Bearer jwt_abc", "the session token creates it")
  console.log("ok 11 browser login: approve → list accounts → mint → verify")
}

// ── 12. a session the console refuses fails the login, not the chat ────────
{
  const plugin = await NumesPlugin({}, {})
  stub({
    "/protocol/openid-connect/auth/device": json({ device_code: "dev_3", user_code: "AAAA-BBBB", expires_in: 600, interval: 5 }),
    "/protocol/openid-connect/token": json({ access_token: "jwt_bad", refresh_token: "ref_2" }),
    "/app/v1/accounts": json({ title: "authentication required", status: 401 }, 401),
  })
  const flow = await plugin.auth.methods[0].authorize()
  const result = await flow.callback(undefined, {})
  assert.equal(result.type, "failed")
  assert.match(result.error, /账号列表/)
  console.log("ok 12 refused session → clear failure")
}

// ── 13. a refused approval is reported, and nothing is stored ─────────────
{
  const plugin = await NumesPlugin({}, {})
  stub({
    "/protocol/openid-connect/auth/device": json({ device_code: "dev_4", user_code: "CCCC-DDDD", expires_in: 600, interval: 5 }),
    "/protocol/openid-connect/token": json({ error: "access_denied", error_description: "User denied the request" }, 400),
  })
  const flow = await plugin.auth.methods[0].authorize()
  const result = await flow.callback(undefined, {})
  assert.equal(result.type, "failed")
  assert.match(result.error, /denied/i)
  console.log("ok 13 denied approval → failure with the vendor's reason")
}

// ── 14. accounts parsing is tolerant, and ids are not names ───────────────
{
  assert.deepEqual(
    accountsOf({ data: [{ account_id: "a1", display_name: "Me" }] }),
    [{ id: "a1", name: "Me", email: "", currency: "" }],
  )
  assert.deepEqual(accountsOf([{ id: "a2" }]), [{ id: "a2", name: "", email: "", currency: "" }])
  assert.deepEqual(accountsOf({ nope: 1 }), [])
  assert.deepEqual(accountsOf({ accounts: [{ id: "" }, { slug: "s1" }] }), [{ id: "s1", name: "", email: "", currency: "" }])
  console.log("ok 14 accountsOf: shapes, and blank ids dropped")
}

// ── 15. a browser account is read from `access` too, and gets refreshed ────
{
  const plugin = await NumesPlugin({}, {})
  stub({ "/api/v1/key": json({ data: { label: "sk-…", name: "magpie", limit: null, usage_daily: 1, is_management_key: false } }) })
  const usage = await plugin.auth.usage(async () => ({ type: "oauth", access: "sk-from-login", refresh: "ref" }))
  assert.equal(callsByUrl("/api/v1/key")[0].headers.get("authorization"), "Bearer sk-from-login")
  assert.ok(usage.windows.length > 0, "an oauth account reads its key window like a pasted key")
  console.log("ok 15 oauth account: `access` is the bearer")
}

// ── 16. waitForGrant: pending is not an error, refusal is ─────────────────
{
  let n = 0
  stub({
    "/protocol/openid-connect/token": () => {
      n += 1
      return n === 1
        ? json({ error: "authorization_pending" }, 400)
        : json({ access_token: "jwt_ok", refresh_token: "ref_3" })
    },
  })
  const granted = await waitForGrant({ device_code: "d", expires_in: 600, interval: 0 })
  assert.equal(granted.ok, true)
  assert.equal(granted.tokens.access_token, "jwt_ok")
  assert.equal(n, 2, "polled until approved")
  console.log("ok 16 waitForGrant: pending → approved")
}

globalThis.fetch = realFetch
console.log("\nall tests passed")
