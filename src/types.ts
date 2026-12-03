// Docs: @docs/2.functions.md, @docs/3.storage.md, @docs/5.handler.md, @docs/6.query-params.md, @docs/7.cookies.md, @docs/8.cache-control.md, @docs/9.isr.md, @docs/10.api.md

import type { StorageOption } from "./storage.ts";

/** Request with the srvx-compatible `waitUntil` background task hook. */
export interface ServerRequest extends Request {
  waitUntil?: (promise: Promise<any>) => void;
}

/** Minimal HTTP event accepted by cached handlers. */
export interface HTTPEvent {
  req: ServerRequest;

  /** Parsed URL. Defaults to `new URL(req.url)`. */
  url?: URL;
}

/** Handler that receives an HTTP event. */
export type EventHandler<E extends HTTPEvent = HTTPEvent> = (
  event: E,
) => unknown | Promise<unknown>;

/**
 * Cached handler with resource-level cache management methods.
 *
 * Each method covers GET and HEAD variants in every base prefix.
 */
export type CachedEventHandler<E extends HTTPEvent = HTTPEvent> = EventHandler<E> & {
  /** Returns all resource keys, with the event's method first. */
  resolveKeys: (event: E) => Promise<string[]>;
  /** Removes all entries for the event's resource. */
  invalidate: (event: E) => Promise<void>;
  /** Marks all entries for the event's resource as stale. */
  expire: (event: E) => Promise<void>;
};

/**
 * Result of one cache call.
 *
 * - `"hit"`: returned a fresh stored value.
 * - `"stale"`: returned stale data and started background revalidation.
 * - `"revalidated"`: replaced an old value before returning.
 * - `"miss"`: resolved a value when none existed.
 */
export type CacheStatus = "hit" | "stale" | "revalidated" | "miss";

/** Cached value and its metadata. */
export interface CacheEntry<T = any> {
  value?: T;
  /** Expiry time in Unix milliseconds. */
  expires?: number;
  /** Last resolution time in Unix milliseconds. */
  mtime?: number;
  /** Hash of the cached function and computation options. */
  integrity?: string;
  /** Forces revalidation on the next access. */
  stale?: boolean;
  /** Per-entry fresh lifetime in seconds. */
  maxAge?: number;
  /** Per-entry stale lifetime in seconds. */
  staleMaxAge?: number;
  /**
   * Stored form of a binary {@link value}.
   *
   * Set only for a value that is a byte view: `"bytes"` when the backend declares
   * `StorageInterface.binary`, and `"base64"` when it does not.
   * The field exists only between the storage write and the read that decodes it;
   * hooks and callers always see a `Uint8Array`.
   */
  encoding?: "bytes" | "base64";
  /**
   * Where this entry's bulk payload sits.
   *
   * A storage codec reads this to move the payload as bytes, outside whatever document
   * holds the metadata: `"value"` for a cached function whose value is the payload, and
   * `"value.body"` for a cached handler's response body. See {@link createBlobStorage}.
   *
   * The producer of the stored shape declares it, so a codec never infers a payload from
   * the value. Like {@link encoding} it describes storage, not the value: it exists only
   * between the storage write and the read that consumes it, and is written again from the
   * options in use.
   */
  payload?: "value" | "value.body";
  /**
   * Status for the current call.
   * This field is available to `transform` and is not stored.
   */
  status?: CacheStatus;
}

/**
 * Options for cached functions.
 *
 * Explicit `undefined` values use defaults.
 * `null` values remain unchanged.
 */
