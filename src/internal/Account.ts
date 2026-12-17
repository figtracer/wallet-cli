/**
 * The user's Tempo Account as Tempo ID reports it: its owner keys, who holds each, and whether it
 * is a configurable account. Upgrades an account to a configurable one in place, so it keeps its
 * address. Lists what can still sign for an account on chain.
 * @module
 */
import * as Activity from './Activity.ts'
import * as Errors from './Errors.ts'
import type * as Network from './Network.ts'
import * as Rpc from './Rpc.ts'
import type * as TempoId from './TempoId.ts'
import * as Tokens from './Tokens.ts'

/** The Tempo Account, as the CLI shows it. */
export type Account = {
  /** The account's address. */
  address: string
  /** Whether the account is configurable: its owners and their weights live on chain. */
  configurable: boolean
  /** The owner keys, each with who holds it. */
  owners: { address: string; type: string }[]
  /** Who signs the account's key authorizations: `privy` (a cloud wallet), `secp256k1`, or `webAuthn` (a passkey). */
  signer: string
  /** The weight that the owners' signatures must reach. Absent for an account that is not configurable. */
  threshold: number | null
  /** The account's realm. */
  realm: string
}

/** The account that the SDK returns. */
type TempoAccount = NonNullable<Awaited<ReturnType<TempoId.Instance['account']['get']>>>

/**
 * Reads the account of the session from Tempo ID.
 *
 * @throws {Errors.CliError} With `E_NOT_AUTHENTICATED` without a session, and the mapped error of
 *   each refusal of Tempo ID.
 */
export async function get(accounts: TempoId.Instance): Promise<Account> {
  const account = await accounts.account.get().catch(async (error: unknown) => {
    throw await normalize(error)
  })
  if (!account) throw Errors.notAuthenticated('Tempo ID returned no Tempo Account for the session.')
  return from(account)
}

/**
 * Upgrades the account of the session to a configurable account, which keeps its address.
 *
 * @throws {Errors.CliError} With `E_USAGE` when Tempo ID refuses the upgrade, such as for an
 *   account that is configurable already or a chain without configurable accounts.
 */
export async function upgrade(accounts: TempoId.Instance): Promise<Account> {
  const account = await accounts.account.upgrade().catch(async (error: unknown) => {
    throw await normalize(error)
  })
  return from(account)
}

/** An access key that an account authorized, and whether it can still sign. */
export type Signer = {
  /** The access key's address, its key ID. */
  address: string
  /** When the access key was authorized, as an ISO 8601 string. */
  authorizedAt: string
  /** `any` for an access key that may call any contract, else the contracts that it may call. Null for one that cannot sign. */
  calls: 'any' | string[] | null
  /** When the access key expires, as an ISO 8601 string. Null for one that never expires or that the account revoked. */
  expiresAt: string | null
  /** The hash of the transaction that authorized it. */
  hash: string
  /** Whether the chain enforces spending limits on it. Null for a revoked one. */
  spending: 'limited' | 'unlimited' | null
  /** `active` for an access key that can sign, else why it cannot. */
  status: 'active' | 'expired' | 'revoked'
  /** The signature type, `configurable` for another account. Null for a revoked one. */
  type: string | null
}

/** A payment channel that the account funded, whose vouchers can still move its deposit to the payee. */
export type Channel = {
  /** Whether the payer requested to close it. */
  closing: boolean
  /** The channel's ID. */
  id: string
  /** The hash of the transaction that opened it. */
  hash: string
  /** When the channel opened, as an ISO 8601 string. */
  openedAt: string
  /** The address that the vouchers pay. */
  payee: string
  /** The deposit that vouchers can still move to the payee, in token units. */
  remaining: string
  /** The address whose vouchers the channel accepts. */
  signer: string
  /** Whether the signer is the account's own original key, which settles vouchers even once retired. */
  signerIsOriginalKey: boolean
  /** The token's symbol, when the API names it. */
  symbol: string | null
  /** The token's address. */
  token: string
}

