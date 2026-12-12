// The window half: draws what the app half saved. One small bar per limit sits in the session
// header, and clicking the bars opens a card with each account's limits and reset times.

const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const shared = require("./shared")

const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const BUTTON_KEY = "claude-usage"
const POPOVER_ID = "details"

/** @type {UiTextProps} */
const NAME = Object.freeze({ size: 11, lineHeight: 12, color: "text-chrome", truncate: true })
/** @type {UiTextProps} */
const LABEL = Object.freeze({ size: 11, lineHeight: 12, color: "text-muted", truncate: true, w: 40 })
/** @type {UiTextProps} */
const PERCENT = Object.freeze({
  size: 11,
  lineHeight: 12,
  color: "text-muted",
  tabular: true,
  textAlign: "end",
  w: 30,
})
/** @type {UiTextProps} */
const RESET = Object.freeze({
  size: 11,
  lineHeight: 12,
  color: "text-faint",
  tabular: true,
  textAlign: "end",
  w: 26,
})
/** @type {UiTextProps} */
const NOTE = Object.freeze({ size: 11, lineHeight: 12, color: "text-faint" })

// How full a limit is right now. A limit whose reset time has passed is empty again.
/**
 * @param {import("./shared").Limit} limit
 * @param {number} now
 */
function percentNow(limit, now) {
  if (limit.resetsAt > 0 && limit.resetsAt <= now) {
    return 0
  }
  return Math.min(100, Math.max(0, limit.percent))
}

// The limits worth showing. A 5 hour limit with no reset time has no window running, so it is left out.
/** @param {import("./shared").Account} account */
function shownLimits(account) {
  /** @type {import("./shared").Limit[]} */
  const limits = []
  for (const limit of shared.list(account.limits)) {
    if (limit.kind === "session" && limit.resetsAt === 0) {
      continue
    }
    limits.push(limit)
  }
  return limits
}

// A 3 point bar filled to `percent`. It turns orange at 70% and red at 90%.
// `grow` is how much of a row's spare width the bar takes. Leave it out for a bar in a column.
/**
 * @param {number} percent
 * @param {number} [grow]
 */
function bar(percent, grow) {
  /** @type {Color} */
  let ink = "icon-base"
  if (percent >= 90) {
    ink = "status-danger"
  } else if (percent >= 70) {
    ink = "status-warning"
  }

  const filled = percent / 100
  /** @type {UiNode[]} */
  const parts = []
  if (filled > 0) {
    parts.push(ui.box({ h: 3, grow: filled, radius: 2, fill: ink }))
  }
  if (filled < 1) {
    parts.push(ui.spacer({ grow: 1 - filled }))
  }

  /** @type {UiBoxProps} */
  const props = { h: 3, radius: 2, fill: "surface-3", clip: true }
  if (grow !== undefined) {
    props.grow = grow
  }
  return ui.row(props, parts)
}

