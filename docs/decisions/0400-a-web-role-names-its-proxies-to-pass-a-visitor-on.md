---
title: "ADR 0400 — A web role names its proxies to pass a visitor on"
description: "forwardToApi sends the API the address of the visitor only when the deployment says how many proxies stand in front of the web role."
type: decision
status: accepted
created: 2026-12-26
updated: 2026-12-26
---

# ADR 0400 — A web role names its proxies to pass a visitor on

**Relations:** Serves **I10**, **I12**. Extends [ADR 0340](0340-the-http-input-boundary-trusts-nothing-by-default.md) to a request that a web role forwards.

## Context

`forwardToApi` passed no address of the visitor, so the API role saw the web role as the peer of every request. A limit of five requests a minute for one address was five a minute for the whole site.

The web role cannot check the header itself. A route handler of Next.js gets `x-forwarded-for` and no address of the connection. Next.js writes the address of the socket there only when the header is absent: with nothing in front, the handler gets the visitor's own words.

## Decision

`trustedProxies` says how many proxies of the deployment stand in front of the web role. The entry that many places from the right was written by the outermost of them, and that one address goes to the API as the whole header. What the visitor wrote is to the left of it and goes nowhere.

- Unset, no address is sent. The API sees the web role and has to treat it as nobody in particular.
- A chain shorter than the count, or an entry that is not an IP address, sends nothing: the request did not come through every proxy.
- `0` is refused. It would mean "believe the socket", and there is no socket to believe.

The API believes the header by its own `trustProxy`, unchanged: the peer must be the web role.

Rejected:

- Allowing `x-forwarded-for` in `extraRequestHeaders`. It passes the visitor's words on.
- A function that returns the address. Every application would write the same walk through the header, and the mistake is to take the first entry.
- A secret between the roles. It proves that the web role speaks and says nothing about where the web role got the address.

## Proof

`packages/core/tests/api-proxy-visitor-address.test.ts` asks a real API role through a real web role with forged headers: `203.0.113.9, 198.51.100.7` behind one proxy is `198.51.100.7`, and without a named proxy it is the web role's own address.

## Consequences

- The count is a promise about the network: the web role must not be reachable around its proxies.
- A limit by address needs a second one for the whole site, for requests that carry no address.
