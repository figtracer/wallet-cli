/**
 * The Tempo Account's activity, which the Tempo API indexes at
 * `GET /v1/addresses/:address/activities`: transfers, mints, swaps, and other classified items,
 * newest first. Each item names the access key that signed it by its local name, and the MPP
 * service that a payment went to. {@link group} sums the items by service, access key, or day.
 * @module
 */
import * as Errors from './Errors.ts'
import type * as Keys from './Keys.ts'
import type * as Network from './Network.ts'
import * as Tokens from './Tokens.ts'

/** One item of the activity, as the CLI shows it. */
export type Item = {
  /** The amount that moved, in token units. Absent for an item without an amount. */
  amount: string | null
  /** The other side of a transfer: the recipient of an outgoing one, the sender of an incoming one. */
  counterparty: string | null
  /** The currency that the token tracks, such as `USD`. Absent for a token without one. */
  currency: string | null
  /** What a swap returned. Absent for other items. */
  destination: { amount: string; symbol: string | null; token: string } | null
  /** `in` for funds that the account received, `out` for funds that it sent. */
  direction: 'in' | 'out'
  /** The transaction's hash. */
  hash: string
  /** The API's stable ID of the item. */
  id: string
  /** The local name of the access key that signed, when this machine holds it. */
  key: string | null
  /** The transfer's memo. */
  memo: string | null
  /** The MPP service that the transfer paid, as the API attributes it. */
  service: string | null
  /** Who signed: `self` for the account's owner, else the access key's address. Absent for incoming items. */
  signer: string | null
  /** The token's symbol. */
  symbol: string | null
  /** When the block landed, as an ISO 8601 string. */
  timestamp: string
  /** The API's label of the item, such as `Token transferred`. */
  title: string
  /** The token's address. */
  token: string | null
  /** The API's activity type, such as `transfer`. */
  type: string
}

/** The totals of a group of items. */
export type Group = {
  /** How many items the group holds. */
  count: number
  /** The service name, the access key name or address, or the UTC day. `null` for items without one. */
  name: string | null
  /** The amounts received and sent, per token, in token units. */
  totals: { in: string; out: string; symbol: string | null; token: string }[]
}

/** The ways that {@link group} groups items. */
export const groupings = ['day', 'key', 'service'] as const

/** An item of the API's response, with the fields that the CLI reads. */
type Entry = {
  data?: {
    /** The account that authorized the access key of an `access-key-created` item. */
    account?: string | undefined
    attribution?: string | undefined
    /** The channel of a `channel-opened` item. */
    channelId?: string | undefined
    direction?: 'in' | 'out' | undefined
    memo?: string | undefined
    /** The payer of a `channel-opened` item. */
    payer?: string | undefined
    /** The access key of an `access-key-created` item. */
    publicKey?: string | undefined
    recipient?: string | undefined
    sender?: string | undefined
    signer?: string | undefined
    destinationAmount?: { baseUnits: string; decimals: number } | undefined
    destinationToken?: { address: string; symbol?: string | undefined } | undefined
    sourceAmount?: { baseUnits: string; decimals: number } | undefined
    sourceToken?:
      | { address: string; currency?: string | undefined; symbol?: string | undefined }
      | undefined
  }
  /** The decoded logs of the item's transaction, with `logs=true`. */
  events?: { args?: Record<string, string | undefined>; eventName?: string }[] | undefined
  id: string
  perspective: 'incoming' | 'outgoing'
  timestamp: string
  title: string
  transactionHash: string
  type: string
}

/** A page of the API's response. */
type Page = { data: Entry[]; nextCursor: string | null }

/** The most pages that one {@link list} reads, so a sparse filter cannot read the whole history. */
const maxPages = 20

/**
 * The most pages that one {@link grants} reads. The API's type filter returns sparse pages, such as
 * 27 grants over 29 pages for one mainnet account, and a partial list hides access keys that sign.
 */
const maxGrantPages = 100

