// numes (numes.ai) for magpie and OpenCode.
//
// Numes is an OpenAI-compatible marketplace gateway: one base URL
// (https://api.numes.ai/api/v1), one Bearer inference key, and every model is
// addressed as `author/slug`.
//
// Sign-in is the same flow Numes' own CLI uses: its accounts live in Keycloak
// (realm `numes`), and the public `numes-cli-device` client has the device
// grant turned on — so the browser approval here is the vendor's own, not a
// reimplementation. Once approved, the session token mints one inference key
// per login on the account API (`/app/v1/accounts/{id}/keys`, the endpoint
// `numes auth key set --create` uses), and that key is what magpie stores and
// sends. Pasting a key by hand stays available for anyone who already has one.
//
// Hooks used:
//   config           the provider plus one documented model, so the list is
//                    never empty before anyone signs in
//   auth.methods     browser sign-in (device grant → mint a key), or paste one
//   auth.loader      per-request base URL and Bearer key
//   auth.usage       the key's own window from GET /key (+ account balance
//                    when the key is a management key)
//   provider.models  the models the key can use right now
//   chat.headers     one upstream session per magpie session

const ID = "numes"
const NAME = "Numes"
const SITE = "https://numes.ai"

const env = (name, fallback) => {
  const v = process.env[name]?.trim()
  return v ? v.replace(/\/+$/, "") : fallback
}
const API = () => env("NUMES_BASE_URL", "https://api.numes.ai/api/v1")
const AUTH = () => env("NUMES_AUTH_ORIGIN", "https://auth.numes.ai")
const OIDC = () => `${AUTH()}/realms/numes/protocol/openid-connect`
// The CLI's public device client; the same one `numes auth login
// --login-method device` uses, so no client registration of our own.
const DEVICE_CLIENT = "numes-cli-device"
const DEVICE_SCOPE = "openid profile email offline_access"
const KEY = () => env("NUMES_API_KEY", "")
const originOf = (url) => {
  try {
    return new URL(url).origin
  } catch {
    return String(url).replace(/\/+$/, "")
  }
}
// The console/account API: a Keycloak session token, not an `sk-` key. This is
// where Numes' CLI lists accounts and creates the key `numes run` uses.
const appApiOf = (apiUrl) => `${originOf(apiUrl)}/app/v1`

const option = (options, name) => {
  const v = options?.[name]
  return typeof v === "string" && v.trim() !== "" ? v.trim() : undefined
}

const toNum = (v) => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN
  return Number.isFinite(n) ? n : null
}

// Keys are `sk-` (inference) or `mk-` (management). A pasted key lands in
// `key`; a browser sign-in lands in `access` — both are the same Bearer, so
// read either and let /key say whether it is any good.
const keyOf = (a) => String(a?.key ?? a?.access ?? "").trim()
const headersOf = (key) => ({ authorization: `Bearer ${key}`, accept: "application/json" })

const money = (currency, value, digits = 4) => {
  const n = toNum(value)
  if (n === null) return undefined
  if (currency === "BTC") return `${n.toFixed(0)} sats`
  return `$${n.toFixed(digits)}`
}

// The window a key's `limit_reset` names, as the next UTC boundary Numes
// resets it on (daily 00:00, weekly Monday 00:00, monthly the 1st).
const RESET_SPAN = { daily: 86400, weekly: 604800, monthly: 2592000 }
function nextReset(reset, now = new Date()) {
  if (reset === "daily") {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString()
  }
  if (reset === "weekly") {
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
    const add = (8 - day.getUTCDay()) % 7 || 7 // next Monday, never today
    day.setUTCDate(day.getUTCDate() + add)
    return day.toISOString()
  }
  if (reset === "monthly") {
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString()
  }
  return undefined
}

