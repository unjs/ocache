# `http/request.ts` — bypass and request narrowing

The directory has one rule: **a handler may read exactly what the key covers**. `keyHeaderNames` controls narrowing in `config.ts`. `filters.ts` computes the allowlisted subsets used by this module and `key.ts`. The two modules must not derive separate subsets.

## Bypass

Non-GET/HEAD requests and every request with a `Range` header **bypass the cache**. This is the built-in part of `resolveBypass`. Compose it with, and never replace it with, the caller's `shouldBypassCache` (issue #50). Bypassed requests reach the handler without changes, including their bodies. A rewritten `Request` would otherwise omit the body.

Base narrowing on the **combined** decision, not only the built-in decision (finding 09). Earlier code considered a GET cacheable before the caller's `shouldBypassCache` excluded it. It removed credentials from the requests that the caller had explicitly exempted. Bypass is the escape path documented by the credential defaults. The defect caused anonymous or 401 output on every authenticated request. The structure enforces this now: `defineCachedHandler` awaits `resolveBypass` and serves the bypassed request itself, so `narrowRequest` runs only on the far side of the combined decision and can never see an exempted request. Its own `isBypassedMethod` check is a pure guard against a future caller, not the decision.

Compute the decision **exactly once per call**. The caller's hook can be asynchronous, expensive, or have side effects. `defineCachedHandler` calls `resolveBypass` once, before `cachedFn`, and returns `handler(event)` directly when it is true.

Do not route this through `cache.ts`. An earlier version passed `shouldBypassCache` in `_opts` and let `cache.ts` skip to the raw resolver. Because `cache.ts` invokes `fn(...args)` with only the caller's arguments, the resolver could not see the verdict, so the verdict had to travel out of band in `config.bypassed` — a per-handler `WeakMap` keyed by event, holding per-request state on a per-handler object for the lifetime of the handler. Deciding one level up removes the channel: the resolver runs only for cacheable requests. `_opts.shouldBypassCache` must stay explicitly `undefined`, since `_opts` spreads the caller options and `cache.ts` would otherwise call the hook a second time.

**`Range` specifically** (finding 07) is the request-side part of the 206 fix. The status allowlist also excludes 206. `Range` was forwarded but was absent from the key and `Vary`. A range-aware handler such as a static-file, media, or `serveStatic` handler could store a partial representation under the range-free key. One `curl -r 0-0` request stored a one-byte body with `Content-Range`. Every later GET without `Range` received that truncated body for the full TTL. Synthesized `s-maxage` also sent it to shared CDNs. RFC 9110 §15.3.7 and RFC 9111 §3.3 state that a 206 answers only the request that specified the range. Combining partial responses is out of scope. Request bypass is the cheaper protection because no partial response is stored and `serialize` does not buffer a large partial body. This is a breaking change. A ranged request now also skips narrowing, as all bypassed requests do. It receives no `x-cache`, `etag`, or `cache-control` synthesis.

Return bypassed responses without changes. A bypassed call never enters `cachedFn`, so `serialize` never runs and the handler's live `Response` flows straight back out of `defineCachedHandler`. Do not buffer its body. Streaming and binary bodies must survive. Do not synthesize cache headers or a false `304` for a non-cacheable method. This differs from the old path, which always serialized.

## What the handler sees

The header filter is an **allowlist**. A header reaches the handler only when it appears in `keyHeaderNames` or is `cookie` under the three-way rule below. Remove every other header on cacheable calls. `host` is the one rewritten name: narrowing replaces its value with the keyed URL authority. There is no exemption list.

Narrowing builds the filtered list by `get()` on the kept names rather than iterating `event.req.headers`. Lookups are case-insensitive and `get()` joins repeated values as iteration does (`set-cookie` aside, which is not a request header), so the rebuilt request is unchanged. Iteration reads every header, so anything that observes header access would see the cached call depend on headers no key covers.

Forward `varies` headers. Their values are part of the key, so the handler can safely read them. Reading them is the reason to declare them. Earlier code removed declared `varies` headers instead of forwarding them. For example, `varies: ["accept-language"]` produced separate keys and correct `Vary`, but every entry contained the default rendering. Correct forwarding was therefore a breaking behavior change.

