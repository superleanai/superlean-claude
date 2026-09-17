# Superlean

One-command setup for Claude Code through SuperleanAI:

```sh
npx superlean-claude@latest
```

Requires Node.js 22+ with npm on macOS, Linux, or WSL.

The first run checks your existing Claude subscription login, opens Superlean's
dashboard sign-in, and asks you to approve **Connect Claude Code** with the code
shown in your terminal. The launcher obtains your Superlean key automatically,
saves the environment settings, and starts Claude Code in your current project.
If Claude is signed out, run `claude auth login` without proxy environment
settings first. Superlean does not read or copy your Claude credentials.

In a new terminal, subsequent sessions use:

```sh
superlean-claude
superlean-claude --resume
superlean-claude login  # reconnect to Superlean after expiry or revocation
```

npm may ask to download the installer; `npx --yes superlean-claude@latest` skips
that prompt. The npm syntax is `npx superlean-claude`, rather than
`npx install superlean-claude`.

The installer writes an executable shell launcher to `~/.superlean/bin` and adds
that directory to Bash or Zsh startup files. An existing Claude Code installation is
used when available; otherwise npm downloads the official package into its cache.
Arguments and the current project directory are preserved.

Every Claude launch checks `claude auth status` without environment credentials
and requires a logged-in `claude.ai` session. Claude's reported status is used;
its credential files are never inspected. See the
[Claude CLI reference](https://code.claude.com/docs/en/cli-reference).

After Superlean sign-in, the launcher sources `~/.superlean/claude.env.sh`:

```sh
unset ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN
export ANTHROPIC_BASE_URL='https://api.superleanai.com/anthropic'
export ANTHROPIC_API_KEY=''
export ANTHROPIC_CUSTOM_HEADERS='X-SuperleanAI-Key: <your Superlean key>'
```

The `/anthropic` route is required by the gateway's Claude subscription profile.
The empty API key lets Claude use its own saved subscription session. The custom
header identifies your Superlean account and is removed before forwarding.
See [Claude environment variables](https://code.claude.com/docs/en/env-vars).

The credential file has owner-only permissions and is preserved on reinstall.
Reconnecting reuses an existing usable Claude Code key. A new key is created
only when none is usable. You can revoke keys in the dashboard's **API Keys**
page. Existing subscription and key expiry rules apply.

The launcher sources `~/.superlean/defaults.sh` and personal
`~/.superlean/env.sh` first. Claude's generated proxy settings take precedence.
Edit [shell/env.sh](shell/env.sh) to ship shared defaults. Keep user keys out of
the published package.

Install without launching using `npx superlean-claude@latest install`. Use
`--no-profile` to skip startup file edits. Other shells receive a PATH command
to adapt to their shell. Existing terminals need that PATH command or a new
terminal before the short launcher command works.

Pass Claude Code flags such as `--help` through the npm entry point with `--`:

```sh
npx superlean-claude@latest -- --help
```

Local checks:

```sh
npm test
npm run check
npm pack --dry-run
node bin/superlean.js --help
```

The login protocol is documented in
[docs/service-login.md](docs/service-login.md).

## License

MIT © SuperleanAI. See [LICENSE](LICENSE).