// numes.ai serves the documented example model at /docs; it is what the
// provider shows before a key is signed in, and it is replaced by the
// account's real list the first time /models answers.
const SEED_MODELS = {
  "openai-gpt-6-luna": {
    name: "GPT-6 Luna",
    apiId: "openai/gpt-6-luna",
    context: 1047576,
    output: 32768,
  },
}

// `provider.models` hands back OpenCode's Model shape (`toolcall`, and a
// `capabilities` block), while `config` takes the flatter one (`tool_call`).
function seedEntry(id, seed) {
  return {
    id,
    name: seed.name,
    api: { id: seed.apiId ?? seed.id ?? id },
    limit: { context: seed.context, output: seed.output },
    attachment: true,
    reasoning: false,
    tool_call: true,
    modalities: { input: ["text", "image"], output: ["text"] },
  }
}

// magpie splits a model key on "/", so an upstream `author/slug` id would read
// as another provider. Keep a flat key and send the real id through `api.id`.
function flatId(rawId, taken) {
  let id = rawId.replace(/\//g, "-")
  if (!taken.has(id)) return id
  let n = 2
  while (taken.has(`${id}-${n}`)) n += 1
  id = `${id}-${n}`
  return id
}

function modelEntry(rawId, m, taken) {
  const id = flatId(rawId, taken)
  const mod = m?.architecture ?? {}
  const inputs = Array.isArray(mod.input_modalities) ? mod.input_modalities : ["text"]
  const outputs = Array.isArray(mod.output_modalities) ? mod.output_modalities : ["text"]
  const context = toNum(m?.context_length) ?? toNum(m?.top_provider?.context_length)
  const output = toNum(m?.maximum_output_length) ?? toNum(m?.top_provider?.max_completion_tokens)
  const prompt = toNum(m?.pricing?.prompt)
  const completion = toNum(m?.pricing?.completion)

  const entry = {
    id,
    providerID: ID,
    name: String(m?.name ?? rawId),
    status: "active",
    api: { id: rawId },
    // Every flag a capability turns on has to be written out: an omitted
    // `input.image` is read as "the vendor never said" and falls back to a
    // models.dev vote by bare id, which guesses.
    capabilities: {
      reasoning: m?.reasoning != null,
      toolcall: (m?.supported_parameters ?? []).includes("tools"),
      attachment: inputs.some((x) => x === "image" || x === "file" || x === "audio"),
      temperature: (m?.supported_parameters ?? []).includes("temperature"),
      input: {
        text: inputs.includes("text"),
        image: inputs.includes("image"),
        audio: inputs.includes("audio"),
        video: inputs.includes("video"),
        pdf: inputs.includes("file"),
      },
      output: { text: outputs.includes("text"), image: outputs.includes("image"), audio: outputs.includes("audio") },
    },
  }
  if (context || output) {
    entry.limit = {}
    if (context) entry.limit.context = context
    if (output) entry.limit.output = output
  }
  // `free` is the vendor's own statement: a `:free` endpoint, or a model whose
  // prompt and completion prices are both zero. Never inferred from anything
  // else — a priced-but-included model must not enter the Free first tier.
  if (rawId.endsWith(":free") || (prompt === 0 && completion === 0)) entry.free = true
  if (prompt !== null || completion !== null) {
    const cacheRead = toNum(m?.pricing?.input_cache_read)
    const cacheWrite = toNum(m?.pricing?.input_cache_write)
    // Numes quotes per token; magpie's cost is per million, rounded so a
    // 0.0000001 prompt price does not show up as 0.09999999999999999.
    const perM = (p) => Number(((p ?? 0) * 1_000_000).toFixed(6))
    entry.cost = {
      input: perM(prompt),
      output: perM(completion),
      cache: { read: perM(cacheRead), write: perM(cacheWrite) },
    }
  }
  taken.add(id)
  return entry
}

// Models whose output is not text (image / audio / embeddings only) have no
// place in a chat model list: picking one would answer 400 at send time.
const isChatModel = (m) => {
  if (m?.embeddings === true) return false
  const outputs = m?.architecture?.output_modalities
  if (Array.isArray(outputs) && outputs.length > 0) return outputs.includes("text")
  return true
}

async function getJson(url, key, { signal, timeout = 15_000 } = {}) {
  const res = await fetch(url, {
    headers: headersOf(key),
    signal: signal ? anySignal(signal, AbortSignal.timeout(timeout)) : AbortSignal.timeout(timeout),
  })
  const body = await res.json().catch(() => undefined)
  if (!res.ok) {
    const error = new Error(body?.error?.message ?? `numes ${res.status}`)
    error.status = res.status
    error.body = body
    throw error
  }
  return body
}

function anySignal(...signals) {
  const live = signals.filter(Boolean)
  if (live.length === 1) return live[0]
  if (typeof AbortSignal.any === "function") return AbortSignal.any(live)
  const controller = new AbortController()
  for (const s of live) {
    if (s.aborted) {
      controller.abort(s.reason)
      break
    }
    s.addEventListener("abort", () => controller.abort(s.reason), { once: true })
  }
  return controller.signal
}

/* ------------------------------------------------------------------ */
/* sign-in                                                             */
/* ------------------------------------------------------------------ */

const messageOf = (error) => {
  const body = error?.body
  return body?.title ?? body?.error?.message ?? body?.message ?? error?.message ?? String(error)
}

async function postForm(url, form, { signal, timeout = 20_000 } = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form),
    signal: signal ? anySignal(signal, AbortSignal.timeout(timeout)) : AbortSignal.timeout(timeout),
  })
  const body = await res.json().catch(() => undefined)
  return { res, body }
}