export interface CacheOptions<T = any, ArgsT extends unknown[] = any[]> {
  /**
   * Cache-key name.
   *
   * Defaults to the function name or an anonymous function source hash.
   * Pass an explicit name for equal-source closures created by factories or loops.
   */
  name?: string;
  /** Returns a cache key from the function arguments. */
  getKey?: (...args: ArgsT) => string | Promise<string>;
  /** Transforms an entry before return. The return value replaces the cached value unless it is `undefined`. */
  transform?: (entry: CacheEntry<T>, ...args: ArgsT) => any;
  /**
   * Converts a resolved value to its stored form.
   *
   * Runs once per resolution after `getMaxAge`.
   * It may safely consume a one-use source shared by deduplicated callers.
   * `validate` receives this stored form on writes and reads.
   *
   * @example
   * ```ts
   * serialize: async (entry) => ({ ...entry.value, body: await streamToString(entry.value.body) }),
   * ```
   */
  serialize?: (entry: CacheEntry<T>, ctx: { args: ArgsT }) => any;
  /**
   * Declares where the stored value's bulk payload sits, for a storage codec.
   *
   * `"value.body"` names the `body` member of an object value, as a `serialize` hook
   * returning `{ body, ... }` produces. A value that is a byte view is its own payload and
   * needs no declaration. Anything else stays inside the metadata document.
   *
   * Only {@link createBlobStorage} and other byte-payload backends read this; every other
   * backend ignores it. See {@link CacheEntry.payload}.
   */
  payload?: "value.body";
  /**
   * Validates an entry for the current arguments.
   * Return or resolve to `false` to revalidate it.
   */
  validate?: (entry: CacheEntry<T>, ctx: { args: ArgsT }) => boolean | Promise<boolean>;
  /** Return `true` to trigger revalidation. */
  shouldInvalidateCache?: (...args: ArgsT) => boolean | Promise<boolean>;
  /** Return `true` to call the function without cache processing. */
  shouldBypassCache?: (...args: ArgsT) => boolean | Promise<boolean>;
  /** Cache-key group. Defaults to `"functions"`. Escaped like `name`. */
  group?: string;
  /** Integrity value. Defaults to a hash of the function and options. */
  integrity?: any;
  /**
   * Fresh lifetime in seconds. Defaults to `1`.
   * A non-positive lifetime prevents storage.
   */
  maxAge?: number;
  /**
   * Enables stale-while-revalidate. Defaults to `false`.
   *
   * Without {@link staleMaxAge}, stale reuse is limited only by backend eviction.
   */
  swr?: boolean;
  /**
   * Stale lifetime in seconds.
   *
   * `0` requires foreground revalidation.
   * An unset value allows stale reuse until backend eviction.
   */
  staleMaxAge?: number;
  /**
   * Returns per-entry lifetimes after resolution and before storage.
   *
   * A number sets `maxAge`.
   * An object can set `maxAge` and `staleMaxAge`.
   * Returned fields override static options for freshness, storage, and Cache-Control.
   * Non-positive `maxAge` values prevent storage.
   *
   * @example
   * ```ts
   * getMaxAge: (entry) => entry.value?.expires_in,
   * getMaxAge: () => ({ maxAge: 60, staleMaxAge: 300 }),
   * ```
   */
  getMaxAge?: (
    entry: CacheEntry<T>,
  ) =>
    | number
    | { maxAge?: number; staleMaxAge?: number }
    | undefined
    | Promise<number | { maxAge?: number; staleMaxAge?: number } | undefined>;
  /**
   * Deadline for one shared resolution and its hooks, in seconds.
   *
   * Defaults to `30`.
   * Set `Infinity` or `0` to disable the deadline.
   * On timeout, all waiters reject with `TimeoutError` and the old entry is evicted,
   * unless the resolution was a background SWR refresh, which keeps it.
   * A handler's `event.req.signal` aborts with that error; a plain resolver receives no
   * signal, so it continues but cannot write its late result.
   */
  maxResolveTime?: number;
  /**
   * Cache-key base prefixes. Defaults to `"/cache"`.
   * Reads stop at the first hit. Misses write every prefix.
   * Revalidation writes the hit prefix and every earlier prefix.
   */
  base?: string | string[];
  /**
   * Storage instance or late-bound factory.
   *
   * Defaults to one memory store per cached function or handler.
   * Pass the same instance to share entries.
   * A factory runs once on the first cache operation.
   * The cache writes the resolved instance back to this options object.
   *
   * @example
   * ```ts
   * const storage = createMemoryStorage();
   * const a = cachedFunction(fnA, { storage });
   * const b = cachedFunction(fnB, { storage });
   * ```
   */
  storage?: StorageOption;
  /**
   * Registers background work with the host: cache writes, SWR refreshes, and evictions.
   *
   * A cached function has no event to read `req.waitUntil` from, so a serverless host may
   * freeze the process before an SWR refresh lands. Pass the platform hook here.
   * Takes precedence over `event.req.waitUntil` when both are present, so one promise is
   * never registered twice.
   *
   * @example
   * ```ts
   * const cached = cachedFunction(fn, { swr: true, waitUntil: (p) => ctx.waitUntil(p) });
   * ```
   */
  waitUntil?: (promise: Promise<any>) => void;
  /** Receives handled cache, hook, and background errors. */
  onError?: (error: unknown) => void;
}

