# Superlean

One-command setup for Claude Code through SuperleanAI:

```sh
npx superlean-claude@latest
```

Requires Node.js 22.13+ with npm on macOS, Linux, or WSL.

The first run checks your existing Claude subscription login, opens Superlean's
dashboard sign-in, and asks you to approve **Connect Claude Code** with the code
shown in your terminal. The launcher obtains your Superlean key automatically,
saves the environment settings, and starts Claude Code in your current project.
If Claude is signed out, run `claude auth login` without proxy environment
settings first, or [use an Anthropic API key](#use-your-anthropic-api-key). Cloud
provisioning reuses the saved Claude sign-in locally as described below.

In a new terminal, subsequent sessions use:

```sh
sclaude
sclaude --resume
sclaude api-key on           # use your Anthropic API key instead of a Claude plan
sclaude --cloud "Your task"  # create a cloud session with Superlean routing
sclaude-desktop             # open Desktop using a saved cloud environment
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
and requires a logged-in `claude.ai` session. After `sclaude api-key on` it
requires an API key instead. Cloud provisioning also authenticates
the environment API calls described below. See the
[Claude CLI reference](https://code.claude.com/docs/en/cli-reference).

After Superlean sign-in, the launcher sources `~/.superlean/claude.env.sh`:

```sh
unset ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN
export ANTHROPIC_BASE_URL='https://api.superleanai.com/anthropic'
export ANTHROPIC_API_KEY=''
export ANTHROPIC_CUSTOM_HEADERS='X-SuperleanAI-Key: <your Superlean key>'
```

The `/anthropic` route is required by the gateway's Claude subscription profile.
The empty API key lets Claude use its own saved subscription session. After
`sclaude api-key on` the launcher puts your own key back. The custom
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

Fully quit Claude Desktop, including its tray icon, then run:

```sh
sclaude-desktop
```

The launcher automatically looks up or creates a personal **Superlean** cloud
environment, saves your endpoint and authentication header, permits the endpoint
hostname in its network settings, and verifies the saved result with Claude.
Desktop starts with that environment selected for new sessions. There is no
manual environment form, ID registration, local interception proxy, or CA trust.

Every startup checks Claude's live environment list and configuration. An active
matching environment is reused without another creation or update. If it was
archived or deleted, the launcher creates and verifies a replacement. Changed
endpoint/header settings and a missing network allowlist entry are updated while
preserving other variables, setup scripts, package-manager/MCP access, and
network restrictions. An API/authentication failure stops startup rather than
claiming the environment is ready.

Creation initially sends no Superlean authentication header. Ownership is checked
against the signed-in account using Claude's authenticated environment list
before the header is saved, and the final configuration is read back. Shared or
other users' environments are never given your personal Superlean key. This list
check matters because legacy detail responses omit ownership metadata.

For CLI cloud sessions:

```sh
sclaude --cloud "Your task"
```

The same live provisioning runs first, and the verified ID is selected through
Claude's `remote.defaultEnvironmentId` setting for that invocation. Other supplied
settings are preserved. **Cloud provisioning currently requires a signed-in
Claude Desktop installation**, including when invoked from the CLI. For CLI
cloud launches, Claude Code and Desktop must use the same account and
organization. Ordinary local `sclaude` sessions do not require Desktop.

The browser and mobile app have their own environment selectors. Choose
**Superlean** there when creating new sessions. Continuing a session created with
this environment keeps its saved configuration. Cloud workers retain their own
Claude credentials; the empty local `ANTHROPIC_API_KEY` is not copied to them.
See [Claude cloud environments](https://code.claude.com/docs/en/cloud-environments).

### Authentication and local changes

Desktop provisioning reads only the Claude Desktop cookies needed to authenticate
requests to `https://claude.ai`. Encrypted cookies use **Claude Safe Storage** in
the macOS keychain or the Claude entry in Linux's desktop keyring. macOS may ask
you to allow keychain access; no certificate trust is added. Linux needs either
`secret-tool` (`libsecret-tools`) or GJS with libsecret introspection. Sign in to
Desktop once before using cloud provisioning. Desktop remains closed while its
saved environment-selection preference is changed through LevelDB's lock.
Unknown preference formats stop the launch without overwriting them.

CLI cloud provisioning additionally reads the existing Claude Code OAuth sign-in
to verify its account/organization against Desktop. Expired CLI tokens are
refreshed through Claude's own login command and credential writer. Other local
CLI launches continue to use `claude auth status` for the sign-in check.

The provisioning client uses Claude cookies/tokens in memory only for calls to
Claude's fixed API origins. It does not write them to Superlean's configuration
or put them in the cloud environment, and discards its credential references
before launching the client. Provisioning requests refuse redirects and
unexpected destinations.
Only a verified environment ID, account/organization identity, configuration hash,
and verification timestamp are cached under `~/.superlean`.

Environment variables are visible to anyone who uses their environment. Keep
this environment personal. Use a new session after configuration changes to get
fresh worker settings. Reopening an older session can keep its previous values
until the worker restarts.

Upgrading removes the old Superlean CA trust and local signing keys using their
exact retained certificates. Other certificates are preserved. Removal may ask
for macOS authorization once. No OpenSSL or certutil is needed for normal
operation; removing existing Linux NSS trust requires certutil (`libnss3-tools`).

```sh
sclaude-desktop --check       # live verification; no environment creation/update
sclaude-desktop --setup       # run the same automatic provisioning and launch
sclaude-desktop --remove-ca   # remove old trust and keys without launching
sclaude-desktop --forget-environment # clear the local cache; next launch reconciles
```

`--check` exits unsuccessfully if the cached environment is missing, archived, or
misconfigured. Normal startup repairs it. `--set-environment env_ID` explicitly
chooses an existing personal environment, verifies/configures it, and exits.
`--forget-environment` does not archive a cloud environment or remove your login.

Desktop supports macOS and Linux. Use `SUPERLEAN_DESKTOP_BINARY` for a nonstandard
executable and `SUPERLEAN_DESKTOP_DATA_DIR` for a nonstandard profile directory,
in `~/.superlean/env.sh`. The installer retains its Node executable so later shell
version switches do not run the cloud helper under an older Node. Node 22.13+ is
required for the read-only SQLite cookie query. Existing unrelated proxy and CA
settings are preserved. Local token-count response mocking is no longer available.

This compatibility integration uses Claude's environment APIs and Desktop
preference format. Upstream protocol changes may require a package update.
Native macOS keychain enforcement must be tested on a Mac; automated macOS tests
use simulated keychain results and real encryption fixtures.

## Use your Anthropic API key

`sclaude` uses your Claude plan. To use an Anthropic API key instead, turn it on:

```sh
npx superlean-claude@latest api-key on   # once
sclaude                                  # as always
sclaude api-key                          # what sclaude uses now
sclaude api-key off                      # your Claude plan again
```

Anthropic bills you for what you use with the key. Until you turn it on, Superlean
refuses a key that Claude Code finds, for example in the settings of a project,
and sends nothing. When the key is turned on and Claude Code has none, `sclaude`
says so and does not start.

- The key comes from where Claude Code finds it: `ANTHROPIC_API_KEY` in your
  shell or in `~/.superlean/env.sh`, your Claude Code settings, an
  `apiKeyHelper`, or a sign-in with `claude auth login --console`.
- Claude Code asks once whether to use an `ANTHROPIC_API_KEY`. Choose Yes.
  Without a Yes, sessions at the keyboard and in the background stay with your
  Claude plan if you are signed in to one. You can change the answer in `/config`,
  under **Use custom API key**. With `-p` Claude Code uses the key without asking.
- For background sessions a change counts after `claude daemon stop --any`, which
  ends the open ones. Continue them with `sclaude --resume`.
- `sclaude` saves your choice, never the key. Superlean's server passes the key
  on to Anthropic and does not store it.
- Commands that Claude runs can read `ANTHROPIC_API_KEY`. If one prints it, the
  key becomes part of the conversation. With
  `export CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` Claude Code hides it from them, and
  the keys of cloud providers too.
- Cloud sessions and Claude Desktop always use your Claude plan.

## Test a local checkout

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