Earlier code also forwarded every undeclared header. It removed only `authorization`, `proxy-authorization`, and `cookie`, which treated three examples as the full problem. Any other header read by the handler could affect output without affecting the key. For example, a MISS with `x-api-key: alice` stored Alice's tenant page under a shared key. It advertised synthesized `max-age=N` without `Vary` and replayed the page to later callers. This is the same credential defect under a different header name. `x-forwarded-host` causes the h3#1524 cross-tenant collision through another path when the key contains the same internal proxy authority for every tenant. Other examples are `origin` copied into CORS output, `accept` or `accept-language` used for negotiation, and `x-forwarded-proto` used for absolute links.

This change is broad and breaking. A handler that reads an undeclared header now receives `null` and produces the default variant. Declare the header in `varies` to key, expose, and advertise it. Alternatively, exclude those requests with `shouldBypassCache`. The default now fails closed by sharing one default rendering instead of sharing one caller's rendering. This matches the existing credential policy.

This rule is the request-side counterpart to `hasUnkeyedVary` in `.agents/http/response.md`. The response side refuses to store output that varies on an unkeyed header. The request side refuses to expose that header to the handler. A route that is wrong in both directions triggers both protections.

### There is no exemption list

`filters.ts` used to export `safeHeaderNames`, six headers that narrowing forwarded unkeyed: the two conditional validators and the four trace headers. It is removed. The justification for each was that no key could usefully cover it — but "no key covers it" is the argument for **removing** a header, not for exempting it. Every exempt header was a channel for attacker-controlled data to reach the handler with no key covering the result. Echoing `x-request-id` into a cacheable 200 stored one caller's value and replayed it to every later caller for the full TTL. With the allowlist otherwise closed, these six were the only remaining channel, so the exemption carried the entire residual risk.

- **`if-none-match` / `if-modified-since`** were exempt because `defaultHandleCacheHeaders` read them from `event.req` in `http/index.ts` _after_ narrowing had already replaced that request. Removing them alone left 304 responses working on a HIT and never firing on a MISS. That is now fixed at the source rather than by exemption: `readConditions` captures both from the original request before narrowing, and `http/index.ts` passes them through `CacheConditions`. The rejected form of this fix predates `CacheConditions` carrying the values; the hook already received a conditions object, so the values had somewhere to go.

  The earlier defence — that a handler can derive only 304 and 412 from them, and neither is in `cacheableStatuses` — is a claim about well-behaved handlers, not an enforced invariant. Nothing stopped a handler from rendering a validator into a 200.

- **`traceparent`, `tracestate`, `x-request-id`, `x-correlation-id`** were exempt for logging and trace propagation. They are unique per request by design, so a handler that renders one produces output no key can cover, and `varies` cannot help: it would produce one entry per request. Removing all four is deliberate rather than removing only the non-standard `x-` pair. Splitting the set would have kept the W3C pair on the argument that nothing sensibly renders opaque plumbing — the same "handlers behave" reasoning that justified the whole list. A handler needing trace context must read it from the framework event or middleware, which narrowing does not touch, never from `event.req`.

**Consequence.** A handler can no longer do its own conditional handling. `serveStatic`-style routes that branch on `if-modified-since`, and proxy routes that forward validators upstream, now always render the full representation; ocache alone decides 304, from validators it captured itself. This is a breaking change and it removes the earlier "handler's own 304 poisons the unconditional path" failure by construction — a handler cannot branch on a header it cannot see. Declaring a validator in `varies` is the escape hatch, at one entry per distinct validator; `shouldBypassCache` is usually the better answer.

### `host`

`host` is the one rewritten name, not an exemption. Narrowing removes the raw header and sets `host` to `(event.url ?? new URL(event.req.url)).host` — the host component of the very authority `resolveKey` hashes. A handler that renders a canonical link, an absolute asset URL, or a `Location` from `host` therefore renders from keyed data by construction.

The old exemption assumed the two always agree. They agree only on adapters that build the URL _from_ `Host`. An adapter that resolves `event.url` from the connection, from a fixed base, or from a trusted proxy header leaves `Host` attacker-controlled and unkeyed. `Host: a.example` and `Host: b.example` on one resolved authority then shared an entry, and the first tenant's rendering was replayed under a synthesized `max-age` with no `Vary`. This is the same defect that `x-forwarded-host` has, reached through the one header the allowlist still exempted.

