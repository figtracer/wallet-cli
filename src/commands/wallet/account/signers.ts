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
    'List what can still sign for the Tempo Account: its original key, and every access key it authorized.',
  mcp: { annotations: { idempotentHint: true, openWorldHint: true, readOnlyHint: true } },
  output: z.object({
    account: z.string(),
    complete: z
      .boolean()
      .describe(
        'false when the account has more grants than the CLI reads, so the list is partial',
      ),
    keys: z.array(
      z.object({
        address: z.string(),
        authorizedAt: z.string(),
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
            columns: ['STATUS', 'TYPE', 'SPENDING', 'EXPIRES', 'ADDRESS'],
            rows: data.keys.map((key) => [
              status[key.status],
              key.type,
              key.spending === 'unlimited' ? Render.paint('red', 'unlimited') : key.spending,
              key.status === 'revoked' ? null : (Render.date(key.expiresAt) ?? 'never'),
              Render.paint('dim', key.address),
            ]),
          })
        : Render.paint('dim', `No access keys on ${data.network}.`),
      '',
      `${active} access ${active === 1 ? 'key' : 'keys'} can sign for the account.`,
    ]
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