/**
 * Parses `--since`: a duration back from now, such as `7d`, `12h`, or `30m`, or an ISO 8601 date.
 * Returns the ISO 8601 timestamp.
 *
 * @throws {Errors.CliError} With `E_USAGE`, for a value of another form.
 */
export function since(value: string, now = Date.now()) {
  const match = /^(\d+)([smhdw])$/.exec(value.trim())
  if (match) {
    const unit = { d: 86_400, h: 3_600, m: 60, s: 1, w: 604_800 }[match[2] as 'd']
    return new Date(now - Number(match[1]) * unit * 1000).toISOString()
  }
  const parsed = Date.parse(value)
  if (Number.isNaN(parsed))
    throw Errors.usage(
      `"${value}" is no time. Pass a duration, such as 7d or 12h, or a date, such as 2026-01-31.`,
    )
  return new Date(parsed).toISOString()
}

/**
 * Reads the account's activity from the Tempo API, newest first, page by page, until `limit` items
 * pass `filter`, the history ends, or {@link maxPages} pages are read. Sends `TEMPO_API_KEY` as the
 * API key when it is set.
 *
 * @throws {Errors.CliError} With `E_NETWORK` when the API does not answer, `E_USAGE` when it refuses
 *   the query, and `E_HTTP` for another error status.
 */
export async function list(network: Network.Network, options: list.Options) {
  const { account, entries, filter, limit } = options
  const names = new Map(entries.map((entry) => [entry.address.toLowerCase(), entry.name]))
  const items: Item[] = []
  let cursor: string | undefined
  let pages = 0
  let rest = false

  do {
    const url = new URL(`/v1/addresses/${account}/activities`, network.apiUrl)
    url.searchParams.set('chainId', String(network.chainId))
    // A filter that the API does not apply can drop most of a page, so such a read takes full pages.
    url.searchParams.set(
      'limit',
      String(filter ? 50 : Math.min(50, Math.max(5, limit - items.length))),
    )
    if (cursor) url.searchParams.set('cursor', cursor)
    if (options.since) url.searchParams.set('timestamp.from', options.since)
    if (options.token) url.searchParams.set('token', options.token)
    if (options.types?.length) url.searchParams.set('type', options.types.join(','))

    const body = await read(url, options.env ?? process.env)
    for (const [index, entry] of body.data.entries()) {
      const item = toItem(entry, names)
      if (filter && !filter(item)) continue
      items.push(item)
      if (items.length < limit) continue
      // The page holds more items than the limit took, which a later read with a higher limit shows.
      rest = body.data.slice(index + 1).some((other) => !filter || filter(toItem(other, names)))
      break
    }
    cursor = body.nextCursor ?? undefined
    pages++
  } while (cursor && items.length < limit && pages < maxPages)

  return { items, more: rest || Boolean(cursor) }
}

export declare namespace list {
  type Options = {
    /** The Tempo Account. */
    account: `0x${string}`
    /** The named access keys, which name each item's signer. */
    entries: readonly Pick<Keys.Entry, 'address' | 'name'>[]
    /** The environment, for `TEMPO_API_KEY`. Defaults to `process.env`. */
    env?: NodeJS.ProcessEnv | undefined
    /** Keeps only the items that it returns `true` for. */
    filter?: ((item: Item) => boolean) | undefined
    /** The most items to return. */
    limit: number
    /** The ISO 8601 timestamp of the oldest item. */
    since?: string | undefined
    /** The token address that each item moves. */
    token?: string | undefined
    /** The API's activity types to keep, such as `transfer`. */
    types?: readonly string[] | undefined
  }
}

/**
 * Reads what `account` authorized to sign for it from the Tempo API, oldest first: each access key
 * of its `access-key-created` items, and each payment channel of its `channel-opened` items. The
 * protocol emits `KeyAuthorized` for each grant, also for admin access keys of earlier hardforks,
 * and never authorizes a key ID twice. Reads at most {@link maxGrantPages} pages.
 *
 * @throws {Errors.CliError} As {@link list} does.
 */