module.exports = plugin.defineWindow((ctx) => {
  const I18n = ctx.GetService("I18n")
  const Store = ctx.GetService("Store")
  const System = ctx.GetService("System")
  const Popover = ctx.GetService("Popover")
  const Contracts = ctx.GetService("Contracts")
  const Theme = ctx.GetService("Theme")
  const Servers = ctx.GetService("Servers")

  /** @type {StoreValue<import("./shared").Account[]>} */
  const stored = Store.Value(shared.STORE, [])
  const app = Contracts.Use(shared.CONTRACT)

  // Fired when the drawing should change: new numbers arrived, or a minute passed and the
  // reset times read differently.
  const changed = ctx.CreateSignal()
  stored.Changed.Connect(() => {
    changed.Fire()
  })
  task.spawn(async () => {
    while (true) {
      await task.wait(60)
      changed.Fire()
    }
  })

  // Tells the app half which server this window works with, so it can show the ChatGPT login
  // stored there, such as another machine's when this window is connected to it. Returns false
  // while the app half is not ready.
  function reportServer() {
    /** @type {import("./shared").Api | null} */
    const api = app.Get()
    if (app.State() !== "active" || !api) {
      return false
    }
    const key = Servers.Current()
    if (key) {
      api.useServer(key)
    }
    return true
  }
  Servers.Changed.Connect(() => {
    reportServer()
  })
  task.spawn(async () => {
    while (true) {
      if (reportServer()) {
        await task.wait(60)
      } else {
        await task.wait(2)
      }
    }
  })

  // Everything the drawing depends on. A render builds again only when this text changes.
  function version() {
    return `${stored.Version()}:${changed.Version()}:${Popover.IsOpen(POPOVER_ID)}:${Theme.Current().id}:${Theme.IsDark()}`
  }

  // A length of time in short words, such as "3h" or "Updated 5m ago".
  /**
   * @param {number} time
   * @param {string} key
   */
  function span(time, key) {
    if (time >= DAY) {
      return I18n.T(`${key}.days`, { count: Math.round(time / DAY) })
    }
    if (time >= HOUR) {
      return I18n.T(`${key}.hours`, { count: Math.round(time / HOUR) })
    }
    return I18n.T(`${key}.minutes`, { count: Math.max(1, Math.round(time / MINUTE)) })
  }

  /** @param {import("./shared").Limit} limit */
  function limitName(limit) {
    if (limit.kind === "session") {
      return I18n.T("limit.session")
    }
    if (limit.kind === "weekly") {
      return I18n.T("limit.weekly")
    }
    return limit.model
  }

  // The card's heading: the provider, then the email, so a Claude and a ChatGPT login on one email
  // read apart.
  /** @param {import("./shared").Account} account */
  function accountName(account) {
    if (account.provider === "chatgpt") {
      if (account.email !== "") {
        return `${I18n.T("provider.chatgpt")} · ${account.email}`
      }
      return I18n.T("provider.chatgpt")
    }
    let name = account.dir
    if (account.email !== "") {
      name = account.email
    }
    return `${I18n.T("provider.claude")} · ${name}`
  }

  /**
   * @param {import("./shared").Limit} limit
   * @param {number} now
   */
  function resetIn(limit, now) {
    if (limit.resetsAt === 0 || limit.resetsAt <= now) {
      return I18n.T("reset.none")
    }
    return span(limit.resetsAt - now, "reset")
  }

  /**
   * @param {import("./shared").Account[]} accounts
   * @param {number} now
   */
  function updated(accounts, now) {
    let latest = 0
    for (const account of accounts) {
      if (account.checkedAt > latest) {
        latest = account.checkedAt
      }
    }
    if (now - latest < MINUTE) {
      return I18n.T("updated.now")
    }
    return span(now - latest, "updated")
  }

  function toggle() {
    const wasOpen = Popover.IsOpen(POPOVER_ID)
    Popover.Toggle({ id: POPOVER_ID, anchorKey: BUTTON_KEY, side: "bottom", align: "end", gap: 6 })
    if (wasOpen) {
      return
    }
    // Opening the card checks again, so the numbers are fresh.
    /** @type {import("./shared").Api | null} */
    const api = app.Get()
    if (app.State() === "active" && api) {
      api.refresh()
    }
  }

  // The header button: one column of bars per account.
  ctx.AddSlot({
    id: "meter",
    at: "session.header",
    order: 5,
    render: (view) => {
      const accounts = shared.list(stored.Get())
      if (accounts.length === 0) {
        return null
      }
      return view.Memo("claude-usage-header", version(), () => {
        const now = System.Now()
        /** @type {UiNode[]} */
        const columns = []
        for (const account of accounts) {
          /** @type {UiNode[]} */
          const bars = []
          for (const limit of shownLimits(account)) {
            bars.push(bar(percentNow(limit, now)))
          }
          let opacity = 1
          if (account.stale) {
            opacity = 0.5
          }
          columns.push(ui.col({ w: 16, gap: 2, opacity: opacity }, bars))
        }

        /** @type {UiBoxProps} */
        const button = {
          key: BUTTON_KEY,
          role: "button",
          h: 28,
          px: 6,
          gap: 4,
          align: "center",
          radius: 6,
          hover: "surface-hover",
          press: "surface-press",
          hoverTransition: "instant",
          label: I18n.T("title"),
          help: I18n.T("title"),
          onPress: view.Handler(toggle),
        }
        if (Popover.IsOpen(POPOVER_ID)) {
          button.fill = "surface-press"
        }
        // The memo keys its root, so the button's own key sits a level down.
        return ui.row({}, [ui.row(button, columns)])
      })
    },
  })

  // The card: each account's limits with their numbers and reset times.
  ctx.AddPopover({
    id: POPOVER_ID,
    title: I18n.T("title"),
    render: (view) => {
      return view.Memo("claude-usage-details", version(), () => {
        const now = System.Now()
        const accounts = shared.list(stored.Get())
        /** @type {UiNode[]} */
        const cards = []
        for (const account of accounts) {
          let dim = 1
          if (account.stale) {
            dim = 0.5
          }
          /** @type {UiNode[]} */
          const lines = [ui.text(accountName(account), NAME)]
          for (const limit of shownLimits(account)) {
            const percent = percentNow(limit, now)
            lines.push(
              ui.row({ gap: 6, align: "center", opacity: dim }, [
                ui.text(limitName(limit), LABEL),
                bar(percent, 1),
                ui.text(`${Math.round(percent)}%`, PERCENT),
                ui.text(resetIn(limit, now), RESET),
              ]),
            )
          }
          if (account.stale && account.checkedAt > 0) {
            lines.push(ui.text(span(now - account.checkedAt, "stale"), NOTE))
          }
          cards.push(ui.col({ gap: 5 }, lines))
        }
        cards.push(ui.text(updated(accounts, now), NOTE))

        return ui.col(
          {
            w: 236,
            pad: 8,
            gap: 10,
            radius: 6,
            fill: "surface-1",
            shadow: "floating",
            label: I18n.T("title"),
          },
          cards,
        )
      })
    },
  })
})