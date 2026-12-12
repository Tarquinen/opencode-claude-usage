// The shapes both halves share. The app half saves a list of accounts in the plugin's store, and
// each window draws that list.

/**
 * One limit of an account.
 * @typedef {object} Limit
 * @property {string} kind "session" is the 5 hour window, "weekly" the 7 day one, and "model" any
 *   other limit, such as a 7 day limit for one model.
 * @property {string} model The label of a "model" limit, such as "Fable", or a window's length such
 *   as "1d". Empty otherwise.
 * @property {number} percent How much of the limit is used, from 0 to 100.
 * @property {number} resetsAt When the limit resets, in milliseconds since the Unix epoch. 0 when
 *   no window is running.
 */

/**
 * One Claude or ChatGPT account.
 * @typedef {object} Account
 * @property {string} [provider] "claude" or "chatgpt". Missing in accounts saved before ChatGPT
 *   was supported, which are all Claude.
 * @property {string} dir Where the login lives: the Claude Code config folder, such as
 *   /home/me/.claude, or "chatgpt:<OpenAI account id>" for a ChatGPT login stored by OpenCode
 *   ("opencode:<server key>:<credential id>" when OpenCode did not record the account id).
 * @property {string} email The account's email. Empty when the folder does not record one.
 * @property {Limit[]} limits
 * @property {number} checkedAt When the limits were last read from Anthropic or OpenAI, in milliseconds.
 *   0 when they never were.
 * @property {boolean} stale The last check failed, so the limits are what an earlier check found.
 */

/**
 * What the app half provides to the windows as the "claude-usage" contract.
 * @typedef {object} Api
 * @property {() => void} refresh Checks every account again now.
 * @property {(key: string) => void} useServer A window works with the server with this key
 *   (`Servers.Current()`), so ChatGPT logins stored there are shown too.
 */

// A list read from the store, as an array. The Luau version of this plugin saved an empty list
// as {} instead of [], and a for loop cannot walk that.
/**
 * @template T
 * @param {T[]} value
 * @returns {T[]}
 */
function list(value) {
  if (Array.isArray(value)) {
    return value
  }
  return []
}

module.exports = {
  STORE: "accounts",
  CONTRACT: "claude-usage",
  list: list,
}
