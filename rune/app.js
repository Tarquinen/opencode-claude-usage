// The app half: runs once for the whole app. Every 5 minutes it finds the signed-in Claude Code
// config folders and the ChatGPT logins OpenCode stores, asks Anthropic and OpenAI how much of each
// account's limits is used, and saves the answer in the plugin's store, where every window reads it.
// ChatGPT logins come from this app's own server and from the server each window works with, so a
// window connected to another machine's server shows that machine's ChatGPT login too.

const plugin = require("@opencode/plugin")
const shared = require("./shared")

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
const CHATGPT_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"
// OpenCode's two ways to sign in with ChatGPT. An OpenAI API key has no subscription limits.
const CHATGPT_METHODS = ["chatgpt-browser", "chatgpt-headless"]
const HOUR_SECONDS = 60 * 60
const DAY_SECONDS = 24 * HOUR_SECONDS
const POLL_SECONDS = 5 * 60
// Anthropic rate limits its endpoint, so a click cannot check more often than this.
const MIN_GAP_MS = 30 * 1000
// Anthropic often answers 429 here, so one failed check does not make the numbers stale.
const STALE_MS = 15 * 60 * 1000
// Windows tell the app half which server they work with about once a minute. A server no window
// has named for this long is not asked anymore.
const WINDOW_SERVER_MS = 10 * 60 * 1000
// The key Rune gives this app's own server.
const LOCAL_SERVER = "local"

// Plugins cannot read files outside the workspace, so a small shell script reads the Claude Code
// config folders (~/.claude, ~/.claude-1, and so on). For each signed-in folder it prints three
// lines: the folder, its credentials on one line, and the first email in its profile.
// A backslash is written twice here, so that the shell gets one.
const READ_SCRIPT = `for dir in "$HOME/.claude" "$HOME"/.claude-*; do
    [ -d "$dir" ] || continue
    credentials=""
    if [ -f "$dir/.credentials.json" ]; then
        credentials="$(tr -d '\\n' < "$dir/.credentials.json")"
    elif [ "$(uname)" = "Darwin" ]; then
        # macOS keeps the login in the Keychain. Every folder but the default has its own item,
        # named after a hash of its path.
        service="Claude Code-credentials"
        if [ "$dir" != "$HOME/.claude" ]; then
            service="$service-$(printf '%s' "$dir" | shasum -a 256 | cut -c 1-8)"
        fi
        credentials="$(security find-generic-password -s "$service" -w 2>/dev/null | tr -d '\\n')"
    fi
    [ -n "$credentials" ] || continue
    printf 'dir\\t%s\\n' "$dir"
    printf 'credentials\\t%s\\n' "$credentials"
    email="$(grep -o '"emailAddress" *: *"[^"]*"' "$dir/.claude.json" 2>/dev/null | head -n 1)"
    # The default folder keeps its profile one level up, in ~/.claude.json.
    if [ -z "$email" ] && [ "$dir" = "$HOME/.claude" ]; then
        email="$(grep -o '"emailAddress" *: *"[^"]*"' "$HOME/.claude.json" 2>/dev/null | head -n 1)"
    fi
    if [ -n "$email" ]; then
        printf 'email\\t%s\\n' "$email"
    fi
done
`

/**
 * A signed-in Claude Code config folder.
 * @typedef {object} Folder
 * @property {string} dir
 * @property {string} email
 * @property {string} accessToken
 * @property {number} expiresAt
 */

/**
 * A ChatGPT login stored by OpenCode.
 * @typedef {object} ChatGptLogin
 * @property {string} server The key of the server that stores it, such as "local".
 * @property {string} id OpenCode's id for the credential, which is not a secret.
 * @property {string} access
 * @property {number} expires When the access token expires, in milliseconds. 0 when OpenAI gave
 *   no lifetime.
 * @property {string} accountID
 */

