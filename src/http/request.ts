// Docs: @docs/5.handler.md, @docs/6.query-params.md, @docs/7.cookies.md

// A handler may read only request data that its cache key covers.

import { resolveSignal } from "../cache.ts";
import { NarrowRequestError } from "../error.ts";
import type { HandlerConfig } from "./config.ts";
import { filterCookie, filterSearch } from "./filters.ts";
import { cacheableMethods } from "./key.ts";

import type { HTTPEvent, ServerRequest } from "../types.ts";

// Range requests bypass caching because the key does not cover byte ranges.
export function isBypassedMethod(event: HTTPEvent): boolean {
  return !cacheableMethods.includes(event.req.method) || event.req.headers.has("range");
}

// Evaluate the combined bypass rule once because caller hooks may have side effects.
export async function resolveBypass<E extends HTTPEvent>(
  config: HandlerConfig<E>,
  event: HTTPEvent,
): Promise<boolean> {
  return isBypassedMethod(event) || (await config.opts.shouldBypassCache?.(event as E)) === true;
}

// Only reachable for a request `resolveBypass` already cleared; the built-in rule is
// re-checked because it is pure, and rewriting a bypassed request would drop its body.
// Returns a shallow copy of `event` with its own narrowed `req` (and `url`); never
// writes `event`. Throws `NarrowRequestError` when the view cannot be built.
export function narrowRequest<E extends HTTPEvent>(
  config: HandlerConfig<E>,
  event: HTTPEvent,
): HTTPEvent {
  if (isBypassedMethod(event)) {
    return event;
  }

  const { keyHeaderNames, allowedCookieNames, allowedQueryNames } = config;

  // The same URL `resolveKey` derives the keyed authority from.
  const _url = event.url ?? new URL(event.req.url);
  const _hostIsKeyed = keyHeaderNames.includes("host");

  // Keep only the headers the key covers, looked up by name. There are no exemptions:
  // a header no key covers is a header no handler may render. Conditional headers
  // reach `handleCacheHeaders` through `CacheConditions`, captured before narrowing.
  const filteredHeaders: [string, string][] = [];
  for (const name of keyHeaderNames) {
    // `cookie` needs the three-way handling below, not a plain header lookup.
    if (name === "cookie") {
      continue;
    }
    const value = event.req.headers.get(name);
    if (value !== null) {
      filteredHeaders.push([name, value]);
    }
  }
  // Forward the keyed cookie subset, the keyed raw header, or no cookies.
  if (allowedCookieNames) {
    const rawCookie = event.req.headers.get("cookie");
    if (rawCookie !== null) {
      const cookie = filterCookie(rawCookie, allowedCookieNames);
      if (cookie) {
        filteredHeaders.push(["cookie", cookie]);
      }
    }
  } else if (keyHeaderNames.includes("cookie")) {
    const rawCookie = event.req.headers.get("cookie");
    if (rawCookie !== null) {
      filteredHeaders.push(["cookie", rawCookie]);
    }
  }
  // An authority-less URL (`file:`, `data:`) leaves the handler no host at all.
  if (!_hostIsKeyed && _url.host) {
    filteredHeaders.push(["host", _url.host]);
  }

  // Remove query values that the key does not cover. A query-less request needs no rewrite.
  let _filteredUrl: URL | undefined;
  if (allowedQueryNames && _url.search) {
    _filteredUrl = new URL(_url);
    _filteredUrl.search = filterSearch(_url, allowedQueryNames);
  }

  const originalReq = event.req;
  let view: HTTPEvent;
  try {
    const req: ServerRequest = new Request(_filteredUrl?.href ?? event.req.url, {
      method: originalReq.method,
      headers: filteredHeaders,
      // The resolution timeout cancels shared work, never the client: one resolution
      // serves every deduplicated waiter. Undefined leaves a signal that never aborts.
      signal: resolveSignal(event),
    });
    // Preserve adapter runtime context.
    if ((originalReq as any).runtime) {
      (req as any).runtime = (originalReq as any).runtime;
    }
    if ((originalReq as any).context) {
      (req as any).context = (originalReq as any).context;
    }
    // Bind `waitUntil` because adapters may require the original Request receiver.
    if (typeof originalReq.waitUntil === "function") {
      req.waitUntil = originalReq.waitUntil.bind(originalReq);
    }

    // A copy, not `Object.create(event)`: a prototype per MISS deoptimizes. Define, since a
    // prototype `req`/`url` getter may have no setter. See `.agents/http/request.md`.
    view = Object.assign(Object.create(Object.getPrototypeOf(event)), event);
    const own = { writable: true, enumerable: true, configurable: true };
    Object.defineProperty(view, "req", { ...own, value: req });
    if (_filteredUrl && event.url) {
      Object.defineProperty(view, "url", { ...own, value: _filteredUrl });
    }
  } catch (error) {
    throw new NarrowRequestError(error);
  }
  return view;
}