/**
 * Lists what can sign for `account` on chain: whether its original key is retired (TIP-1113), every
 * access key that it authorized, active ones first, and each payment channel that it funded whose
 * deposit vouchers can still move. Migration keeps access keys and channel deposits, so this shows
 * what survives it. Reads the grants from the Tempo API and their state from the node.
 *
 * @throws {Errors.CliError} With `E_NETWORK`, `E_HTTP`, or `E_USAGE` when the Tempo API fails.
 */
export async function signers(network: Network.Network, options: signers.Options) {
  const { account } = options
  const { channels, complete, grants } = await Activity.grants(network, options)
  const state = await Rpc.signers(network, {
    account,
    channels: channels.map((channel) => channel.id),
    keys: grants.map((grant) => grant.address),
  })
  const now = BigInt(Math.floor(Date.now() / 1000))
  const order = { active: 0, expired: 1, revoked: 2 } as const

  const keys = grants
    .map((grant, index): Signer => {
      const entry = state.grants[index] as Rpc.Grant
      const status = (() => {
        if (entry.revoked || entry.expiry === 0n) return 'revoked'
        if (entry.expiry <= now) return 'expired'
        return 'active'
      })()
      const live = status !== 'revoked'
      // A JavaScript date ends before the year 275760, so a later expiry means none.
      const never = entry.expiry * 1000n > 8_640_000_000_000_000n
      return {
        address: grant.address,
        authorizedAt: grant.timestamp,
        calls: status === 'active' ? (entry.calls ? [...entry.calls] : 'any') : null,
        expiresAt: live && !never ? new Date(Number(entry.expiry) * 1000).toISOString() : null,
        hash: grant.hash,
        spending: live ? (entry.limited ? 'limited' : 'unlimited') : null,
        status,
        type: live ? entry.type : null,
      }
    })
    .sort((a, b) => order[a.status] - order[b.status])

  const open = channels.flatMap((channel, index): Channel[] => {
    const { closing, deposit, settled } = state.channels[index] as Rpc.ChannelState
    if (deposit <= settled) return []
    return [
      {
        closing,
        hash: channel.hash,
        id: channel.id,
        openedAt: channel.timestamp,
        payee: channel.payee,
        remaining: Tokens.format(deposit - settled),
        signer: channel.signer,
        signerIsOriginalKey: channel.signer === account.toLowerCase(),
        symbol: channel.symbol,
        token: channel.token,
      },
    ]
  })

  return {
    channels: open,
    complete,
    keys,
    originalKey: state.retired ? 'retired' : 'active',
  } as const
}

export declare namespace signers {
  type Options = {
    /** The account to inspect. */
    account: `0x${string}`
    /** The environment, for `TEMPO_API_KEY`. Defaults to `process.env`. */
    env?: NodeJS.ProcessEnv | undefined
  }
}

/** Returns the CLI's account of the SDK's. */
function from(account: TempoAccount): Account {
  const config = account.config as { threshold?: bigint | number } | undefined
  return {
    address: account.address,
    configurable: config !== undefined,
    owners: account.keys.map((key) => ({ address: key.address, type: key.type })),
    realm: account.realm.id,
    signer: account.owner,
    threshold: config?.threshold === undefined ? null : Number(config.threshold),
  }
}

/** Maps a refusal of an account read or upgrade to its CLI error, with its fix. */
async function normalize(error: unknown) {
  const { Accounts } = await import('accounts/lite')
  if (!(error instanceof Accounts.RequestError)) return Errors.normalize(error)
  const reasons: Partial<Record<string, string>> = {
    configurable_accounts_disabled:
      'The accounts of this chain are not configurable, so the account cannot upgrade.',
    foreign_account: 'The Tempo Account is not yours in the realms of tempo-cli.',
    origin_required:
      'Tempo ID upgrades an account only from a page of an app, not from the CLI. Upgrade it on Tempo ID in a browser.',
    owner_exists:
      'The Tempo Account is configurable already. Run `tempo wallet account` to see its owners.',
    session_required:
      'Tempo ID upgrades an account only in a browser that holds your Tempo ID session. Upgrade it on Tempo ID in a browser.',
    webauthn_required:
      'The upgrade needs the passkey of the account, which signs only on a Tempo ID page in a browser.',
  }
  const message = error.reason ? reasons[error.reason] : undefined
  if (message) return Errors.usage(message)
  return Errors.normalize(error)
}
