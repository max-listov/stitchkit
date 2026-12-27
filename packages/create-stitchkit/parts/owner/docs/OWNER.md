# The page of the owner

`/en/owner` opens for one person. There is no registration and no list of users.

## The password

```bash
bun run owner:password
```

The command makes a strong password, shows it once and writes its hash into `.env` as
`OWNER_PASSWORD_HASH`. Start the application again after it.

| You want | Run |
|---|---|
| your own password, 12 characters or more | `bun run owner:password --stdin < password.txt` |
| the line for the environment of a server | `bun run owner:password --print` |
| to sign every browser out | make a new password: the cookie is signed with its hash |

A browser stays signed in for 30 days.

## What is behind the sign-in

- **On the page:** put it inside `<OwnerPage>` in
  `packages/frontend/src/app/[locale]/owner/page.tsx`. It appears after the sign-in.
- **On the server:** give the operation `scope: 'owner'` in its contract. Hiding something on
  the page protects nothing; the scope does. `packages/backend/src/lib/access.ts` holds the rule.

An operation with this scope is served over HTTP only: MCP and the command line know no owner.

## Guessing the password

Five tries in 15 minutes from one address, thirty from all of them together. The numbers are in
`packages/backend/src/lib/owner.ts`.

The address of a visitor reaches the API only when you say how many proxies stand in front of
the web role:

| In front of the web role | `TRUSTED_PROXIES` |
|---|---|
| nothing, or you do not know | leave it unset: only the common limit counts |
| one nginx, Caddy or load balancer | `1` |
| a CDN and then nginx | `2` |

Both roles read it. An address that the visitor writes into `x-forwarded-for` is never
believed. The API believes only a web role on the same machine; for one elsewhere, name it in
`trustProxy` in `packages/backend/src/index.ts`.
