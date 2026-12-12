import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { readdir, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import type { Plugin } from "@opencode/plugin/gui"
import { Schema } from "effect"
import { fetchChatGptUsage, readChatGptLogins, type ChatGptLogin } from "./chatgpt"
import { Account, Usage, type Limit, type Provider } from "./contract"

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
const POLL_MS = 5 * 60 * 1000
// Anthropic rate limits its endpoint, so a click cannot check more often than this.
const MIN_GAP_MS = 30 * 1000
// Anthropic often answers 429 here, so one failed check does not make the numbers stale.
const STALE_MS = 15 * 60 * 1000

const Credentials = Schema.Struct({
  claudeAiOauth: Schema.Struct({
    accessToken: Schema.String,
    expiresAt: Schema.Number,
  }),
})

const Profile = Schema.Struct({
  oauthAccount: Schema.Struct({
    emailAddress: Schema.String,
  }),
})

const UsageResponse = Schema.Struct({
  limits: Schema.Array(
    Schema.Struct({
      kind: Schema.String,
      percent: Schema.Number,
      resets_at: Schema.NullOr(Schema.String),
      scope: Schema.NullOr(
        Schema.Struct({
          model: Schema.NullOr(Schema.Struct({ display_name: Schema.NullOr(Schema.String) })),
        }),
      ),
    }),
  ),
})

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"))
  } catch {
    return undefined
  }
}

/** The Keychain item Claude Code keeps a config folder's login in on macOS. */
function keychainService(dir: string) {
  if (dir === path.join(homedir(), ".claude")) {
    return "Claude Code-credentials"
  }
  // Every folder but the default has its own item, named after a hash of its path.
  const hash = createHash("sha256").update(dir).digest("hex").slice(0, 8)
  return `Claude Code-credentials-${hash}`
}

function readKeychain(service: string): Promise<unknown> {
  return new Promise((resolve) => {
    const args = ["find-generic-password", "-s", service, "-w"]
    execFile("/usr/bin/security", args, { timeout: 10_000 }, (error, stdout) => {
      if (error) {
        resolve(undefined)
        return
      }
      try {
        resolve(JSON.parse(stdout))
      } catch {
        resolve(undefined)
      }
    })
  })
}

/** A config folder's login: its `.credentials.json`, or on macOS its Keychain item. */
async function readCredentials(dir: string): Promise<unknown> {
  const fromFile = await readJson(path.join(dir, ".credentials.json"))
  if (fromFile !== undefined || process.platform !== "darwin") {
    return fromFile
  }
  return readKeychain(keychainService(dir))
}

/** Every Claude Code config folder that is signed in: `~/.claude`, `~/.claude-1`, and so on. */
async function findConfigDirs() {
  const home = homedir()
  const names = await readdir(home)
  names.sort()

  const dirs: string[] = []
  for (const name of names) {
    if (name !== ".claude" && !name.startsWith(".claude-")) {
      continue
    }
    const dir = path.join(home, name)
    const credentials = await readCredentials(dir)
    if (credentials !== undefined) {
      dirs.push(dir)
    }
  }
  return dirs
}

async function readEmail(dir: string) {
  // The default folder keeps its profile one level up, in `~/.claude.json`.
  const files = [path.join(dir, ".claude.json")]
  if (dir === path.join(homedir(), ".claude")) {
    files.push(path.join(homedir(), ".claude.json"))
  }

  for (const file of files) {
    const profile = Schema.decodeUnknownOption(Profile)(await readJson(file))
    if (profile._tag === "Some") {
      return profile.value.oauthAccount.emailAddress
    }
  }
  return ""
}