Normalizing, rather than removing, keeps host-dependent rendering working on the adapters where it was already correct. An authority-less URL (`file:`, `data:`) has no host to give, so the handler sees none. `varies: ["host"]` still puts `host` in `keyHeaderNames`; the raw header is then keyed, so narrowing forwards it unchanged and skips normalization.

`user-agent` and `baggage` were never exempt and there is now nothing to exempt them from. Device and bot branching commonly use `user-agent`. OTel `baggage` is designed for application values such as tenant IDs and feature flags. Declare either in `varies` when it affects output.

### Cookies (request side)

By default, cookies do not affect caching. Remove the `Cookie` header before the handler runs and do not vary the key by it. Two options affect only this request-side rule. The response-side rule cannot be changed. See `.agents/http/response.md`.

- `varies: ["cookie"]` is the **coarse** option. It is symmetric with `varies: ["authorization"]`, which is equivalent to `allowAuthorization: true`. `cookie` remains in `keyHeaderNames`, so the raw header affects the key and reaches the handler without changes. This is correct by construction. The caller accepts one entry for each distinct raw `Cookie` value, which is effectively one entry per visitor. Earlier code hashed the raw header but removed it before the handler. The handler then wrote the cookie-free default into every cookie-specific entry. This created N equal entries with no output variation. It also caused a key rebuilt from a served event to differ from the written key. Therefore, documented code such as `.invalidate(event)` after `handler(event)` purged nothing. That behavior also contradicted the rule that `varies` headers are visible.
- `allowCookies: string[]` is the preferred **fine** option. Only listed cookie names remain in the visible `Cookie` header and affect the key. `filterCookie` sorts them, so order does not matter. This option **overrides** `varies: ["cookie"]` in both directions. Remove `cookie` from `keyHeaderNames` because the allowlist hash is more precise. Never expose the raw header. Add `cookie` to `varyHeaderNames`, so `allowCookies` always emits `Vary: Cookie`.

Implement this as three branches in narrowing. Use the filtered subset when an allowlist exists. Otherwise, forward the raw header when `keyHeaderNames` contains `cookie`. Remove it in all other cases.

### Query (request side)

By default, no query parameter affects caching. `resolveHandlerConfig` resolves an unset `allowQuery` to an **empty allowlist**, not to `undefined`, so a query-less handler is the default and a keyed parameter is an opt-in — the same shape as cookies and headers. `undefined` in `HandlerConfig.allowedQueryNames` means the opposite of the option: it is reachable only through `allowQuery: true` and means "do not filter". Keep that inversion inside `config.ts`; `key.ts` and `request.ts` read the resolved field and must not consult `opts.allowQuery`.

`allowQuery: true` exists because the allowlist has no wildcard and the alternatives do not cover a route whose parameter names are unknown, such as a proxy or a search endpoint: a custom `getKey` replaces the key but does **not** disable URL filtering, so the handler would still receive a query-less URL, and no list of names can be written for an open-ended query. `false` and `[]` resolve to the default.

Narrowing skips the URL rewrite entirely when the incoming URL has no query. The filtered result is identical, so the view then inherits the caller's `url`.

### Authorization

By default, `authorization` and `proxy-authorization` do not affect caching. Remove both from the handler-visible request on cacheable calls. A handler must not render per-user content from a credential absent from the key. No special code is needed because they are undeclared headers under the allowlist rule. Earlier code forwarded these headers without keying them. A token-authenticated route then failed open. The first caller's private response was stored under the anonymous key, replayed to everyone, and advertised with `max-age=N, s-maxage=N` to shared CDNs. Cookie-authenticated routes already failed closed. That difference was the defect.

`allowAuthorization: true` adds both names to both header lists. Deduplicate them against `opts.varies` and sort the result. One operation then keys the values, emits them in `Vary`, and keeps them visible. Listing either name in `varies` is the same opt-in. The caller accepts one entry for each credential value, shared by callers that present the same value. This is a breaking change. Handlers that need credentials must set `allowAuthorization` or bypass those requests.

## The handler's event is a view, never the caller's