// A window's length in short words, such as "5h" or "30d".
/** @param {number} seconds */
function windowName(seconds) {
  if (seconds >= DAY_SECONDS) {
    return `${Math.round(seconds / DAY_SECONDS)}d`
  }
  return `${Math.round(seconds / HOUR_SECONDS)}h`
}

// One of OpenAI's usage windows as a limit, or null when it is not one. The windows the header
// knows by name are the 5 hour and 7 day ones; any other length is shown with its own label.
/** @returns {import("./shared").Limit | null} */
function chatGptLimit(window) {
  if (typeof window !== "object" || window === null) {
    return null
  }
  const percent = window.used_percent
  const seconds = window.limit_window_seconds
  if (typeof percent !== "number" || typeof seconds !== "number" || typeof window.reset_at !== "number") {
    return null
  }
  const resetsAt = window.reset_at * 1000
  if (seconds === 5 * HOUR_SECONDS) {
    return { kind: "session", model: "", percent: percent, resetsAt: resetsAt }
  }
  if (seconds === 7 * DAY_SECONDS) {
    return { kind: "weekly", model: "", percent: percent, resetsAt: resetsAt }
  }
  return { kind: "model", model: windowName(seconds), percent: percent, resetsAt: resetsAt }
}

// Days from 1970-01-01 to the given date in the Gregorian calendar.
function daysFromCivil(year, month, day) {
  let y = year
  if (month <= 2) {
    y = year - 1
  }
  const era = Math.floor(y / 400)
  const yearOfEra = y - era * 400
  let shiftedMonth = month + 9
  if (month > 2) {
    shiftedMonth = month - 3
  }
  const dayOfYear = Math.floor((153 * shiftedMonth + 2) / 5) + day - 1
  const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear
  return era * 146097 + dayOfEra - 719468
}

// An ISO date such as 2026-11-27T18:00:00.123+00:00 as milliseconds since the Unix epoch.
// 0 when the text is not a date.
function parseIsoDate(text) {
  const date = text.match(/^(\d+)-(\d+)-(\d+)T(\d+):(\d+):(\d+)(.*)$/)
  if (!date) {
    return 0
  }
  const days = daysFromCivil(Number(date[1]), Number(date[2]), Number(date[3]))
  let seconds = days * 86400 + Number(date[4]) * 3600 + Number(date[5]) * 60 + Number(date[6])

  // A time zone such as +02:00 is ahead of UTC, so it is taken off. "Z" or nothing means UTC.
  const zone = date[7].match(/([+-])(\d\d):?(\d\d)$/)
  if (zone) {
    const offset = Number(zone[2]) * 3600 + Number(zone[3]) * 60
    if (zone[1] === "+") {
      seconds -= offset
    } else {
      seconds += offset
    }
  }
  return seconds * 1000
}