/** The account's limits, or undefined when they cannot be read right now. */
async function fetchLimits(dir: string): Promise<Limit[] | undefined> {
  const credentials = Schema.decodeUnknownOption(Credentials)(await readCredentials(dir))
  if (credentials._tag === "None") {
    return undefined
  }
  // Claude Code renews the token the next time the account is used. Renewing it here could sign that account out.
  if (credentials.value.claudeAiOauth.expiresAt <= Date.now()) {
    return undefined
  }

  const response = await fetch(USAGE_URL, {
    headers: {
      Authorization: `Bearer ${credentials.value.claudeAiOauth.accessToken}`,
      "anthropic-beta": "oauth-2025-04-20",
    },
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) {
    throw new Error(`Anthropic answered ${response.status}`)
  }
  const usage = Schema.decodeUnknownOption(UsageResponse)(await response.json())
  if (usage._tag === "None") {
    throw new Error("Anthropic sent usage in a shape this plugin does not know")
  }

  // Only the limits the account really has: some plans have no 5 hour window at all.
  const sessions: Limit[] = []
  const weeklies: Limit[] = []
  const models: Limit[] = []
  for (const item of usage.value.limits) {
    const resetsAt = item.resets_at ?? ""
    if (item.kind === "session") {
      sessions.push({ kind: "session", model: "", percent: item.percent, resetsAt })
    }
    if (item.kind === "weekly_all") {
      weeklies.push({ kind: "weekly", model: "", percent: item.percent, resetsAt })
    }
    if (item.kind === "weekly_scoped") {
      const model = item.scope?.model?.display_name
      if (model) {
        models.push({ kind: "model", model, percent: item.percent, resetsAt })
      }
    }
  }
  return [...sessions, ...weeklies, ...models]
}

export const main: Plugin.MainSetup = (ctx) => {
  // Kept on disk so an account whose token ran out still shows what it last used.
  const stored = ctx.storage.store("accounts", { schema: Schema.Array(Account), initial: [] })

  let checking = false
  let lastCheck = 0

  const provider = ctx.provide(Usage, {
    state: () => ({ accounts: stored.value }),
    refresh: () => check(),
  })

  async function check() {
    if (checking || Date.now() - lastCheck < MIN_GAP_MS) {
      return
    }
    checking = true
    lastCheck = Date.now()

    try {
      stored.set(await readAccounts())
      provider.changed()
    } catch (cause) {
      ctx.log.write("warn", "usage check failed", { error: String(cause) })
    }
    checking = false
  }

  /** The account as it reads now: fresh `limits`, or what the last good check found when `limits` is undefined. */
  function toAccount(provider: Provider, dir: string, email: string, limits: Limit[] | undefined): Account {
    if (limits) {
      return { provider, dir, email, limits, checkedAt: Date.now(), stale: false }
    }

    let before: Account | undefined
    for (const account of stored.value) {
      if (account.dir === dir) {
        before = account
      }
    }
    const checkedAt = before?.checkedAt ?? 0
    return {
      provider,
      dir,
      email: email || before?.email || "",
      limits: before?.limits ?? [],
      checkedAt,
      stale: Date.now() - checkedAt > STALE_MS,
    }
  }

  /** The ChatGPT logins OpenCode stores, or undefined while its server is not running yet. */
  async function findChatGptLogins(): Promise<ChatGptLogin[] | undefined> {
    const server = ctx.serverEndpoints.get("sidecar")
    if (!server) {
      return undefined
    }
    try {
      return await readChatGptLogins(server)
    } catch (cause) {
      ctx.log.write("warn", "chatgpt login read failed", { error: String(cause) })
      return undefined
    }
  }

  async function readAccounts() {
    const accounts: Account[] = []
    for (const dir of await findConfigDirs()) {
      const email = await readEmail(dir)

      let limits: Limit[] | undefined
      try {
        limits = await fetchLimits(dir)
      } catch (cause) {
        ctx.log.write("warn", "claude usage check failed", { dir, error: String(cause) })
      }
      accounts.push(toAccount("claude", dir, email, limits))
    }

    const logins = await findChatGptLogins()
    if (logins === undefined) {
      // OpenCode could not say which logins it has, so keep the ChatGPT accounts shown before.
      for (const account of stored.value) {
        if (account.provider === "chatgpt") {
          accounts.push(toAccount("chatgpt", account.dir, account.email, undefined))
        }
      }
      return accounts
    }
    for (const login of logins) {
      const dir = `opencode:${login.id}`
      let usage: { email: string; limits: Limit[] } | undefined
      try {
        usage = await fetchChatGptUsage(login)
      } catch (cause) {
        ctx.log.write("warn", "chatgpt usage check failed", { dir, error: String(cause) })
      }
      accounts.push(toAccount("chatgpt", dir, usage?.email ?? "", usage?.limits))
    }
    return accounts
  }

  void check()
  const timer = setInterval(() => void check(), POLL_MS)

  return () => clearInterval(timer)
}
