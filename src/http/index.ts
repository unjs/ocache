// Docs: @docs/5.handler.md, @docs/8.cache-control.md, @docs/9.isr.md

import { hash } from "../hash.ts";
import {
  cachedFunction,
  expireCache,
  fencePending,
  invalidateCache,
  kKeepStale,
  resolveCacheKeys,
} from "../cache.ts";
import { NarrowRequestError, ResponseTooLargeError, UnsupportedValueError } from "../error.ts";
import { resolveStorage } from "../storage.ts";
import { HANDLER_CHANNEL, hasSubscribers, openTracingChannel } from "../tracing.ts";

import { requiresRevalidation } from "./cache-control.ts";
import { integrityOpts, resolveHandlerConfig } from "./config.ts";
import { defaultHandleCacheHeaders, notModifiedHeaders, readConditions } from "./conditional.ts";
import { deserializeEntry, serializeResponse } from "./entry.ts";
import { cacheableMethods, methodKey, resolveKey } from "./key.ts";
import { isBypassedMethod, narrowRequest, resolveBypass } from "./request.ts";
import { closeStreamChannel, openStreamChannel } from "./stream.ts";
import {
  forbidsSharedCaching,
  isCacheableStatus,
  serverTimingHeader,
  validateEntry,
} from "./validate.ts";

import type { InternalCacheOptions } from "../cache.ts";
import type { HandlerCall } from "./entry.ts";
import type {
  HTTPEvent,
  EventHandler,
  CachedEventHandler,
  CacheOptions,
  CacheStatus,
  CachedEventHandlerOptions,
  HandlerTraceContext,
  ResponseCacheEntry,
} from "../types.ts";

// Record the status only once the response exists, so a throwing `createResponse` or
// `handleCacheHeaders` reports none.
function reportStatus(
  res: Response,
  status: CacheStatus | undefined,
  trace: HandlerTraceContext<any> | undefined,
): Response {
  if (trace) {
    trace.status = status;
  }
  return res;
}

/** Body types `Response` carries as-is. It stringifies everything else. */
function isBodyInit(value: object): boolean {
  return (
    ArrayBuffer.isView(value) ||
    value instanceof ArrayBuffer ||
    value instanceof Blob ||
    value instanceof FormData ||
    value instanceof URLSearchParams ||
    value instanceof ReadableStream
  );
}

/**
 * Converts what a `Response` can carry itself, and refuses everything else.
 *
 * A handler that returns objects connects its framework's own conversion through the
 * `toResponse` option.
 */
function defaultToResponse(value: unknown): Response {
  if (value instanceof Response) {
    return value;
  }
  switch (typeof value) {
    case "string":
    case "number":
    case "boolean":
    case "bigint": {
      // Primitives render losslessly.
      return new Response(String(value));
    }
    case "object": {
      if (value !== null && isBodyInit(value)) {
        return new Response(value as BodyInit);
      }
    }
  }
  throw new UnsupportedValueError(value);
}

/**
 * Keeps a stale response only through a transient failure: no HTTP status (outage, timeout),
 * a 5xx, or a 408/429, thrown or returned. Any other 4xx, such as h3's
 * `createError({ status: 404 })`, says the resource is gone (nitro#4060). The cache's own
 * errors report a refresh it can never store.
 */
function keepStale(error: unknown): boolean {
  if (
    error instanceof ResponseTooLargeError ||
    error instanceof NarrowRequestError ||
    error instanceof UnsupportedValueError
  ) {
    return false;
  }
  const { status, statusCode } = (error ?? {}) as { status?: unknown; statusCode?: unknown };
  const code = status ?? statusCode;
  return typeof code !== "number" || code >= 500 || code === 408 || code === 429;
}

/**
 * Wraps an HTTP handler with response caching and conditional response support.
 *
 * Only GET and HEAD requests without Range are cacheable.
 * Only 200, 203, 301, and 308 responses are stored.
 * Response Cache-Control and Vary headers can prevent storage.
 *
 * @param handler - Handler to cache.
 * @param opts - Cache and HTTP options.
 * @returns A cached handler with resource-level cache management methods.
 */