export async function grants(network: Network.Network, options: grants.Options) {
  const { account } = options
  const self = account.toLowerCase()
  const channels: grants.Channel[] = []
  const keys: grants.Grant[] = []
  let cursor: string | undefined
  let pages = 0

  do {
    const url = new URL(`/v1/addresses/${account}/activities`, network.apiUrl)
    url.searchParams.set('chainId', String(network.chainId))
    url.searchParams.set('limit', '50')
    // The items name no voucher signer, which only the `ChannelOpened` log holds.
    url.searchParams.set('logs', 'true')
    url.searchParams.set('type', 'access-key-created,channel-opened')
    if (cursor) url.searchParams.set('cursor', cursor)

    const body = await read(url, options.env ?? process.env)
    for (const entry of body.data) {
      const data = entry.data ?? {}
      const base = { hash: entry.transactionHash, timestamp: entry.timestamp }
      // The feed also lists the grants of other accounts to this account as their access key.
      if (
        entry.type === 'access-key-created' &&
        data.publicKey &&
        data.account?.toLowerCase() === self
      )
        keys.push({ ...base, address: data.publicKey as `0x${string}` })
      if (entry.type !== 'channel-opened' || data.payer?.toLowerCase() !== self) continue
      const opened = entry.events?.find(
        (event) => event.eventName === 'ChannelOpened' && event.args?.channelId === data.channelId,
      )?.args
      if (!opened?.channelId || !opened.authorizedSigner) continue
      const zero = '0x0000000000000000000000000000000000000000'
      channels.push({
        ...base,
        id: opened.channelId as `0x${string}`,
        payee: opened.payee ?? '',
        // Without an authorized signer, the payer signs the vouchers.
        signer: opened.authorizedSigner === zero ? self : opened.authorizedSigner.toLowerCase(),
        // Anyone can name a token, so its symbol can hold escape sequences that a terminal would run.
        symbol:
          data.sourceToken?.symbol === undefined
            ? null
            : Errors.sanitize(data.sourceToken.symbol).replace(/[\t\n]/g, ''),
        token: opened.token ?? '',
      })
    }
    cursor = body.nextCursor ?? undefined
    pages++
  } while (cursor && pages < maxGrantPages)

  return { channels: channels.reverse(), complete: !cursor, grants: keys.reverse() }
}

export declare namespace grants {
  type Options = {
    /** The account whose grants to read. */
    account: `0x${string}`
    /** The environment, for `TEMPO_API_KEY`. Defaults to `process.env`. */
    env?: NodeJS.ProcessEnv | undefined
  }

  type Grant = {
    /** The access key's address, its key ID. */
    address: `0x${string}`
    /** The hash of the transaction that authorized it. */
    hash: string
    /** When the block that authorized it landed, as an ISO 8601 string. */
    timestamp: string
  }

  type Channel = {
    /** The hash of the transaction that opened it. */
    hash: string
    /** The channel's ID. */
    id: `0x${string}`
    /** The address that the vouchers pay. */
    payee: string
    /** The address whose vouchers the channel accepts, in lowercase: the authorized signer, else the payer. */
    signer: string
    /** The token's symbol, when the API names it. */
    symbol: string | null
    /** When the block that opened it landed, as an ISO 8601 string. */
    timestamp: string
    /** The token's address. */
    token: string
  }
}

/** Sums `items` by service, access key, or UTC day, in the order that each group first appears. */
export function group(items: readonly Item[], by: (typeof groupings)[number]): Group[] {
  const groups = new Map<
    string | null,
    { count: number; totals: Map<string, { in: bigint; out: bigint; symbol: string | null }> }
  >()
  for (const item of items) {
    const name =
      by === 'day'
        ? item.timestamp.slice(0, 10)
        : by === 'key'
          ? (item.key ?? item.signer)
          : item.service
    const entry = groups.get(name) ?? { count: 0, totals: new Map() }
    entry.count++
    if (item.token && item.amount !== null) {
      const total = entry.totals.get(item.token) ?? { in: 0n, out: 0n, symbol: item.symbol }
      total[item.direction] += Tokens.parse(item.amount)
      entry.totals.set(item.token, total)
    }
    groups.set(name, entry)
  }
  return [...groups].map(([name, entry]) => ({
    count: entry.count,
    name,
    totals: [...entry.totals].map(([token, total]) => ({
      in: Tokens.format(total.in),
      out: Tokens.format(total.out),
      symbol: total.symbol,
      token,
    })),
  }))
}