`narrowRequest` returns `Object.create(event, { req, url? })`: a new object whose prototype is the caller's event, with its own narrowed `req` and, when the allowlist rewrites the query, its own `url`. Only the handler and `toResponse` inside the resolver see it. The caller's event is never written, so code that reads the request after the cached handler (a framework `response` hook, a request logger) sees the same request on a MISS as on a HIT (#122).

Earlier code assigned the narrowed request onto the caller's event and never put it back, so a MISS left `user-agent`, `traceparent` and cookies missing for the rest of the request. Restoring it was rejected. A `finally` or a restore after `await settled` runs while the handler or its body may still read the event: a streamed body (`ReadableStream.pull`), and a background SWR refresh, whose resolver narrows synchronously and then runs after the stale response has returned. Either would then read the original credentials into a body that is cached and replayed.

Why a prototype view and not the alternatives:

- **A spread** (`{ ...event, req }`) drops the prototype: h3's `res`, `runtime` and `waitUntil` are class members.
- **A `Proxy` forwarding to the original receiver** runs h3's deprecated getters (`get headers() { return this.req.headers }`, `get path()`) against the original request, which leaks every unkeyed header. With a prototype view, those getters read the narrowed values through `this`.
- **The cost:** being a prototype switches the caller's event to dictionary mode, about 1–2 µs per MISS for a handler doing ~20 event reads; HIT events are untouched. And an event class that keeps state in `#private` fields throws a `TypeError` from any method or getter that reads one through the view. That fails closed (the handler errors, nothing unkeyed is read). h3 v2's `H3Event` has none.
- **Define, never assign.** Assigning onto an object whose prototype has a getter-only `req` throws or does nothing; `Object.create`'s descriptors always create own properties. An event with read-only `req` or `url` therefore narrows like any other. It used to fail closed into a bypass, because an assignment that did not take effect left the handler with the original request.

`cachedFunction` still receives the caller's event. Several per-request channels are keyed by that object: `resolveSignals` and `resolveStatuses` in `cache.ts`, the stream listeners in `stream.ts`, `ResponseTooLargeError.claim`, `serialize`'s `ctx.args[0]` and the `waitUntil` lookup. Deduplicated followers and bypassed requests never reach `narrowRequest`.

One difference from mutation: a lazily created property lands on the object that first touches it. h3 creates `event.res` on first access, so a handler on an event no middleware touched writes `event.res` headers to the view. `toResponse(value, view)` inside the resolver still applies them to the stored response; against h3 2.0.8 the MISS and HIT responses are unchanged from the mutating version, `set-cookie` included.

Narrowing that **cannot be applied must fail closed**. `new Request` refuses some URLs, such as one with credentials, which the rewritten query is rebuilt from. `narrowRequest` wraps that error in `NarrowRequestError`, and `defineCachedHandler` catches only that error and serves the request through the handler directly. This is the bypass path: no key, no storage, no header synthesis. Do not throw the error to the caller. The condition is a property of the request shape, and a hard failure would take the route down rather than degrade it to no caching. Never run the handler against the original request on the cached path: an earlier version logged a narrowing failure and continued, and the handler read credentials that `serialize` then stored and advertised under the narrow key.

Copy `runtime`, `context` and `waitUntil` to the replacement `Request`. h3 v2 shares the event context with `req.context`, and a fetch-style handler builds its own event from `event.req`, so a dropped `context` leaves it with an empty one: no route rules, no middleware state. Bind `waitUntil` to the original request. A direct method copy would use the narrowed `Request` as `this`, but srvx and Cloudflare implement it against the original request. A handler that registers work through `event.req.waitUntil` (or h3's `event.waitUntil`, which reads `this.req`) would otherwise lose it when the isolate exits.

### The request signal

The replacement `Request` takes its `signal` from `resolveSignal(event)` in `cache.ts`: the `AbortSignal` that `maxResolveTime` aborts for the resolution this event leads. A handler that passes `event.req.signal` to `fetch` therefore drops its upstream call when the deadline abandons the resolution, with the same `TimeoutError` the waiters received.

Do **not** copy the client's signal, the way `runtime` and `waitUntil` are copied. It is per caller, and a resolution is not. One resolution serves every deduplicated waiter, so the leader disconnecting would cancel work each follower still awaits, and a background SWR refresh has no live client at all. Narrowing has always dropped the client's signal; the difference now is that the replacement carries a signal with an owner rather than one that can never fire. When the deadline is disabled, `resolveSignal` returns `undefined`, which a `RequestInit` treats as absent, so the handler sees a signal that never aborts.

Read `resolveSignal` from the caller's event, never from the view. It is keyed by that object, and it holds an entry only for a leader, registered immediately before its resolver runs. Followers never reach `narrowRequest`. See `.agents/cache.md`.
