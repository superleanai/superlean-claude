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
sclaude
sclaude --resume
sclaude --cloud "Your task"  # create a cloud session with Superlean routing
sclaude-desktop             # start Desktop with cloud-session injection
sclaude login  # reconnect to Superlean after expiry or revocation
```

npm may ask to download the installer; `npx --yes superlean-claude@latest` skips
that prompt. The npm syntax is `npx superlean-claude`, rather than
`npx install superlean-claude`.

The installer writes executable shell launchers to `~/.superlean/bin` and adds
that directory to Bash or Zsh startup files. An existing Claude Code installation is
used when available; otherwise npm downloads the official package into its cache.
Arguments and the current project directory are preserved.

Every CLI launch checks `claude auth status` without environment credentials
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

## Cloud sessions and Desktop

`sclaude --cloud "Your task"` injects the Superlean endpoint and authentication
header into the new cloud session. Open that session in the browser or Desktop
to continue it using the same routing. The cloud worker keeps its own Claude
credential; the empty local `ANTHROPIC_API_KEY` is not injected into the cloud.

For sessions created in Desktop, fully quit Claude Desktop, including its tray
icon, then run:

```sh
sclaude-desktop
```

Choose **Cloud** and start a new session. Desktop must be started from this
launcher for injection to apply. Sessions already created have their existing
configuration. Desktop uses its own saved sign-in and does not need a separate
CLI login. `sclaude-desktop login` reconnects Superlean.

Cloud launch requires **OpenSSL**. The first cloud launch creates a local CA and
server certificate under `~/.superlean/cloud`, with private keys restricted to
your user. The CLI trusts that CA only for the launched process. Desktop needs
the CA in your user certificate store: on Linux, install **certutil** (the
`libnss3-tools` package on Debian/Ubuntu); on macOS, the launcher uses the login
keychain and the OS may ask you to approve trust. Desktop supports macOS and
Linux; the CLI also works in WSL. Set `SUPERLEAN_DESKTOP_BINARY` in your personal
`~/.superlean/env.sh` if Desktop is installed in a different location.

Preflight and certificate removal:

```sh
sclaude-desktop --check
sclaude-desktop --remove-ca
```

The packaged helper uses Node's built-in networking and OpenSSL. It listens on a
random loopback port for the lifetime of the launched client, terminates TLS for
`api.anthropic.com` and `claude.ai`, and modifies session-creation requests only.
Other TLS hosts pass through as opaque tunnels. It records no request bodies,
headers, prompts, or Claude credentials and needs no Python or mitmproxy.
Desktop creation is translated to the legacy API used by the CLI for per-session
variables, then returned in Desktop's response format. Signed device-bound
requests pass through unchanged. Project/agent session creation is not supported
by this adapter. This is a compatibility integration with Claude's session APIs,
so upstream protocol changes may require a package update.

The helper currently connects directly upstream; chaining it through an existing
corporate forwarding proxy is not supported. Keep the cloud environment's network
access configured to allow `api.superleanai.com`.

## Test a local checkout

For a local Desktop UI experiment, an optional synthetic token-count response is
installed at `~/.superlean/mock-count-tokens.json`. Fully quit Desktop, then run:

```sh
sclaude-desktop --mock-count-tokens
```

This intercepts local `POST /anthropic/v1/messages/count_tokens` calls to your
configured Superlean host and returns the fixture without contacting the API.
The default fixture returns `input_tokens: 50000` plus a `superlean_cut` object
describing a **mock** reduction from 100000 tokens to 50000. Edit the JSON while
Desktop runs to try other counts or metadata; it is reloaded for every matching
request and preserved on reinstall. Use `--mock-count-tokens=/absolute/file.json`
to choose another response file. Inference requests continue upstream normally.

The terminal prints `Superlean MOCK count_tokens matched` for every intercepted
call, without recording the prompt or credentials. Without the flag, the gateway
remains an opaque TLS tunnel and no token-count response is mocked. Mock mode
temporarily terminates TLS for the gateway host as well as the two Claude hosts.

**Cloud-worker calls do not pass through the local Desktop proxy.** Seeing
`count_tokens` in Superlean's server logs alone does not establish that Desktop
made the call locally. If the terminal shows no matching mock event, an API-side
mock is needed for that request path. Also, the client token-count code reads the
numeric `input_tokens` field; returning extra `superlean_cut` metadata does not
create a branded savings label in an unmodified Claude UI. These synthetic counts
are for UI experiments and do not measure actual token or billing savings.

With Node.js 22+ selected, install this checkout without changing shell profiles:

```sh
node bin/superlean.js install --no-profile
```

This updates both launchers under `~/.superlean/bin`, preserving your existing
Superlean sign-in and personal environment file. If that directory is not already
on your PATH, use `~/.superlean/bin/sclaude` and
`~/.superlean/bin/sclaude-desktop` directly. No npm publication is needed.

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
