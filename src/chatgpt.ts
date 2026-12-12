import { Schema } from "effect"
import type { Limit } from "./contract"

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"
// OpenCode's two ways to sign in with ChatGPT. An OpenAI API key has no subscription limits.
const CHATGPT_METHODS = ["chatgpt-browser", "chatgpt-headless"]

const HOUR_SECONDS = 60 * 60
const DAY_SECONDS = 24 * HOUR_SECONDS

/** A ChatGPT login stored by OpenCode. */
export interface ChatGptLogin {
  /** OpenCode's id for the credential, which is not a secret. */
  id: string
  access: string
  /** When the access token expires, in milliseconds. 0 when OpenAI gave no lifetime. */
  expires: number
  accountID: string
}

const CredentialList = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      integrationID: Schema.String,
      value: Schema.Unknown,
    }),
  ),
})

const OAuthValue = Schema.Struct({
  type: Schema.Literal("oauth"),
  methodID: Schema.String,
  access: Schema.String,
  expires: Schema.Number,
  metadata: Schema.optional(Schema.Struct({ accountID: Schema.optional(Schema.String) })),
})

const Window = Schema.Struct({
  used_percent: Schema.Number,
  limit_window_seconds: Schema.Number,
  /** Seconds since the Unix epoch. */
  reset_at: Schema.Number,
})

const UsageResponse = Schema.Struct({
  email: Schema.optional(Schema.NullOr(Schema.String)),
  rate_limit: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        primary_window: Schema.optional(Schema.NullOr(Window)),
        secondary_window: Schema.optional(Schema.NullOr(Window)),
      }),
    ),
  ),
})

/**
 * The ChatGPT logins OpenCode has stored, read from an OpenCode server's credential list.
 *
 * @param server - The server's base URL and the headers that sign in to it.
 */
export async function readChatGptLogins(server: { url: string; headers: Readonly<Record<string, string>> }) {
  const base = server.url.replace(/\/+$/, "")
  const response = await fetch(`${base}/api/credential`, {
    headers: server.headers,
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) {
    throw new Error(`OpenCode answered ${response.status}`)
  }
  const list = Schema.decodeUnknownOption(CredentialList)(await response.json())
  if (list._tag === "None") {
    throw new Error("OpenCode sent credentials in a shape this plugin does not know")
  }

  const logins: ChatGptLogin[] = []
  for (const credential of list.value.data) {
    if (credential.integrationID !== "openai") {
      continue
    }
    const value = Schema.decodeUnknownOption(OAuthValue)(credential.value)
    if (value._tag === "None" || !CHATGPT_METHODS.includes(value.value.methodID)) {
      continue
    }
    logins.push({
      id: credential.id,
      access: value.value.access,
      expires: value.value.expires,
      accountID: value.value.metadata?.accountID ?? "",
    })
  }
  return logins
}

/** A window's length in short words, such as `5h` or `30d`. */
function windowName(seconds: number) {
  if (seconds >= DAY_SECONDS) {
    return `${Math.round(seconds / DAY_SECONDS)}d`
  }
  return `${Math.round(seconds / HOUR_SECONDS)}h`
}

function toLimit(window: typeof Window.Type): Limit {
  const percent = window.used_percent
  const resetsAt = new Date(window.reset_at * 1000).toISOString()
  // The windows the header knows by name; any other length is shown with its own label.
  if (window.limit_window_seconds === 5 * HOUR_SECONDS) {
    return { kind: "session", model: "", percent, resetsAt }
  }
  if (window.limit_window_seconds === 7 * DAY_SECONDS) {
    return { kind: "weekly", model: "", percent, resetsAt }
  }
  return { kind: "model", model: windowName(window.limit_window_seconds), percent, resetsAt }
}

/** The login's email and limits, or undefined when they cannot be read right now. */
export async function fetchChatGptUsage(login: ChatGptLogin) {
  // OpenCode renews the token the next time it uses the account. Renewing it here could sign OpenCode out.
  if (login.expires !== 0 && login.expires <= Date.now()) {
    return undefined
  }

  const headers: Record<string, string> = { Authorization: `Bearer ${login.access}` }
  if (login.accountID) {
    headers["ChatGPT-Account-Id"] = login.accountID
  }
  const response = await fetch(USAGE_URL, { headers, signal: AbortSignal.timeout(20_000) })
  if (!response.ok) {
    throw new Error(`OpenAI answered ${response.status}`)
  }
  const usage = Schema.decodeUnknownOption(UsageResponse)(await response.json())
  if (usage._tag === "None") {
    throw new Error("OpenAI sent usage in a shape this plugin does not know")
  }

  // The shorter window comes first, as Claude's 5 hour window does.
  const limits: Limit[] = []
  const windows = usage.value.rate_limit
  if (windows?.primary_window) {
    limits.push(toLimit(windows.primary_window))
  }
  if (windows?.secondary_window) {
    limits.push(toLimit(windows.secondary_window))
  }
  return { email: usage.value.email ?? "", limits }
}