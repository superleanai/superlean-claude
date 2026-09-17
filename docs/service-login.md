# Superlean CLI login

## Existing service

The live dashboard redirects through Keycloak at
`https://auth.superleanai.com/realms/superleanai` using the confidential client
`superleanai-dashboard`. Its public login offers Google sign-in and registration.
The public [OIDC discovery document](https://auth.superleanai.com/realms/superleanai/.well-known/openid-configuration)
also advertises device authorization, but the dashboard's existing login/session
and API-key machinery makes a browser approval handoff possible without adding
another Keycloak client.

The CLI transport is in `lib/service-login.js`.

## First run

1. Run `claude auth status` without environment credentials and require
   `loggedIn: true` with `authMethod: "claude.ai"`.
2. If a Superlean key is already saved, apply it and start Claude Code.
3. Otherwise start a login flow, open the dashboard's approval URL, and print
   its verification code in the terminal. Browserless/SSH users can open the URL
   on another machine.
4. The dashboard uses its existing Keycloak login and Google sign-in. The user
   checks the code and approves **Connect Claude Code** in a CSRF-protected form.
5. The CLI polls with its private verifier, receives an existing usable Claude
   Code key (or a new one if none exists), writes `~/.superlean/claude.env.sh`
   with permissions 0600, and starts Claude Code. No key copying is required.

## Protocol

All transport requests use HTTPS in production. The CLI generates a 32-byte
random base64url verifier and computes the base64url SHA-256 of that verifier.
The verifier remains in the terminal process; the browser only receives an
opaque public flow ID. Requests never put keys or verifiers in URLs.

```http
POST https://dashboard.superleanai.com/api/cli/login
Content-Type: application/json

{"code_challenge":"<base64url SHA-256 of verifier>"}
```

Response (201):

```json
{
  "flow_id":"<opaque 32-byte base64url ID>",
  "verification_uri":"/cli/authorize?flow=<ID>",
  "user_code":"<first four ID characters>-<next four>",
  "expires_in":600,
  "interval":2
}
```

The browser opens `/cli/authorize?flow=<ID>`. A signed-out browser goes through
`/login` and the existing Keycloak callback, preserving this specific return
path. Approval uses the signed-in dashboard session and its existing CSRF token.
GET never issues a key. The flow records the approving user's ID only.

The CLI polls:

```http
POST https://dashboard.superleanai.com/api/cli/login/token
Content-Type: application/json

{"flow_id":"<ID>","code_verifier":"<private verifier>"}
```

Responses:

- 202: `{"error":"authorization_pending"}` — wait for approval.
- 200: `{"user_key":"<Superlean Claude Code JWT>"}` — save and launch.
- 401: `{"error":"invalid_grant"}` — wrong verifier.
- 402: `{"error":"subscription_required"}` — the account lacks access under
  the current subscription/open-passthrough rules.
- 410: `{"error":"expired_token"}` — flow expired or was already redeemed.

The backend locks the flow while checking its verifier and locks the user while
retrieving or creating a key. Redemption and flow deletion occur in one
transaction. Concurrent login flows for one account return the same usable key.
Keys use the existing `anthropic` provider, Ed25519 JWT signing,
empty upstream credential bytes, subscription-derived access window, annual JWT
ceiling and dashboard revocation model. New keys preserve immutable issuance
times for identical JWT signing on reuse. Legacy entries retain their key ID
but require one restoration of JWT times from the creation time and annual
ceiling; their first returned JWT can differ from the original. No raw key is
stored in the database.

The generated Claude settings use
`ANTHROPIC_BASE_URL=https://api.superleanai.com/anthropic`, an empty
`ANTHROPIC_API_KEY`, and `X-SuperleanAI-Key: <JWT>`. The profile forwards Claude's
own subscription credential upstream; the Superlean header attributes usage.