/** Stored HTTP response data. */
export interface ResponseCacheEntry {
  status: number;
  statusText: string | undefined;
  /** Response headers as key-value pairs. */
  headers: Record<string, string>;
  /**
   * Stored response body.
   * Invalid UTF-8 bytes are stored as a `Uint8Array` when the backend declares
   * `StorageInterface.binary`, and as base64 with {@link base64} set otherwise.
   */
  body: string | Uint8Array | undefined;
  /** Marks a base64-encoded binary {@link body}. */
  base64?: boolean;
  /**
   * Marks a `cache-control` written by a `sendCacheControl` function.
   *
   * The stored value addresses downstream caches, so validation never reads it as an
   * origin storage decision. Handler-set headers never set this marker, so their
   * opt-outs keep rejecting storage.
   */
  downstreamCacheControl?: true;
}

/**
 * Values passed to the conditional response hook.
 *
 * The request validators are captured before narrowing, because narrowing forwards
 * only headers the cache key covers and no key covers a validator. Read them here
 * rather than from `event.req`, which no longer carries them.
 */
export interface CacheConditions {
  modifiedTime?: Date;
  maxAge?: number;
  etag?: string;
  /** The request's `If-None-Match`, captured before narrowing. */
  ifNoneMatch?: string;
  /** The request's `If-Modified-Since`, captured before narrowing. */
  ifModifiedSince?: string;
}

/**
 * Options for cached HTTP handlers.
 *
 * Internal hooks serialize and validate Response values.
 * `getMaxAge` may inspect response metadata but must not consume the body.
 */
export interface CachedEventHandlerOptions<E extends HTTPEvent = HTTPEvent> extends Omit<
  CacheOptions<Response, [E]>,
  "transform" | "validate" | "serialize" | "payload"
