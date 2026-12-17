/**
 * Reads chain state from the network's node with a Viem client: balances, transactions, and
 * receipts. A read needs no session, so it loads Viem alone, not the SDK.
 * @module
 */
import type * as Network from './Network.ts'
import * as Tokens from './Tokens.ts'

/**
 * Returns a Viem client of `network`'s node. Callers pass it to the functions of `viem/actions`
 * and the `Actions` of `viem/tempo`. A client extended with action decorators costs hundreds of
 * thousands of type instantiations in each importer, so this one has none. With `multicall`,
 * concurrent reads go out in Multicall3 calls, on chains that deploy it.
 */
export async function client(
  network: Network.Network,
  options: { multicall?: boolean | undefined } = {},
): Promise<import('viem').Client> {
  const [{ createClient, defineChain, http }, chains] = await Promise.all([
    import('viem'),
    import('viem/tempo/chains'),
  ])
  const base =
    network.chainId === chains.tempo.id
      ? chains.tempo
      : network.chainId === chains.tempoTestnet.id
        ? chains.tempoTestnet
        : chains.tempoLocalnet
  const chain = defineChain({
    ...base,
    id: network.chainId,
    rpcUrls: { default: { http: [network.rpcUrl] } },
  })
  return createClient({
    batch: { multicall: options.multicall ?? false },
    chain,
    transport: http(network.rpcUrl, { batch: true }),
  })
}

/**
 * Reads the chain ID that the node at `url` serves, and its latest block's timestamp in seconds,
 * in one batch, with no retry. Returns `undefined` when the node does not answer within `timeout`
 * milliseconds, which defaults to 3000.
 */
export async function probe(url: string, options: { timeout?: number | undefined } = {}) {
  const { createPublicClient, http } = await import('viem')
  const rpc = createPublicClient({
    transport: http(url, { batch: true, retryCount: 0, timeout: options.timeout ?? 3_000 }),
  })
  const result = await Promise.all([rpc.getChainId(), rpc.getBlock()]).catch(() => undefined)
  if (!result) return undefined
  const [chainId, block] = result
  return { chainId, timestamp: Number(block.timestamp) }
}

/** The chain's state of an access key. */
export type AccessKeyState = {
  /**
   * Whether the chain enforces the limits of the access key. `false` for an access key without
   * limits, and for one that the chain does not hold. `undefined` when the read failed.
   */
  limited: boolean | undefined
  /**
   * Whether the chain registered the access key. An access key registers with its first
   * transaction. `undefined` when the read failed.
   */
  published: boolean | undefined
  /** Whether the user revoked the access key. `undefined` when the read failed. */
  revoked: boolean | undefined
  /** The spending policy of a registered access key. */
  spendPolicy?: 'limited' | 'unlimited' | undefined
  /** The amount left of each limited token, in base units. Absent where the read failed. */
  remaining: readonly { amount: bigint | undefined; token: `0x${string}` }[]
}

/**
 * Reads the chain's state of the access key `address` of `account`: whether it is registered,
 * limited, or revoked, and the amount left of each token in `tokens`. All reads go out in one batch.
 */
export async function accessKey(
  network: Network.Network,
  options: {
    account: `0x${string}`
    address: `0x${string}`
    rpc?: import('viem').Client
    tokens: readonly `0x${string}`[]
  },
): Promise<AccessKeyState> {
  const [rpc, { Actions }] = await Promise.all([
    options.rpc ?? client(network),
    import('viem/tempo'),
  ])
  const [metadata, ...remaining] = await Promise.all([
    Actions.accessKey
      .getMetadata(rpc as never, { accessKey: options.address, account: options.account })
      .catch(() => undefined),
    ...options.tokens.map((token) =>
      Actions.accessKey
        .getRemainingLimit(rpc as never, {
          accessKey: options.address,
          account: options.account,
          token,
        })
        .then((result) => result.remaining)
        .catch(() => undefined),
    ),
  ])
  const zero = '0x0000000000000000000000000000000000000000'
  return {
    limited: metadata ? metadata.spendPolicy === 'limited' : undefined,
    published: metadata ? metadata.address.toLowerCase() !== zero : undefined,
    remaining: options.tokens.map((token, index) => ({ amount: remaining[index], token })),
    revoked: metadata?.isRevoked,
    spendPolicy:
      metadata && metadata.address.toLowerCase() !== zero ? metadata.spendPolicy : undefined,
  }
}

