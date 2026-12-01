# ADR 0011: Admin console API and member sign-in (Phase 10)

- Status: accepted (2026-12-02)
- Migration: `054_b2b_console.sql` (rollback in `migrations/rollback/`)
- Code: `src/console/` (API), `assetmap/frontend` under `/console` (pages, Phase 10b)

## Context
Institutions need a small console: overview, API keys, consents, customers (pseudonymous),
assessments, webhook deliveries, usage and billing, audit log, team and roles, white-label basics.
Members (`b2b.org_members`, five roles from `b2b.org_roles`) existed since migration 041 but could
not sign in.

## Decisions

**Separate API, same data path.** `/console/*` is registered beside `/v1` in the gateway, outside
the `/v1` pipeline and its OpenAPI document. It authenticates a member's session instead of an API
key, then reads and writes through the same functions as `/v1` (`withTenant`, RLS, the audit log,
consent revocation, key and webhook lifecycle), with `actorType: 'member'` in every audit event.
Console calls are not metered (they are not API usage).

**Credentials on the membership.** Password hash, authenticator secret, recovery codes and the
lockout counter are columns of `b2b.org_members`, so they are org-scoped and covered by RLS,
re-encryption (`encryptedColumns.ts`), rollback and the coverage checks like everything else. A
person in two organisations has two independent sign-ins. Cross-org lookups the tenant role cannot
make (email → memberships, session token → org, invite token → org) go through three SECURITY
DEFINER resolvers, like `b2b.resolve_api_key`. They read trigger-maintained lookup indexes
(`console_login_index`, `console_session_index`, `member_invite_index`: RLS enabled but not forced,
no rights for `b2b_app`) rather than the forced tables, because a non-superuser owner, as in
production, sees no rows in a forced table without a tenant setting. The gateway then loads and
re-checks the row (status, expiry, revocation) under that org's RLS context.

**Sign-in: email + password + authenticator, for every member.**
- Passwords: scrypt (N=2^15, r=8, p=1), 12–128 characters, not repetitive, not containing the
  email; no composition rules or forced expiry (NIST SP 800-63B style). Unknown emails cost the same
  time as real ones.
- Authenticator: TOTP per RFC 6238 (SHA-1, 30 s, 6 digits, ±1 step), each step usable once.
  Secrets are field-encrypted. Ten one-time recovery codes (keyed hashes) are shown once.
- Lockout: 5 failures lock the membership for 15 minutes (audited as `member.locked`); Redis also
  throttles sign-in per IP (30 / 15 min) and per email (10 / 15 min). Errors never say which part
  was wrong.
- Enrolment is by invitation: a single-use link (`ami_…` in the URL fragment, stored hashed,
  72 hours). Accepting it sets the password and authenticator and activates the member. Issuing a
  new one to an active member is how a lost authenticator is reset; all their sessions end when it is
  accepted. The first owner gets their link from `npm run org -- console-invite <orgId>`.

**Sessions.** Opaque token in an `httpOnly`, `SameSite=Strict` cookie (`Secure` in production),
SHA-256 in `b2b.console_sessions`; 30 minutes idle, 12 hours absolute. Disabling a member revokes
their sessions and unused links in the same transaction. Every state-changing request needs
`X-Console-Request: 1` (a cross-site form cannot set it) and `X-CSRF-Token` (an HMAC of the session
id, returned by sign-in and `GET /console/session`). CORS is off unless `CONSOLE_ORIGINS` lists
origins; then only those are reflected, with credentials.

**Step-up.** A fresh authenticator code (valid 5 minutes) is required to create or rotate a
production API key, create or change a production webhook, rotate any webhook secret, invite a
member, change a member's role or status, issue a reset link, change one's password, or regenerate
recovery codes.

**Roles.** Routes declare the permissions they need; the member's role permissions are read from
`b2b.org_roles` on every request, so a role change applies at once. Managing implies reading
(`consents:manage` ⊇ `consents:read`, `assessments:manage` ⊇ `assessments:read`). Only owners
(`org:manage`) may add, change or remove owners and edit branding; nobody may change their own role
or status (the database also keeps at least one active owner).