// The console API answers in RFC-9457 problem JSON with a Keycloak token, so
// its errors read differently from the gateway's.
async function callApp(url, jwt, { method = "GET", body, signal, timeout = 20_000 } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${jwt}`,
      accept: "application/json",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: signal ? anySignal(signal, AbortSignal.timeout(timeout)) : AbortSignal.timeout(timeout),
  })
  const payload = await res.json().catch(() => undefined)
  if (!res.ok) {
    const error = new Error(payload?.detail ?? payload?.title ?? `numes ${res.status}`)
    error.status = res.status
    error.body = payload
    throw error
  }
  return payload
}

async function requestDeviceCode({ signal } = {}) {
  const { res, body } = await postForm(`${OIDC()}/auth/device`, { client_id: DEVICE_CLIENT, scope: DEVICE_SCOPE }, { signal })
  if (!res.ok || typeof body?.device_code !== "string") {
    throw new Error(body?.error_description ?? body?.error ?? `numes device code ${res.status}`)
  }
  return body
}

// Keycloak's device grant: `authorization_pending` until the browser approves,
// `slow_down` to back off, anything else is final.
async function waitForGrant(device, { signal, startedAt = Date.now() } = {}) {
  const expiresAt = startedAt + (Number(device.expires_in) || 600) * 1000
  let interval = Math.max(Number(device.interval) || 5, 2) * 1000
  while (Date.now() < expiresAt) {
    signal?.throwIfAborted()
    const { res, body } = await postForm(
      `${OIDC()}/token`,
      { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: device.device_code, client_id: DEVICE_CLIENT },
      { signal },
    )
    if (res.ok && typeof body?.access_token === "string") return { ok: true, tokens: body }
    if (body?.error === "slow_down") interval += 5_000
    else if (body?.error && body.error !== "authorization_pending") {
      return { ok: false, error: body.error_description ?? body.error }
    }
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
  return { ok: false, error: "浏览器里没有及时批准（设备码过期了），再登录一次" }
}

// Accounts you can bill: the personal one, plus any organization you belong to
// (the same list `numes account list` prints).
function accountsOf(body) {
  const raw = Array.isArray(body?.data) ? body.data : Array.isArray(body?.accounts) ? body.accounts : Array.isArray(body) ? body : []
  return raw
    .map((a) => (a && typeof a === "object" ? a : null))
    .filter(Boolean)
    .map((a) => ({
      id: String(a.id ?? a.account_id ?? a.accountId ?? a.slug ?? "").trim(),
      name: String(a.name ?? a.display_name ?? a.displayName ?? a.email ?? "").trim(),
      email: typeof a.email === "string" ? a.email : "",
      currency: typeof a.currency === "string" ? a.currency.toUpperCase() : "",
    }))
    .filter((a) => a.id !== "")
}

// A minted key is permanent and is the only thing magpie will send, so it gets
// a name that says who made it and when.
function keyName(now = new Date()) {
  const day = now.toISOString().slice(0, 10)
  return `magpie ${day}`
}

async function createInferenceKey(jwt, appApi, accountId, { currency, signal, name } = {}) {
  const url = `${appApi}/accounts/${encodeURIComponent(accountId)}/keys`
  const attempts = [{ name, billing_currency: currency, limit: null }, { name, billing_currency: currency }, { name }]
  let last
  for (const body of attempts) {
    try {
      const payload = await callApp(url, jwt, { method: "POST", body, signal })
      // One-time secret: `key`, or `data.key` in the console's envelope.
      const secret = payload?.key ?? payload?.data?.key ?? payload?.secret ?? payload?.data?.secret
      if (typeof secret === "string" && secret.trim() !== "") return secret.trim()
      last = new Error("创建成功但没有返回 key")
    } catch (error) {
      last = error
      // 401/403 will not get better with another body; 400/422 might.
      if (error?.status === 401 || error?.status === 403) break
    }
  }
  throw last ?? new Error("创建 key 失败")
}

/* ------------------------------------------------------------------ */

export const NumesPlugin = async ({ client } = {}, options = {}) => {
  const api = option(options, "api")?.replace(/\/+$/, "") ?? API()
  const appApi = appApiOf(api)
  // The account a login should bill, when the user belongs to more than one.
  const accountOption = option(options, "account")
  // /credits needs exactly one currency; an `sk-` key already carries its own,
  // so this only decides what a management key reports and what a minted key
  // is billed in.
  const currencyOption = (option(options, "currency") ?? "USD").toUpperCase()

  const keyFor = async (getAuth) => {
    const account = await getAuth().catch(() => undefined)
    return keyOf(account) || KEY()
  }

  // Sign in with the browser, then mint the key magpie stores: the token is
  // only good for the console API, so it never reaches an inference request.
  const mintFromSession = async (tokens, { signal } = {}) => {
    const jwt = tokens.access_token
    let accounts
    try {
      accounts = accountsOf(await callApp(`${appApi}/accounts`, jwt, { signal }))
    } catch (error) {
      return { type: "failed", error: `登录成功，但读不到账号列表：${messageOf(error)}` }
    }
    if (accounts.length === 0) return { type: "failed", error: "这个账号下没有可用的账户" }

    const chosen =
      (accountOption && accounts.find((a) => a.id === accountOption || a.name === accountOption)) ||
      accounts.find((a) => a.currency === currencyOption) ||
      accounts[0]

    let key
    try {
      key = await createInferenceKey(jwt, appApi, chosen.id, {
        currency: chosen.currency || currencyOption,
        name: keyName(),
        signal,
      })
    } catch (error) {
      const hint =
        error?.status === 401 || error?.status === 403
          ? "登录状态被拒（可能需要重新批准）"
          : error?.status === 402
            ? "账户余额不足"
            : "建 key 失败"
      return { type: "failed", error: `${hint}：${messageOf(error)}。也可以先用「粘贴 key」那个方式登录。` }
    }

    // A key that cannot answer /key is not a key; fail here rather than let
    // every later request 401.
    let currency = chosen.currency || currencyOption
    try {
      const probe = await getJson(`${api}/key`, key, { signal })
      const reported = probe?.data?.billing_currency
      if (typeof reported === "string" && reported !== "") currency = reported
    } catch (error) {
      return { type: "failed", error: `刚建的 key 用不了：${messageOf(error)}` }
    }

    return {
      type: "success",
      // `key` is what the api method stores; `access` is what an oauth account
      // is read from. Both are this one `sk-`, so either shape works.
      key,
      access: key,
      // The card shows this, so it is the account's human name, not its id.
      ...(chosen.email || chosen.name ? { accountId: chosen.email || chosen.name } : {}),
      uid: chosen.id,
      metadata: {
        account: chosen.id,
        billing_currency: currency,
        key_name: keyName(),
        // Kept so a later re-login or re-mint stays on the same account.
        ...(typeof tokens.refresh_token === "string" ? { refresh: tokens.refresh_token } : {}),
      },
    }
  }

  return {
    // The provider, and one model so the list is not empty before sign-in.
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[ID] ??= {
        name: NAME,
        npm: "@ai-sdk/openai-compatible", // chat completions
        api,
        models: Object.fromEntries(Object.entries(SEED_MODELS).map(([id, seed]) => [id, seedEntry(id, seed)])),
      }
    },

    auth: {
      provider: ID,
      maxConcurrency: 4,
      methods: [
        {
          type: "oauth",
          label: "Numes 账号（浏览器登录，自动建一把 key）",
          async authorize() {
            const startedAt = Date.now()
            let device
            try {
              device = await requestDeviceCode()
            } catch (error) {
              return { type: "failed", error: `连不上 numes 的登录服务：${messageOf(error)}` }
            }
            return {
              url: device.verification_uri_complete ?? device.verification_uri,
              instructions: device.user_code
                ? `在打开的页面里批准这台设备，验证码是 ${device.user_code}。批准后这里会自动完成，并在你的 Numes 账号里建一把名为「${keyName()}」的推理 key。`
                : "在打开的页面里批准这台设备。批准后这里会自动完成。",
              method: "auto",
              async callback(_code, { signal } = {}) {
                const granted = await waitForGrant(device, { signal, startedAt })
                if (!granted.ok) return { type: "failed", error: granted.error }
                return await mintFromSession(granted.tokens, { signal })
              },
            }
          },
        },
        {
          type: "api",
          label: `已经有 key（推理 sk-… / 管理 mk-…，在 ${SITE}/dashboard/keys 生成）`,
          placeholder: "sk-…",
        },
      ],

      loader: async (getAuth) => {
        return {
          baseURL: api,
          fetch: async (input, init) => {
            const key = await keyFor(getAuth)
            if (key === "") return fetch(input, init)
            const headers = new Headers(init?.headers)
            headers.set("authorization", `Bearer ${key}`)
            return fetch(input, { ...init, headers })
          },
        }
      },

      // What the key itself reports: GET /key answers for inference and
      // management keys alike, so the card is never empty once signed in.
      async usage(getAuth, _provider, usageOptions = {}) {
        const key = await keyFor(getAuth)
        if (key === "") return { windows: [] }
        const { signal } = usageOptions
        try {
          const { data } = await getJson(`${api}/key`, key, { signal })
          if (!data) return { windows: [] }
          const currency = data.billing_currency ?? currencyOption
          const limit = toNum(data.limit)
          const remaining = toNum(data.limit_remaining)
          const used = toNum(data.usage)
          const windows = []

          if (limit !== null && limit > 0) {
            const spend = used ?? (remaining !== null ? Math.max(0, limit - remaining) : 0)
            const reset = typeof data.limit_reset === "string" ? data.limit_reset : undefined
            windows.push({
              name: reset ? `key 额度（${reset}）` : "key 额度",
              // `used` is the routing input: a spent key must not sort as full.
              used: Math.min(100 * (spend / limit), 999),
              amount: spend,
              limit,
              unit: currency === "BTC" ? "sats" : "USD",
              display: `${money(currency, spend, 2)} / ${money(currency, limit, 2)}`,
              ...(reset && RESET_SPAN[reset] ? { span: RESET_SPAN[reset] } : {}),
              ...(reset ? { resetsAt: nextReset(reset) } : {}),
            })
          } else {
            // /key reports limit: null for a key with no spending cap. A 0%
            // unbounded allowance is a real reading, not an unknown quota.
            windows.push({
              name: "key 额度",
              used: 0,
              display: "无限额度",
            })
          }

          // Daily spend is a fact about the key, not a share of anything, so
          // it is display-only: a window without `used` never steers routing.
          const daily = toNum(data.usage_daily)
          if (daily !== null) {
            windows.push({
              name: "今日用量",
              display: `${money(currency, daily, 2)} · 本月 ${money(currency, toNum(data.usage_monthly), 2) ?? "-"}`,
              aside: true,
            })
          }

          // A management key also sees the whole account balance.
          if (data.is_management_key === true) {
            try {
              const credits = await getJson(`${api}/credits?currency=${encodeURIComponent(currency)}`, key, {
                signal,
                timeout: 10_000,
              })
              const total = toNum(credits?.data?.total_credits)
              const spent = toNum(credits?.data?.total_usage)
              if (total !== null) {
                const balance = Math.max(0, total - (spent ?? 0))
                windows.push({
                  name: "账户余额",
                  display: `${money(currency, balance, 2)} 可用（已用 ${money(currency, spent ?? 0, 2)}）`,
                  aside: true,
                })
              }
            } catch {
              /* the key card is still useful without the account balance */
            }
          }

          return {
            plan: typeof data.name === "string" && data.name !== "" ? data.name : undefined,
            user: typeof data.label === "string" ? data.label : undefined,
            ...(data.disabled === true ? { error: "这把 key 已被停用" } : {}),
            windows,
          }
        } catch (error) {
          if (error?.status === 401) return { windows: [], signIn: "expired" }
          return { windows: [], error: error?.message ?? "额度查询失败" }
        }
      },
    },

    // The models this key can call right now, priced in the key's currency.
    provider: {
      id: ID,
      async models(provider, { auth, signal } = {}) {
        const key = keyOf(auth) || KEY()
        if (key === "") return provider.models
        let body
        try {
          body = await getJson(`${api}/models`, key, { signal })
        } catch {
          // A refused or offline key must not blank the provider: fall back to
          // what it had, and let the usage card say what went wrong.
          return provider.models
        }
        const listed = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : []
        if (listed.length === 0) return provider.models
        const taken = new Set()
        const entries = []
        for (const m of listed) {
          const rawId = String(m?.id ?? "").trim()
          if (rawId === "" || !isChatModel(m)) continue
          entries.push(modelEntry(rawId, m, taken))
        }
        // 0.1.1: magpie exposes the first models of a list nobody has picked in
        // yet, and an account with no credits answers 402 to every paid one — so
        // a `:free` model sitting at #200 looks like a provider that is broken.
        // Free first; the sort is stable, so each group keeps the vendor's order.
        entries.sort((a, b) => Number(b.free === true) - Number(a.free === true))
        const out = {}
        for (const entry of entries) out[entry.id] = entry
        return Object.keys(out).length > 0 ? out : provider.models
      },
    },

    // Numes keeps consecutive turns of one conversation on the same endpoint
    // when it is told which conversation this is; magpie's session id is it.
    "chat.headers": async (incoming, out) => {
      if (incoming?.model?.providerID !== ID) return
      const session = String(incoming.sessionID ?? "")
      if (session === "") return
      out.headers["x-session-id"] = session
    },
  }
}

export default { id: ID, server: NumesPlugin }

export const _internal = {
  nextReset,
  flatId,
  modelEntry,
  isChatModel,
  money,
  accountsOf,
  keyName,
  requestDeviceCode,
  waitForGrant,
  createInferenceKey,
  DEVICE_CLIENT,
  DEVICE_SCOPE,
  OIDC,
  appApiOf,
}