export function defineCachedHandler<E extends HTTPEvent = HTTPEvent>(
  handler: EventHandler<E>,
  opts: CachedEventHandlerOptions<E> = {},
): CachedEventHandler<E> {
  // Handler configuration owns a merged copy of caller options.
  const config = resolveHandlerConfig(handler, opts);
  opts = config.opts;
  const { statusHeader } = config;

  const toResponse = opts.toResponse || defaultToResponse;

  const createResponse =
    opts.createResponse ||
    ((body: string | Uint8Array | ReadableStream<Uint8Array> | null, init: ResponseInit) =>
      new Response(body as BodyInit | null, init));

  const handleCacheHeaders = opts.handleCacheHeaders || defaultHandleCacheHeaders;

  // Opted-out responses, by the request whose handler run produced them. Nothing stores
  // one, and no other request that waited on the same resolution may be served it.
  const producers = new WeakMap<ResponseCacheEntry, HTTPEvent>();

  const group = opts.group || "handlers";

  // Opt-in: without it, no call looks up or checks a channel. See `.agents/tracing.md`.
  const tracer = opts.tracing
    ? openTracingChannel<HandlerTraceContext<E>>(HANDLER_CHANNEL)
    : undefined;

  // Stored values use `ResponseCacheEntry`, although the resolver returns Response.
  const _opts: CacheOptions<Response> & InternalCacheOptions = {
    ...opts,
    [kKeepStale]: keepStale,
    // Hand this call's status to the serve path, and add the header to a clone, not the
    // stored entry. Left undefined when nothing reads the status: it costs an `await`.
    transform:
      statusHeader || tracer
        ? (entry, _event, call: HandlerCall) => {
            call.status = entry.status;
            const value = entry.value as unknown as ResponseCacheEntry | undefined;
            if (!value || !statusHeader) {
              return;
            }
            const clone = {
              ...value,
              headers: {
                ...value.headers,
                [statusHeader]: String(entry.status).toUpperCase(),
              },
            };
            const producer = producers.get(value);
            if (producer) {
              producers.set(clone, producer);
            }
            return clone;
          }
        : undefined,
    // `must-revalidate` permits storage but sets the stale window to zero.
    getMaxAge: async (entry) => {
      const res = entry.value;
      // Do not consume the body before serialization.
      const override =
        res instanceof Response && requiresRevalidation(res.headers.get("cache-control"))
          ? { staleMaxAge: 0 }
          : undefined;
      let dynamic: { maxAge?: number; staleMaxAge?: number } | undefined;
      try {
        const resolved = await opts.getMaxAge?.(entry);
        dynamic = typeof resolved === "number" ? { maxAge: resolved } : resolved;
      } catch (error) {
        if (opts.onError) {
          opts.onError(error);
        } else {
          console.error("[cache] getMaxAge hook error.", error);
        }
      }
      return override ? { ...dynamic, ...override } : dynamic;
    },
    // Serialization uses dynamic lifetimes from the complete entry. The storage read
    // that precedes it has already resolved `_opts.storage`, whose declared per-entry
    // ceiling bounds how much of a body may be buffered.
    serialize: async (entry, ctx) => {
      const value = await serializeResponse(config, entry, _opts.storage, ctx);
      // Read the handler's own headers: a synthesized `max-age=0` is not an opt-out.
      if (forbidsSharedCaching((entry.value as Response).headers)) {
        producers.set(value, ctx.args[0] as HTTPEvent);
      }
      return value;
    },
    // The response body is this entry's payload, whether it is text or bytes. A storage
    // codec moves it outside the metadata; every other backend ignores the declaration.
    payload: "value.body",
    // `cachedHandler` answers bypassed requests itself, so this resolver never sees one.
    shouldBypassCache: undefined,
    // The hook is declared over the event alone: never hand it the internal `HandlerCall`.
    shouldInvalidateCache:
      opts.shouldInvalidateCache && ((event: E) => opts.shouldInvalidateCache!(event)),
    getKey: async (event: HTTPEvent) =>
      methodKey(await resolveKey(config, event), event.req.method),
    // Validate the serialized shape on both writes and reads.
    validate: (entry) => validateEntry(config, entry.value as unknown as ResponseCacheEntry),
    group,
    integrity: opts.integrity || hash([handler, integrityOpts(opts)]),
    // The handler publishes each call on its own channel; its cached function must not
    // publish the same call again.
    tracing: undefined,
  };

  const resolver = async (event: HTTPEvent) => {
    narrowRequest(config, event);

    const rawValue = await handler(event as E);
    return toResponse(rawValue, event as E);
  };

  const cachedFn = cachedFunction<Response, [HTTPEvent, HandlerCall]>(resolver, _opts);

  // Resolves like a miss, but shares and stores nothing: every call has its own key.
  let unsharedCalls = 0;
  const unsharedFn = cachedFunction<Response, [HTTPEvent, HandlerCall]>(resolver, {
    ..._opts,
    storage: { get: () => null, set: () => {} },
    getKey: () => String(unsharedCalls++),
  });

  // Returns the promise of `serve` itself, so an untraced call takes no extra tick.
  const cachedHandler: EventHandler<E> = (event) => {
    if (!tracer || !hasSubscribers(tracer)) {
      return serve(event);
    }
    const trace: HandlerTraceContext<E> = { event, name: opts.name!, group, status: undefined };
    return tracer.tracePromise(() => serve(event, trace), trace);
  };

  // Every live path leaves `trace.status` unset; only a response from the cache reports one.
  async function serve(event: E, trace?: HandlerTraceContext<E>): Promise<Response> {
    // Read the request validators before the handler runs, because narrowing keeps
    // only headers the key covers and no key covers a validator.
    const requestConditions = readConditions(event);

    if (opts.headersOnly) {
      // Nothing is stored, so the handler's own validators are the only conditions
      // there are: run it first, then answer a matching conditional request with 304.
      const live = await toResponse(await handler(event), event);
      // A 304 needs a cacheable method and a representation to be current.
      if (isBypassedMethod(event) || !isCacheableStatus(live.status)) {
        return live;
      }
      const lastModified = live.headers.get("last-modified");
      // A custom hook may rewrite the response policy, so an opt-out gets the built-in one.
      const decide = forbidsSharedCaching(live.headers)
        ? defaultHandleCacheHeaders
        : handleCacheHeaders;
      if (
        decide(event, {
          ...requestConditions,
          modifiedTime: lastModified ? new Date(lastModified) : undefined,
          etag: live.headers.get("etag") ?? undefined,
          maxAge: opts.maxAge,
        })
      ) {
        return createResponse(null, {
          status: 304,
          // No entry means no cache status; `cacheStatusHeader` has no effect here.
          headers: notModifiedHeaders(live.headers, undefined),
        });
      }
      return live;
    }

    // Bypassed requests keep their credentials and complete query, and their live
    // response passes through unserialized: no buffering, no synthesized headers.
    if (await resolveBypass(config, event)) {
      return toResponse(await handler(event), event);
    }

    let response: ResponseCacheEntry;
    // Register interest before the resolution starts. `serialize` hands the live body back
    // through this channel when this request is the one waiting on that resolution.
    const streaming = opts.stream ? openStreamChannel(event) : undefined;
    // `serialize` writes `timing`, only for the call that runs the handler; `transform` writes
    // `status` for every call.
    const call: HandlerCall = {};
    const settled = cachedFn(event, call) as Promise<unknown> as Promise<ResponseCacheEntry>;
    try {
      if (streaming) {
        // Whichever comes first: the live body, or a resolution that never offered one.
        const streamed = await Promise.race([streaming, settled.then(() => undefined)]);
        if (streamed) {
          // The fill outlives this response: it still has to finish reading the body,
          // serialize it, and write the entry. Register it so a serverless host stays alive
          // for the write, and absorb its rejection — this caller already has the headers,
          // and a failed read reaches it as a truncated body.
          const fill = settled.then(
            () => {},
            (error) => {
              if (opts.onError) {
                opts.onError(error);
              } else {
                console.error("[cache] Cache fill error.", error);
              }
            },
          );
          if (opts.waitUntil) {
            opts.waitUntil(fill);
          } else {
            event.req.waitUntil?.(fill);
          }
          // No conditional handling: a streamed response has no validator to compare.
          return reportStatus(createResponse(streamed.body, streamed.init), streamed.status, trace);
        }
      }
      response = (await settled)!;
      const producer = producers.get(response);
      // An opted-out response answers only its own request. Any other waiter resolves alone.
      if (producer && producer !== event) {
        // Nothing reads this channel anymore, so the body must be buffered.
        closeStreamChannel(event);
        response = (await unsharedFn(event, call)) as unknown as ResponseCacheEntry;
      }
    } catch (error) {
      if (error instanceof ResponseTooLargeError) {
        // Claim before any await: the leader and its followers all see this one error.
        const live = error.claim(event);
        if (opts.onError) {
          opts.onError(error);
        } else {
          console.error("[cache] Bypassing cache.", error);
        }
        // The body was never stored, so serve it live. A follower cannot read the
        // leader's one-use stream and runs the handler for its own request instead.
        return live ?? toResponse(await handler(event), event);
      }
      if (!(error instanceof NarrowRequestError)) {
        throw error;
      }
      // Narrowing failed, so the key cannot cover what the handler reads. Serve the
      // request uncached and unadvertised, exactly as an explicit bypass would.
      if (opts.onError) {
        opts.onError(error);
      } else {
        console.error("[cache] Bypassing cache.", error);
      }
      return toResponse(await handler(event), event);
    } finally {
      // Stop listening once this request is served another way. A published stream nothing
      // reads would queue the whole body. Taking the listener already closed the channel,
      // so this is a no-op on the streamed path.
      if (streaming) {
        closeStreamChannel(event);
      }
    }

    // Only a handler sets `last-modified`, so a stored entry often has none.
    const modifiedTime = response.headers["last-modified"] as string | undefined;
    // A MISS hands back the serialized entry even when `validate` refused to store it, and
    // a status outside the allowlist has no representation a 304 could stand in for.
    if (
      isCacheableStatus(response.status) &&
      // A custom hook may rewrite the response policy, so an opt-out gets the built-in one.
      (producers.has(response) ? defaultHandleCacheHeaders : handleCacheHeaders)(event, {
        ...requestConditions,
        modifiedTime: modifiedTime ? new Date(modifiedTime) : undefined,
        etag: response.headers.etag as string,
        maxAge: opts.maxAge,
      })
    ) {
      return reportStatus(
        createResponse(null, {
          status: 304,
          headers: notModifiedHeaders(response.headers, statusHeader),
        }),
        call.status,
        trace,
      );
    }

    const { body, init } = deserializeEntry(response);
    if (call.timing !== undefined) {
      // A copy of the record: `init.headers` can be the stored entry's own.
      init.headers = {
        ...(init.headers as Record<string, string>),
        [serverTimingHeader]: call.timing,
      };
    }
    return reportStatus(createResponse(body, init), call.status, trace);
  }

  // Resource-level operations include every cacheable method variant.
  const variantOptions = async (event: E) => {
    // Resolve storage before copying options so all variants share one backend.
    resolveStorage(_opts);
    const key = await resolveKey(config, event);
    const methods = cacheableMethods.includes(event.req.method)
      ? [event.req.method, ...cacheableMethods.filter((m) => m !== event.req.method)]
      : // A non-cacheable event has no cache variant of its own.
        cacheableMethods;
    return methods.map((method) => {
      const _key = methodKey(key, method);
      return { key: _key, options: { ..._opts, getKey: () => _key } };
    });
  };

  const revalidate = cachedHandler as CachedEventHandler<E>;
  revalidate.resolveKeys = async (event: E) => {
    const keys = await Promise.all(
      (await variantOptions(event)).map(({ options }) => resolveCacheKeys({ options })),
    );
    return keys.flat();
  };
  // Fence each variant so an in-flight resolution cannot undo the purge.
  revalidate.invalidate = async (event: E) => {
    await Promise.all(
      (await variantOptions(event)).map(async ({ key, options }) => {
        await fencePending(cachedFn, key);
        return invalidateCache({ options });
      }),
    );
  };
  revalidate.expire = async (event: E) => {
    await Promise.all(
      (await variantOptions(event)).map(async ({ key, options }) => {
        await fencePending(cachedFn, key);
        return expireCache({ options });
      }),
    );
  };

  return revalidate;
}
