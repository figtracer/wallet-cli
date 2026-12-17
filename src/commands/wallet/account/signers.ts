/**
 * `tempo wallet account signers`: lists what can still sign for a Tempo Account on chain: whether
 * its original key is retired, and every access key that it authorized. Migration keeps access
 * keys, so this is the check after `account upgrade`. Without an address, it reads the session's
 * account.
 * @module
 */
import { Cli, z } from 'incur'

import * as Account from '../../../internal/Account.ts'
import * as Context from '../../../internal/Context.ts'
import * as Errors from '../../../internal/Errors.ts'
import * as Render from '../../../internal/Render.ts'

export default Cli.command({
  args: z.object({
    address: z
      .string()
      .optional()
      .describe("The account to check. Defaults to the session's Tempo Account"),
  }),
  description:
    'List what can still sign for the Tempo Account: its original key, its access keys, and its funded channels.',
  mcp: { annotations: { idempotentHint: true, openWorldHint: true, readOnlyHint: true } },
  output: z.object({
    account: z.string(),
    channels: z
      .array(
        z.object({
          closing: z.boolean().describe('Whether the payer requested to close the channel'),
          hash: z.string().describe('The transaction that opened the channel'),
          id: z.string(),
          openedAt: z.string(),
          payee: z.string(),
          remaining: z
            .string()
            .describe('The deposit that vouchers can still move to the payee, in token units'),
          signer: z.string().describe('The address whose vouchers the channel accepts'),
          signerIsOriginalKey: z
            .boolean()
            .describe("true when the account's original key signs, which works even once retired"),
          symbol: z.string().nullable(),
          token: z.string(),
        }),
      )
      .describe('The funded channels whose deposit vouchers can still move'),
    complete: z
      .boolean()
      .describe(
        'false when the account has more grants than the CLI reads, so the list is partial',
      ),
    keys: z.array(
      z.object({
        address: z.string(),
        authorizedAt: z.string(),
        calls: z
          .union([z.literal('any'), z.array(z.string())])
          .nullable()
          .describe('any, or the contracts that the access key may call. null when it cannot sign'),
        expiresAt: z
          .string()
          .nullable()
          .describe('null for an access key that never expires, or that the account revoked'),
        hash: z.string().describe('The transaction that authorized the access key'),
        spending: z
          .enum(['limited', 'unlimited'])
          .nullable()
          .describe('Whether the chain enforces spending limits. null for a revoked access key'),
        status: z
          .enum(['active', 'expired', 'revoked'])
          .describe('active for an access key that can sign'),
        type: z
          .string()
          .nullable()
          .describe('secp256k1, p256, webAuthn, or configurable for another account'),
      }),
    ),
    network: z.string(),
    originalKey: z
      .enum(['active', 'retired'])
      .describe('retired once the account upgraded: the protocol then rejects the original key'),
  }),
  render(data) {
    const active = data.keys.filter((key) => key.status === 'active').length
    const status = {
      active: Render.paint('green', 'active'),
      expired: Render.paint('yellow', 'expired'),
      revoked: Render.paint('dim', 'revoked'),
    }
    const lines = [
      Render.fields([
        ['Account', data.account],
        [
          'Original key',
          data.originalKey === 'retired'
            ? Render.paint('green', 'retired')
            : Render.paint('yellow', 'active, until the account upgrades'),
        ],
        ['Network', data.network],
      ]),
      '',
      data.keys.length
        ? Render.table({
            columns: ['STATUS', 'TYPE', 'SPENDING', 'CALLS', 'EXPIRES', 'ADDRESS'],
            rows: data.keys.map((key) => [
              status[key.status],
              key.type,
              key.spending === 'unlimited' ? Render.paint('red', 'unlimited') : key.spending,
              (() => {
                if (key.calls === null) return null
                if (key.calls === 'any') return 'any'
                return `${key.calls.length} ${key.calls.length === 1 ? 'contract' : 'contracts'}`
              })(),
              key.status === 'revoked' ? null : (Render.date(key.expiresAt) ?? 'never'),
              Render.paint('dim', key.address),
            ]),
          })
        : Render.paint('dim', `No access keys on ${data.network}.`),
      '',
      `${active} access ${active === 1 ? 'key' : 'keys'} can sign for the account.`,
    ]
    if (data.channels.length)
      lines.push(
        '',
        Render.paint('bold', 'Funded channels'),
        Render.table({
          columns: ['REMAINING', 'SIGNER', 'PAYEE', 'STATE'],
          right: [0],
          rows: data.channels.map((channel) => [
            Render.amount(channel.remaining, channel.symbol ?? Render.short(channel.token)),
            channel.signerIsOriginalKey
              ? Render.paint('yellow', 'original key')
              : Render.short(channel.signer),
            Render.short(channel.payee),
            channel.closing ? 'closing' : 'open',
          ]),
        }),
        '',
        `Vouchers can still move ${data.channels.length} ${data.channels.length === 1 ? 'deposit' : 'deposits'} to ${data.channels.length === 1 ? 'its payee' : 'their payees'}.`,
      )
    if (!data.complete)
      lines.push(Render.paint('yellow', 'The account has more grants than the CLI reads.'))
    return lines.join('\n')
  },
  async run(c) {
    const context = Context.from(c)
    const { address } = c.args
    if (address !== undefined && !/^0x[0-9a-fA-F]{40}$/.test(address))
      throw Errors.usage(`"${address}" is no address. Pass a 0x-prefixed 20-byte address.`)
    const account = (address ?? Context.account(await Context.session(context))) as `0x${string}`

    const result = await Account.signers(context.network, { account, env: context.env })

    const own = address === undefined
    return c.ok(
      { account, ...result, network: context.network.name },
      {
        cta: {
          commands: [
            ...(own && result.originalKey === 'active'
              ? [{ command: 'account upgrade', description: 'Retire the original key' }]
              : []),
            ...(own ? [{ command: 'account', description: 'Show the owners, who also sign' }] : []),
          ],
        },
      },
    )
  },
})
