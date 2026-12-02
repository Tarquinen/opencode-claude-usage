# opencode-claude-usage

Shows your Claude subscription usage in the OpenCode Desktop session header: the 5 hour and weekly limits of every Claude Code account you are signed in to.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/dark.png">
  <img src="assets/light.png" width="264" alt="Usage bars in the session header, with the details card open for three accounts">
</picture>

## Installation

Requires OpenCode Desktop 2.3.0 or newer on Linux, macOS or Windows. On macOS the login is read from the Keychain, where Claude Code keeps it.

1. Install Claude Code and sign in with `claude auth login`. An existing login is reused.
2. Install the plugin:

   ```sh
   opencode plugin add github:Tarquinen/opencode-claude-usage
   ```

The usage bars appear in the header of every session. Hover or click them for details.

Extra accounts are picked up from any `~/.claude-*` folder, such as one signed in with `CLAUDE_CONFIG_DIR="$HOME/.claude-2" claude auth login`.

An account's login expires after a few hours without use, and the plugin never renews it, because that could sign the account out of Claude Code. Until Claude Code next uses the account, its bars show the last numbers read, marked "Last checked".

## Updating

```sh
opencode plugin update github:Tarquinen/opencode-claude-usage
```
