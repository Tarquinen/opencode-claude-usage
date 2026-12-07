// The app half: runs once for the whole app. Every 5 minutes it finds the signed-in Claude Code
// config folders, asks Anthropic how much of each account's limits is used, and saves the answer
// in the plugin's store, where every window reads it.

const plugin = require("@opencode/plugin")
const shared = require("./shared")

const USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
const POLL_SECONDS = 5 * 60
// Anthropic rate limits this endpoint, so a click cannot check more often than this.
const MIN_GAP_MS = 30 * 1000
// Anthropic often answers 429 here, so one failed check does not make the numbers stale.
const STALE_MS = 15 * 60 * 1000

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
  const Store = ctx.GetService("Store")
  const System = ctx.GetService("System")
  const Contracts = ctx.GetService("Contracts")
  const Console = ctx.GetService("Console")

  // Kept on disk so an account whose token ran out still shows what it last used.
  /** @type {StoreValue<import("./shared").Account[]>} */
  const stored = Store.Value(shared.STORE, [])

  let checking = false
  let lastCheck = 0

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

  async function readAccounts() {
    /** @type {import("./shared").Account[]} */
    const accounts = []
    const folders = await findFolders()
    for (const folder of folders) {
      const limits = await fetchLimits(folder)
      const now = System.Now()

      if (limits) {
        accounts.push({
          dir: folder.dir,
          email: folder.email,
          limits: limits,
          checkedAt: now,
          stale: false,
        })
        continue
      }

      // The check failed, so keep what the last good check found.
      let before = null
      for (const account of shared.list(stored.Get())) {
        if (account.dir === folder.dir) {
          before = account
        }
      }
      let checkedAt = 0
      /** @type {import("./shared").Limit[]} */
      let oldLimits = []
      if (before) {
        checkedAt = before.checkedAt
        oldLimits = shared.list(before.limits)
      }
      accounts.push({
        dir: folder.dir,
        email: folder.email,
        limits: oldLimits,
        checkedAt: checkedAt,
        stale: now - checkedAt > STALE_MS,
      })
    }
    return accounts
  }

  async function check() {
    const now = System.Now()
    if (checking || now - lastCheck < MIN_GAP_MS) {
      return
    }
    checking = true
    lastCheck = now

    try {
      stored.Set(await readAccounts())
    } catch (problem) {
      Console.Warn("claude usage: check failed", String(problem))
    }
    checking = false
  }

  /** @type {import("./shared").Api} */
  const api = {
    refresh: () => {
      task.spawn(check)
    },
  }
  Contracts.Provide(shared.CONTRACT, api)

  task.spawn(async () => {
    while (true) {
      await check()
      await task.wait(POLL_SECONDS)
    }
  })
})