module.exports = plugin.defineApp((ctx) => {
  const Process = ctx.GetService("Process")
  const Http = ctx.GetService("Http")
  const Server = ctx.GetService("Server")
  const Store = ctx.GetService("Store")
  const System = ctx.GetService("System")
  const Contracts = ctx.GetService("Contracts")
  const Console = ctx.GetService("Console")

  // Kept on disk so an account whose token ran out still shows what it last used.
  /** @type {StoreValue<import("./shared").Account[]>} */
  const stored = Store.Value(shared.STORE, [])

  let checking = false
  let checkAgain = false
  let lastCheck = 0
  // The servers windows work with, other than this app's own, and when a window last named each.
  /** @type {Map<string, number>} */
  const windowServers = new Map()

  // Every Claude Code config folder that is signed in, with its token and email.
  async function findFolders() {
    const out = await Process.RunAsync({ program: "sh", args: ["-c", READ_SCRIPT], timeout: 20 })
    if (!out.ok) {
      Console.Warn("claude usage: reading the config folders failed", out.error || out.stderr)
      return []
    }

    /** @type {Folder[]} */
    const folders = []
    /** @type {Folder | null} */
    let current = null
    for (const line of out.stdout.split("\n")) {
      const parts = line.match(/^([A-Za-z]+)\t(.*)$/)
      if (!parts) {
        continue
      }
      const name = parts[1]
      const value = parts[2]
      if (name === "dir") {
        current = { dir: value, email: "", accessToken: "", expiresAt: 0 }
        folders.push(current)
      } else if (name === "credentials" && current) {
        // The Claude subscription's token is the one under "claudeAiOauth".
        const start = value.indexOf('"claudeAiOauth"')
        if (start >= 0) {
          const oauth = value.slice(start)
          const token = oauth.match(/"accessToken"\s*:\s*"([^"]+)"/)
          const expires = oauth.match(/"expiresAt"\s*:\s*(\d+)/)
          if (token) {
            current.accessToken = token[1]
          }
          if (expires) {
            current.expiresAt = Number(expires[1])
          }
        }
      } else if (name === "email" && current) {
        const email = value.match(/:\s*"([^"]*)"/)
        if (email) {
          current.email = email[1]
        }
      }
    }
    return folders
  }

  // The account's limits, or null when they cannot be read right now.
  /** @param {Folder} folder */
  async function fetchLimits(folder) {
    if (folder.accessToken === "") {
      return null
    }
    // Claude Code renews the token the next time the account is used. Renewing it here could
    // sign that account out.
    if (folder.expiresAt <= System.Now()) {
      return null
    }

    const response = await Http.FetchAsync({
      url: USAGE_URL,
      headers: {
        Authorization: `Bearer ${folder.accessToken}`,
        "anthropic-beta": "oauth-2025-04-20",
      },
      timeout: 20,
    })
    if (!response.ok) {
      Console.Warn("claude usage: Anthropic answered", response.status, folder.dir)
      return null
    }
    const body = response.json
    if (typeof body !== "object" || body === null || !Array.isArray(body.limits)) {
      Console.Warn("claude usage: Anthropic sent usage in a shape this plugin does not know", folder.dir)
      return null
    }

    // Only the limits the account really has: some plans have no 5 hour window at all.
    /** @type {import("./shared").Limit[]} */
    const sessions = []
    /** @type {import("./shared").Limit[]} */
    const weeklies = []
    /** @type {import("./shared").Limit[]} */
    const models = []
    for (const item of body.limits) {
      if (typeof item !== "object" || item === null || typeof item.percent !== "number") {
        continue
      }
      let resetsAt = 0
      if (typeof item.resets_at === "string") {
        resetsAt = parseIsoDate(item.resets_at)
      }

      if (item.kind === "session") {
        sessions.push({ kind: "session", model: "", percent: item.percent, resetsAt: resetsAt })
      }
      if (item.kind === "weekly_all") {
        weeklies.push({ kind: "weekly", model: "", percent: item.percent, resetsAt: resetsAt })
      }
      if (item.kind === "weekly_scoped") {
        let model = ""
        const scope = item.scope
        if (typeof scope === "object" && scope !== null && typeof scope.model === "object" && scope.model !== null) {
          if (typeof scope.model.display_name === "string") {
            model = scope.model.display_name
          }
        }
        if (model !== "") {
          models.push({ kind: "model", model: model, percent: item.percent, resetsAt: resetsAt })
        }
      }
    }

    /** @type {import("./shared").Limit[]} */
    const limits = []
    for (const limit of sessions) {
      limits.push(limit)
    }
    for (const limit of weeklies) {
      limits.push(limit)
    }
    for (const limit of models) {
      limits.push(limit)
    }
    return limits
  }

  // The ChatGPT logins OpenCode stores on one server: this app's own, or one a window works with.
  // Null when the server could not say.
  /** @param {string} serverKey */
  async function findChatGptLogins(serverKey) {
    let response
    if (serverKey === LOCAL_SERVER) {
      // With no server named, the app half asks this app's own server.
      response = await Server.RequestAsync("GET", "/api/credential")
    } else {
      response = await Server.RequestAsync("GET", "/api/credential", null, { server: serverKey })
    }
    if (!response.ok || typeof response.json !== "object" || response.json === null) {
      Console.Warn("subscription usage: reading OpenCode's logins failed", serverKey, response.status, response.error || "")
      return null
    }
    const list = response.json.data
    if (!Array.isArray(list)) {
      Console.Warn("subscription usage: OpenCode sent logins in a shape this plugin does not know")
      return null
    }

    /** @type {ChatGptLogin[]} */
    const logins = []
    for (const credential of list) {
      if (typeof credential !== "object" || credential === null || credential.integrationID !== "openai") {
        continue
      }
      const value = credential.value
      if (typeof value !== "object" || value === null || value.type !== "oauth") {
        continue
      }
      if (!CHATGPT_METHODS.includes(value.methodID) || typeof value.access !== "string") {
        continue
      }
      let expires = 0
      if (typeof value.expires === "number") {
        expires = value.expires
      }
      let accountID = ""
      if (typeof value.metadata === "object" && value.metadata !== null && typeof value.metadata.accountID === "string") {
        accountID = value.metadata.accountID
      }
      logins.push({ server: serverKey, id: String(credential.id), access: value.access, expires: expires, accountID: accountID })
    }
    return logins
  }

  // The login's email and limits, or null when they cannot be read right now.
  /** @param {ChatGptLogin} login */
  async function fetchChatGptUsage(login) {
    // OpenCode renews the token the next time it uses the account. Renewing it here could sign
    // OpenCode out.
    if (login.expires !== 0 && login.expires <= System.Now()) {
      return null
    }

    /** @type {{ [name: string]: string }} */
    const headers = { Authorization: `Bearer ${login.access}` }
    if (login.accountID !== "") {
      headers["ChatGPT-Account-Id"] = login.accountID
    }
    const response = await Http.FetchAsync({ url: CHATGPT_USAGE_URL, headers: headers, timeout: 20 })
    if (!response.ok) {
      Console.Warn("subscription usage: OpenAI answered", response.status, login.server, login.id)
      return null
    }
    const body = response.json
    if (typeof body !== "object" || body === null) {
      Console.Warn("subscription usage: OpenAI sent usage in a shape this plugin does not know", login.server, login.id)
      return null
    }

    // The shorter window comes first, as Claude's 5 hour window does.
    /** @type {import("./shared").Limit[]} */
    const limits = []
    const windows = body.rate_limit
    if (typeof windows === "object" && windows !== null) {
      const primary = chatGptLimit(windows.primary_window)
      if (primary) {
        limits.push(primary)
      }
      const secondary = chatGptLimit(windows.secondary_window)
      if (secondary) {
        limits.push(secondary)
      }
    }
    let email = ""
    if (typeof body.email === "string") {
      email = body.email
    }
    return { email: email, limits: limits }
  }

  // The account as it reads now: fresh limits, or what the last good check found when `limits`
  // is null.
  /**
   * @param {string} provider
   * @param {string} dir
   * @param {string} email
   * @param {import("./shared").Limit[] | null} limits
   * @returns {import("./shared").Account}
   */
  function toAccount(provider, dir, email, limits) {
    const now = System.Now()
    if (limits) {
      return { provider: provider, dir: dir, email: email, limits: limits, checkedAt: now, stale: false }
    }

    let before = null
    for (const account of shared.list(stored.Get())) {
      if (account.dir === dir) {
        before = account
      }
    }
    let checkedAt = 0
    /** @type {import("./shared").Limit[]} */
    let oldLimits = []
    let oldEmail = ""
    if (before) {
      checkedAt = before.checkedAt
      oldLimits = shared.list(before.limits)
      oldEmail = before.email
    }
    if (email === "") {
      email = oldEmail
    }
    return {
      provider: provider,
      dir: dir,
      email: email,
      limits: oldLimits,
      checkedAt: checkedAt,
      stale: now - checkedAt > STALE_MS,
    }
  }

  async function readAccounts() {
    /** @type {import("./shared").Account[]} */
    const accounts = []
    const folders = await findFolders()
    for (const folder of folders) {
      const limits = await fetchLimits(folder)
      accounts.push(toAccount("claude", folder.dir, folder.email, limits))
    }

    // This app's own server first, then the servers windows work with now.
    const servers = [LOCAL_SERVER]
    const now = System.Now()
    /** @type {string[]} */
    const forgotten = []
    for (const [key, seenAt] of windowServers) {
      if (now - seenAt > WINDOW_SERVER_MS) {
        forgotten.push(key)
      } else if (key !== LOCAL_SERVER) {
        servers.push(key)
      }
    }
    for (const key of forgotten) {
      windowServers.delete(key)
    }

    // Two servers can store the same ChatGPT account, so accounts are keyed by OpenAI's account
    // id and each shows once.
    /** @type {Map<string, import("./shared").Account>} */
    const chatGptAccounts = new Map()
    /** @type {Set<string>} */
    const fresh = new Set()
    let someServerFailed = false
    for (const server of servers) {
      const logins = await findChatGptLogins(server)
      if (logins === null) {
        someServerFailed = true
        continue
      }
      for (const login of logins) {
        const dir = chatGptDir(login)
        if (fresh.has(dir)) {
          continue
        }
        const usage = await fetchChatGptUsage(login)
        if (usage) {
          chatGptAccounts.set(dir, toAccount("chatgpt", dir, usage.email, usage.limits))
          fresh.add(dir)
        } else if (!chatGptAccounts.has(dir)) {
          chatGptAccounts.set(dir, toAccount("chatgpt", dir, "", null))
        }
      }
    }
    if (someServerFailed) {
      // A server could not say which logins it has, so keep the ChatGPT accounts shown before.
      for (const account of shared.list(stored.Get())) {
        if (account.provider === "chatgpt" && !chatGptAccounts.has(account.dir)) {
          chatGptAccounts.set(account.dir, toAccount("chatgpt", account.dir, account.email, null))
        }
      }
    }
    for (const account of chatGptAccounts.values()) {
      accounts.push(account)
    }
    return accounts
  }

  // Where a ChatGPT account is kept in the store: OpenAI's account id, or the server and
  // credential when OpenCode did not record one.
  /** @param {ChatGptLogin} login */
  function chatGptDir(login) {
    if (login.accountID !== "") {
      return `chatgpt:${login.accountID}`
    }
    return `opencode:${login.server}:${login.id}`
  }

  async function check() {
    const now = System.Now()
    if (checking) {
      // A window named a new server during this check: check again once it ends.
      if (lastCheck === 0) {
        checkAgain = true
      }
      return
    }
    if (now - lastCheck < MIN_GAP_MS) {
      return
    }
    checking = true
    lastCheck = now

    try {
      stored.Set(await readAccounts())
    } catch (problem) {
      Console.Warn("subscription usage: check failed", String(problem))
    }
    checking = false
    if (checkAgain) {
      checkAgain = false
      lastCheck = 0
      task.spawn(check)
    }
  }

  // A window works with server `key` now. A server not seen before is checked right away.
  /** @param {string} key */
  function useServer(key) {
    if (typeof key !== "string" || key === "") {
      return
    }
    const isNew = !windowServers.has(key)
    windowServers.set(key, System.Now())
    if (isNew && key !== LOCAL_SERVER) {
      lastCheck = 0
      task.spawn(check)
    }
  }

  /** @type {import("./shared").Api} */
  const api = {
    refresh: () => {
      task.spawn(check)
    },
    useServer: useServer,
  }
  Contracts.Provide(shared.CONTRACT, api)

  task.spawn(async () => {
    while (true) {
      await check()
      await task.wait(POLL_SECONDS)
    }
  })
})