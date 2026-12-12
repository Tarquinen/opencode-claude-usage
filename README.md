# opencode-claude-usage

Shows your Claude and ChatGPT subscription usage in the OpenCode Desktop session header: the 5 hour and weekly limits of every Claude Code account you are signed in to, and of every ChatGPT login OpenCode has.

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

### ChatGPT

Sign in to OpenAI in OpenCode with ChatGPT Plus/Pro (browser or headless). The plugin reads that login from OpenCode and shows its Codex limits after the Claude accounts. An OpenAI API key has no subscription limits, so it is not shown. As with Claude, the plugin never renews the ChatGPT login; OpenCode renews it the next time it uses the account.

In OpenCode (Rune), the plugin also asks the server each window works with, so a window connected to another machine's OpenCode server shows the ChatGPT login stored there. It asks only that server, not every server Rune lists, and an account stored on both shows once. Claude accounts are always read from the machine Rune runs on.

## Updating

```sh
opencode plugin update github:Tarquinen/opencode-claude-usage
```
