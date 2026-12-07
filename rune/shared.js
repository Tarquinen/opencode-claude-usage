// The shapes both halves share. The app half saves a list of accounts in the plugin's store, and
// each window draws that list.

/**
 * One limit of an account.
 * @typedef {object} Limit
 * @property {string} kind "session" is the 5 hour window, "weekly" the 7 day one, and "model" a
 *   7 day limit for one model.
 * @property {string} model The model's name for a "model" limit, such as "Fable". Empty otherwise.
 * @property {number} percent How much of the limit is used, from 0 to 100.
 * @property {number} resetsAt When the limit resets, in milliseconds since the Unix epoch. 0 when
 *   no window is running.
 */

/**
 * One Claude account.
 * @typedef {object} Account
 * @property {string} dir The Claude Code config folder, such as /home/me/.claude.
 * @property {string} email The account's email. Empty when the folder does not record one.
 * @property {Limit[]} limits
 * @property {number} checkedAt When the limits were last read from Anthropic, in milliseconds.
 *   0 when they never were.
 * @property {boolean} stale The last check failed, so the limits are what an earlier check found.
 */

/**
 * What the app half provides to the windows as the "claude-usage" contract.
 * @typedef {object} Api
 * @property {() => void} refresh Checks every account again now.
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