/**
 * Fetches a page of the API. Without an API key, the API allows 20 requests a minute, fewer than
 * a long read takes, so a refusal waits out its `retry-after` seconds, up to 3 times in a row.
 */
async function read(url: URL, env: NodeJS.ProcessEnv, attempt = 0): Promise<Page> {
  const response = await fetch(url, {
    headers: {
      accept: 'application/json',
      ...(env.TEMPO_API_KEY ? { 'tempo-api-key': env.TEMPO_API_KEY } : {}),
    },
    signal: AbortSignal.timeout(30_000),
  }).catch(() => {
    // The error keeps no cause, which adds only `fetch failed`.
    throw Errors.from(
      'E_NETWORK',
      `The Tempo API at ${url.origin} did not answer. Check TEMPO_API_URL and the network connection.`,
    )
  })
  const delay = Number(response.headers.get('retry-after'))
  if (response.status === 429 && attempt < 3 && delay > 0 && delay <= 60) {
    await response.body?.cancel()
    await new Promise((resolve) => setTimeout(resolve, delay * 1000))
    return read(url, env, attempt + 1)
  }
  const body = (await response.json().catch(() => undefined)) as
    | (Page & { error?: undefined })
    | { error: { code?: string; details?: { message?: string }[]; message?: string } }
    | undefined
  if (response.ok && body && !body.error) return body
  const error = body?.error
  const detail = [error?.message, ...(error?.details ?? []).map((entry) => entry.message)]
    .filter(Boolean)
    .join(' ')
  if (response.status === 400)
    throw Errors.usage(
      `The Tempo API refused the query: ${detail || 'invalid query'}. Check --type, --token, and --since.`,
    )
  throw Errors.from(
    'E_HTTP',
    `The Tempo API answered ${response.status}${detail ? `: ${detail}` : ''}. Try again later.`,
    {
      retryable: response.status >= 500,
    },
  )
}

/** Returns the CLI's item of an API entry. */
function toItem(entry: Entry, names: Map<string, string>): Item {
  const data = entry.data ?? {}
  const direction = data.direction ?? (entry.perspective === 'outgoing' ? 'out' : 'in')
  const signer = data.signer ?? null
  const amount = data.sourceAmount
  const { destinationAmount, destinationToken } = data
  // Anyone can name a token, so its symbol can hold escape sequences that a terminal would run.
  const text = (value: string) => Errors.sanitize(value).replace(/[\t\n]/g, '')
  return {
    amount: amount ? Tokens.format(BigInt(amount.baseUnits), amount.decimals) : null,
    counterparty: (direction === 'out' ? data.recipient : data.sender) ?? null,
    currency: data.sourceToken?.currency === undefined ? null : text(data.sourceToken.currency),
    destination:
      destinationAmount && destinationToken
        ? {
            amount: Tokens.format(BigInt(destinationAmount.baseUnits), destinationAmount.decimals),
            symbol: destinationToken.symbol === undefined ? null : text(destinationToken.symbol),
            token: destinationToken.address,
          }
        : null,
    direction,
    hash: entry.transactionHash,
    id: entry.id,
    key: signer ? (names.get(signer.toLowerCase()) ?? null) : null,
    memo: data.memo ?? null,
    service: data.attribution === undefined ? null : text(data.attribution),
    signer,
    symbol: data.sourceToken?.symbol === undefined ? null : text(data.sourceToken.symbol),
    timestamp: entry.timestamp,
    title: text(entry.title),
    token: data.sourceToken?.address ?? null,
    type: entry.type,
  }
}