/** An access key that an account authorized, as the chain holds it now. */
export type Grant = {
  /** The access key's address, its key ID. */
  address: `0x${string}`
  /** The contracts that it may call, or `undefined` when it may call any contract. Empty for one that cannot sign. */
  calls: readonly `0x${string}`[] | undefined
  /** When the access key expires, in seconds. `0` for a revoked one. The maximum `uint64` for one that never expires. */
  expiry: bigint
  /** Whether the chain enforces spending limits on it. `false` for a revoked one. */
  limited: boolean
  /** Whether the account revoked it. */
  revoked: boolean
  /** The signature type, `configurable` for another account. `secp256k1` for a revoked one. */
  type: 'configurable' | 'p256' | 'secp256k1' | 'webAuthn'
}

/** A payment channel's state, in base units of its token. */
export type ChannelState = {
  /** Whether the payer requested to close it. */
  closing: boolean
  /** The deposit. `0` once the channel closed. */
  deposit: bigint
  /** The amount that the payee settled. */
  settled: bigint
}

/**
 * Reads what can sign for `account`: whether its original key is retired, which is true once it
 * holds a configuration commitment (TIP-1113), the state and call scopes of each access key in
 * `keys`, and the state of each payment channel in `channels`. All reads go out in one batch of
 * Multicall3 calls, since a node limits the calls of one batch.
 */
export async function signers(
  network: Network.Network,
  options: {
    account: `0x${string}`
    channels: readonly `0x${string}`[]
    keys: readonly `0x${string}`[]
  },
): Promise<{ channels: ChannelState[]; grants: Grant[]; retired: boolean }> {
  const { account } = options
  const [rpc, { Abis, Actions, Addresses }, { readContract }] = await Promise.all([
    client(network, { multicall: true }),
    import('viem/tempo'),
    import('viem/actions'),
  ])
  const [commitment, metadata, scopes, channels] = await Promise.all([
    Actions.accounts.getConfigCommitment(rpc as never, { account }),
    Promise.all(
      options.keys.map((accessKey) =>
        Actions.accessKey.getMetadata(rpc as never, { accessKey, account }),
      ),
    ),
    // No action of `viem/tempo` reads the scopes of an access key.
    Promise.all(
      options.keys.map((keyId) =>
        readContract(rpc, {
          abi: Abis.accountKeychain,
          address: Addresses.accountKeychain,
          args: [account, keyId],
          functionName: 'getAllowedCalls',
        }),
      ),
    ),
    Promise.all(
      options.channels.map((channel) => Actions.channel.getStates(rpc as never, { channel })),
    ),
  ])
  return {
    channels: channels.map((state) => ({
      closing: state.closeRequestedAt !== 0,
      deposit: state.deposit,
      settled: state.settled,
    })),
    grants: metadata.map((entry, index) => {
      const [scoped, calls] = scopes[index] as (typeof scopes)[number]
      return {
        address: options.keys[index] as `0x${string}`,
        calls: scoped ? calls.map((call) => call.target) : undefined,
        expiry: entry.expiry,
        limited: entry.spendPolicy === 'limited',
        revoked: entry.isRevoked,
        type: entry.keyType,
      }
    }),
    retired: BigInt(commitment) !== 0n,
  }
}

/** A token balance. */
export type Balance = Tokens.Token & {
  /** The balance in base units. */
  amount: bigint
}

/**
 * Reads `account`'s balance of each token in one round trip: a batch of `balanceOf` calls in one
 * HTTP request. A failed read of one token rejects the whole call.
 */
export async function balances(
  network: Network.Network,
  options: { account: `0x${string}`; rpc?: import('viem').Client; tokens: readonly Tokens.Token[] },
): Promise<Balance[]> {
  const [rpc, { Abis }, { readContract }] = await Promise.all([
    options.rpc ?? client(network),
    import('viem/tempo'),
    import('viem/actions'),
  ])
  const amounts = await Promise.all(
    options.tokens.map((token) =>
      readContract(rpc, {
        abi: Abis.tip20,
        address: token.address,
        args: [options.account],
        functionName: 'balanceOf',
      }),
    ),
  )
  return options.tokens.map((token, index) => ({ ...token, amount: amounts[index] as bigint }))
}