> {
  /**
   * Answers conditional requests with 304 without storing responses.
   *
   * The handler always runs, and its own `etag` and `last-modified` are the conditions.
   */
  headersOnly?: boolean;
  /**
   * Request headers that reach the handler, vary the key, and appear in `Vary`.
   *
   * A response with an undeclared Vary name is returned but not stored.
   * Listing Cookie or Authorization keys the complete raw header value.
   * Prefer {@link allowCookies} for a cookie subset.
   */
  varies?: string[] | readonly string[];

  /**
   * Case-sensitive query names that reach the handler and generated key.
   *
   * By default, no query parameters reach cacheable handlers or vary the key.
   * Set to `true` to opt the full query string back in.
   * A custom `getKey` replaces key generation but does not disable URL filtering.
   */
  allowQuery?: boolean | string[] | readonly string[];

  /**
   * Case-sensitive cookie names that reach the handler and vary the key.
   *
   * By default, no request cookies reach cacheable handlers.
   * Values select shared representations and must not contain per-user secrets.
   * This option emits `Vary: Cookie`, which can reduce downstream cache hits.
   * Use {@link sendCacheControl} set to `false` for server-only cookie caching.
   * Cacheable responses always remove `Set-Cookie`.
   * This option overrides `varies: ["cookie"]`.
   */
  allowCookies?: string[] | readonly string[];

  /**
   * Allows Authorization and Proxy-Authorization to reach the handler and vary the key.
   *
   * Defaults to `false`, which strips these credentials from cacheable requests.
   * Enabled responses are shared by callers with the same credential value.
   * Bypass caching when responses must not be shared.
   */
  allowAuthorization?: boolean;

  /**
   * Enables generated Cache-Control headers. Defaults to `true`.
   *
   * Set to `false` to suppress ocache's synthesized downstream freshness lifetime.
   * This does not emit `no-store` or prevent downstream storage.
   * Explicit handler Cache-Control headers remain unchanged.
   *
   * Set to a function to customize the synthesized header instead of suppressing it.
   * It receives the lifetimes ocache enforces for the entry (`maxAge`, `staleMaxAge`,
   * `swr` — which reports the effective stale window), the response `status`, and the
   * `default` `Cache-Control` ocache would send, and returns a replacement
   * `Cache-Control` string, a record of response headers, or nothing to keep the
   * default. A record value of `undefined` sets nothing, so a record can pass
   * `info.default` straight through. It runs only where ocache synthesizes a header: a
   * cacheable response whose handler set no `Cache-Control`. The replacement is a
   * downstream policy: it never changes whether ocache stores the entry.
   *
   * @example
   * ```ts
   * // A CDN that serves stale only without `s-maxage` (RFC 9111 §4.2.4): keep the
   * // default shape, minus `s-maxage`, so `stale-while-revalidate` is honored.
   * sendCacheControl: (info) => info.default?.replace(/, s-maxage=\d+/, ""),
   * ```
   */
  sendCacheControl?:
    | boolean
    | ((info: SendCacheControlInfo) => string | Record<string, string | undefined> | undefined);

  /**
   * Cache-status response header.
   *
   * `true` uses `X-Cache`, a string sets its name, and `false` disables it.
   * This option has no effect in `headersOnly` mode.
   */
  cacheStatusHeader?: boolean | string;

  /**
   * Converts a handler value to Response.
   *
   * Defaults to passing a `Response` through, wrapping a primitive or a body type
   * (bytes, `Blob`, `ReadableStream`) in `new Response(value)`, and throwing on anything
   * else. Set this hook for a handler that returns objects.
   */
  toResponse?: (value: unknown, event: E) => Response | Promise<Response>;

  /**
   * Creates a Response from stored data.
   * The body is text, binary bytes, `null`, or a `ReadableStream` under {@link stream}.
   * Defaults to `new Response(body, init)`.
   */
  createResponse?: (
    body: string | Uint8Array | ReadableStream<Uint8Array> | null,
    init: ResponseInit,
  ) => Response;

  /**
   * Streams the first response while the cache entry fills. Defaults to `false`.
   *
   * Without this, the request that fills an entry waits for the handler's complete body,
   * because the body has to be buffered before it can be stored. With it, that one request
   * receives the body as it is read and the entry is written once the read completes.
   * Later requests are served from the stored entry as usual.
   *
   * This trades error recovery for time to first byte. The response starts before the
   * handler finishes, so a failure part-way through can only reach the client as a
   * truncated body, and the streamed response carries no synthesized `etag` — the
   * validator digests a body that does not exist yet. Nothing partial is ever stored.
   *
   * Deduplicated and later requests still wait for the complete entry. Raise
   * {@link maxResolveTime} for a body that takes longer than the deadline to produce.
   */
  stream?: boolean;

  /**
   * Largest response body, in bytes, that may be buffered for storage.
   *
   * Defaults to the largest body the storage backend could store, derived from the
   * per-entry ceiling it declares. Memory storage declares its `maxBytes`.
   * A larger response streams through uncached, exactly as a bypassed request does.
   * Set `Infinity` or `0` to buffer every response the backend accepts.
   */
  maxBodySize?: number;

  /** Returns `true` to answer matching conditional headers with 304. */
  handleCacheHeaders?: (event: E, conditions: CacheConditions) => boolean;

  /**
   * Applies an additional cacheability check to serialized responses.
   *
   * This hook can reject but cannot override built-in validation.
   * A rejected fresh response is returned but not stored.
   * It runs on writes and reads, including stale reads.
   * Errors fail closed and reach `onError`.
   *
   * @example
   * ```ts
   * shouldCache: (response) => response.status < 300,
   * ```
   */
  shouldCache?: (entry: ResponseCacheEntry) => boolean | Promise<boolean>;
}

/**
 * Info passed to a `sendCacheControl` function.
 */
export interface SendCacheControlInfo {
  /**
   * Enforced fresh lifetime in seconds, or `undefined` when the entry has none.
   *
   * A per-entry value from `getMaxAge` wins over the static `maxAge` option — the same
   * precedence ocache applies to the freshness check and the storage TTL.
   */
  maxAge: number | undefined;
  /**
   * Enforced stale lifetime in seconds.
   *
   * `undefined` means the stale window is unbounded: `swr` without `staleMaxAge`.
   */
  staleMaxAge: number | undefined;
  /**
   * Whether ocache serves this entry stale while revalidating.
   *
   * `swr` with an open stale window. A `staleMaxAge` of `0` closes the window and
   * requires foreground revalidation, so this reports `false` even with `swr: true`.
   */
  swr: boolean;
  /** Status of the response the header describes. */
  status: number;
  /**
   * `Cache-Control` ocache would synthesize, or `undefined` when it would send none.
   *
   * Return it to keep the default, a replacement string, or a record setting each
   * response header by name — e.g. `CDN-Cache-Control` alongside `Cache-Control`
   * (RFC 9213).
   */
  default: string | undefined;
}