| Page | Permission | Owner | Admin | Developer | Analyst | Auditor |
|---|---|:-:|:-:|:-:|:-:|:-:|
| Overview, team list, branding (view) | any member | ✓ | ✓ | ✓ | ✓ | ✓ |
| API keys | `keys:manage` | ✓ | ✓ | ✓ | | |
| Webhooks and deliveries | `webhooks:manage` | ✓ | ✓ | ✓ | | |
| Consents (view) | `consents:read` | ✓ | ✓ | | ✓ | ✓ |
| Consents (revoke) | `consents:manage` | ✓ | ✓ | | | |
| Customers | `customers:read` | ✓ | ✓ | ✓ | ✓ | |
| Assessments | `assessments:read` | ✓ | ✓ | ✓ | ✓ | |
| Usage and billing | `billing:read` | ✓ | ✓ | | | ✓ |
| Audit log | `audit:read` | ✓ | ✓ | | | ✓ |
| Invite / change members | `members:manage` | ✓ | ✓ | | | |
| Branding (edit) | `org:manage` | ✓ | | | | |

The overview shows only the sections the member's role covers. Opening an assessment or estate
report result is audited as `data.accessed`, like an API read.

**Environments.** The console sends `X-Console-Environment: sandbox|production`; the guard applies
the same organisation checks as an API key (suspended orgs get nothing; production only when the org
is active and production is enabled).

**White-label.** `b2b.org_branding`: a logo (PNG, JPEG or WebP by file signature, at most 200 KB;
SVG refused because it can carry script; served with `nosniff` and a sandboxing CSP), a primary
colour (`#rrggbb` with at least 3:1 contrast against both the light and dark console backgrounds;
the text colour on it is chosen automatically) and an email sender name (2–50 plain characters).
The sender name changes only the display name: mail is sent as `"<name> via AssetMap"
<MAIL_FROM_ADDRESS>`, so it cannot spoof another domain.

**Email.** A `Mailer` interface (`src/console/mailer.ts`): `smtp` (nodemailer, any relay), `log`
(development default: the message, including the invite link, goes to stdout) and `none`
(production default until a relay is configured). Whoever invites always receives the link as well,
so onboarding never depends on delivery. Staff email carries no customer data and is AssetMap's own
operational messaging, so it does not go through the sandbox vendor ledger.

## Pages (Phase 10b)
The pages live in `assetmap/frontend/src/console/`, mounted at `/console/*` outside the consumer
app's session bootstrap and loaded as a separate bundle. They call the gateway through
`VITE_GATEWAY_URL` (default `/gateway`; the Vite dev server proxies it to `127.0.0.1:3001` and strips
the prefix, so the cookie stays same-origin). `src/console/api.ts` adds the console headers, opens
the step-up dialog on `STEP_UP_REQUIRED` and retries once, and returns to sign-in on
`SESSION_REQUIRED`. Navigation hides pages the role cannot use (the gateway still enforces it). The
organisation's primary colour replaces the theme's primary colour inside the console. The invitation
token is read from the URL fragment and removed from the address bar before anything else happens.

`npm run test:e2e` in `assetmap/frontend` runs a Playwright smoke test (`e2e/console.smoke.spec.ts`)
against the local gateway and database: it creates an organisation through
`b2b_gateway/src/testing/e2eOrg.ts` (local or CI databases only), enrols the owner from the invitation
link, opens every page, creates a sandbox key, steps up to invite a member, signs out, signs in with
a recovery code, checks that the code is refused a second time, and deletes the organisation.
`CONSOLE_SHOTS=<dir>` also saves a light and dark screenshot of each page.

## Deployment
The cookie is `SameSite=Strict`, so the console and gateway must be on the same site: one origin
behind a proxy that forwards `/gateway/*` to the gateway without the prefix (preferred;
`CONSOLE_ORIGINS` empty, `VITE_GATEWAY_URL=/gateway`) or sibling subdomains such as `console.` and
`api.` under one registrable domain (list the console origin in `CONSOLE_ORIGINS` and set
`VITE_GATEWAY_URL` to the gateway's URL). The frontend's Azure Static Web Apps hosting does not
proxy to the gateway yet, so production needs that proxy before the console can be used there. Set
`CONSOLE_BASE_URL` to the console's public URL and configure `MAIL_TRANSPORT=smtp` with a verified
sending domain before inviting real users. The gateway is not deployed by CI yet.

## Known gaps
- No single sign-on (SAML/OIDC) yet; the session layer does not assume passwords, so it can be added.
- No WebAuthn/passkeys; TOTP only.
- No breached-password check (it would need an external service).
- Sessions are not bound to a device or IP; they are revocable and short-lived instead.
- Account recovery when every owner has lost their authenticator and recovery codes is an AssetMap
  operator action (`console-invite`), which should follow an identity-verification procedure that is
  still to be written.
