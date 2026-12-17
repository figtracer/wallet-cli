/**
 * `tempo wallet account` and `account upgrade` against the local Tempo ID, for a user whose first
 * account a server key owns and for one whose passkey owns it. `account signers` against the local
 * Tempo API and node, for an account that its original key upgrades after it authorized access keys
 * and funded a channel.
 * @module
 */
import { createClient, http } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { Actions } from 'viem/tempo'

import * as Chain from '../stack/Chain.ts'
import * as Device from '../stack/Device.ts'
import * as Cli from './Cli.ts'
import * as Env from './Env.ts'
import * as Users from './Users.ts'

describe('account', () => {
  test("shows the account of a server key's user: its owner, and that it is configurable, also at a terminal", async () => {
    const home = Env.home()
    const { account } = await Users.login({
      fund: false,
      home,
      user: Users.create({ owner: 'server' }),
    })
    const run = await Cli.run(['wallet', 'account'], { home })

    expect(run.exitCode).toBe(0)
    expect(run.json).toEqual({
      address: account,
      configurable: true,
      network: 'local',
      owners: [{ address: expect.stringMatching(/^0x[0-9a-fA-F]{40}$/), type: 'secp256k1' }],
      realm: 'default',
      signer: 'secp256k1',
      threshold: 1,
    })

    const tty = await Cli.run(['wallet', 'account'], { env: { NO_COLOR: '1' }, home, tty: true })
    const owner = run.json.owners[0].address as string
    expect(tty.stdout.replace(account, '<account>').replace(owner, '<owner>'.padEnd(owner.length)))
      .toMatchInlineSnapshot(`
      "Address       <account>
      Configurable  yes
      Realm         default
      Signer        secp256k1
      Threshold     1
      Network       local

      Owners
      ADDRESS                                     TYPE
      <owner>                                     secp256k1
      "
    `)
  })

  test("shows the account of a passkey's user, which the device page upgraded, with the passkey as its owner", async () => {
    const home = Env.home()
    const { account } = await Users.login({
      fund: false,
      home,
      user: Users.create({ owner: 'passkey' }),
    })
    const run = await Cli.run(['wallet', 'account'], { home })

    expect(run.exitCode).toBe(0)
    expect(run.json).toMatchObject({ address: account, network: 'local', realm: 'default' })
    expect(run.json.owners).toContainEqual({
      address: expect.stringMatching(/^0x[0-9a-fA-F]{40}$/),
      type: 'webAuthn',
    })
  })

  test('fails with E_NOT_AUTHENTICATED when signed out', async () => {
    const run = await Cli.run(['wallet', 'account'], { home: Env.home() })

    expect(run.exitCode).toBe(4)
    expect(run.json).toMatchObject({ code: 'E_NOT_AUTHENTICATED' })
  })
})

describe('account signers', () => {
  const home = Env.home()

  test('lists the access keys and the channel deposit that survive an upgrade, and the retired original key', async () => {
    const root = privateKeyToAccount(generatePrivateKey())
    await Chain.fund(root.address)
    const client = createClient({
      account: root,
      chain: Chain.chain,
      transport: http(Chain.rpcUrl),
    })
    const [limited, unlimited, revoked] = [0, 1, 2].map(
      () => privateKeyToAccount(generatePrivateKey()).address,
    ) as [`0x${string}`, `0x${string}`, `0x${string}`]
    const expiry = Math.floor(Date.now() / 1000) + 3_600

    await Actions.accessKey.authorizeSync(client, {
      accessKey: { address: limited, type: 'secp256k1' },
      expiry,
      limits: [{ limit: 1_000_000n, token: Chain.tokens.pathUsd }],
    })
    await Actions.accessKey.authorizeSync(client, {
      accessKey: { address: unlimited, type: 'secp256k1' },
    })
    await Actions.accessKey.authorizeSync(client, {
      accessKey: { address: revoked, type: 'secp256k1' },
    })
    await Actions.accessKey.revokeSync(client, { accessKey: revoked })
    // Without an authorized signer, the original key signs the vouchers, also once it is retired.
    const payee = privateKeyToAccount(generatePrivateKey()).address
    await Actions.channel.openSync(client, {
      deposit: 1_000_000n,
      payee,
      token: Chain.tokens.pathUsd,
    })
    await Actions.accounts.upgradeSync(client, {
      owners: [{ owner: privateKeyToAccount(generatePrivateKey()).address, weight: 1 }],
      threshold: 1,
    })

    // tidx indexes the blocks, and the API caches each page for a few seconds.
    await expect
      .poll(
        async () => {
          const run = await Cli.run(['wallet', 'account', 'signers', root.address], { home })
          return [run.json?.keys?.length, run.json?.channels?.length]
        },
        { interval: 2_000, timeout: 120_000 },
      )
      .toEqual([3, 1])
    const run = await Cli.run(['wallet', 'account', 'signers', root.address], { home })

    expect(run.exitCode).toBe(0)
    expect(run.json).toEqual({
      account: root.address,
      channels: [
        {
          closing: false,
          hash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
          id: expect.stringMatching(/^0x[0-9a-f]{64}$/),
          openedAt: expect.any(String),
          payee: payee.toLowerCase(),
          remaining: '1',
          signer: root.address.toLowerCase(),
          signerIsOriginalKey: true,
          symbol: 'pathUSD',
          token: Chain.tokens.pathUsd.toLowerCase(),
        },
      ],
      complete: true,
      keys: [
        {
          address: limited.toLowerCase(),
          authorizedAt: expect.any(String),
          calls: 'any',
          expiresAt: new Date(expiry * 1000).toISOString(),
          hash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
          spending: 'limited',
          status: 'active',
          type: 'secp256k1',
        },
        {
          address: unlimited.toLowerCase(),
          authorizedAt: expect.any(String),
          calls: 'any',
          expiresAt: null,
          hash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
          spending: 'unlimited',
          status: 'active',
          type: 'secp256k1',
        },
        {
          address: revoked.toLowerCase(),
          authorizedAt: expect.any(String),
          calls: null,
          expiresAt: null,
          hash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
          spending: null,
          status: 'revoked',
          type: null,
        },
      ],
      network: 'local',
      originalKey: 'retired',
    })
  })

  test('shows an account without access keys, whose original key still signs, also at a terminal', async () => {
    const { address } = privateKeyToAccount(generatePrivateKey())
    const run = await Cli.run(['wallet', 'account', 'signers', address], { home })

    expect(run.exitCode).toBe(0)
    expect(run.json).toEqual({
      account: address,
      channels: [],
      complete: true,
      keys: [],
      network: 'local',
      originalKey: 'active',
    })

    const tty = await Cli.run(['wallet', 'account', 'signers', address], {
      env: { NO_COLOR: '1' },
      home,
      tty: true,
    })
    expect(tty.stdout.replace(address, '<account>')).toMatchInlineSnapshot(`
      "Account       <account>
      Original key  active, until the account upgrades
      Network       local

      No access keys on local.

      0 access keys can sign for the account.
      "
    `)
  })

  test('fails with E_USAGE for a value that is no address', async () => {
    const run = await Cli.run(['wallet', 'account', 'signers', '0x123'], { home })

    expect(run.exitCode).toBe(2)
    expect(run.json).toMatchObject({ code: 'E_USAGE' })
  })

  test('fails with E_NOT_AUTHENTICATED without an address when signed out', async () => {
    const run = await Cli.run(['wallet', 'account', 'signers'], { home: Env.home() })

    expect(run.exitCode).toBe(4)
    expect(run.json).toMatchObject({ code: 'E_NOT_AUTHENTICATED' })
  })
})

describe('account upgrade', () => {
  test('leaves an account that is configurable already, and changes nothing', async () => {
    const home = Env.home()
    const { account } = await Users.login({ fund: false, home })
    const run = await Cli.run(['wallet', 'account', 'upgrade'], { home })

    expect(run.exitCode).toBe(0)
    expect(run.json).toMatchObject({ address: account, configurable: true, upgraded: false })
  })

  test('fails with E_NOT_AUTHENTICATED when signed out', async () => {
    const run = await Cli.run(['wallet', 'account', 'upgrade', '--yes'], { home: Env.home() })

    expect(run.exitCode).toBe(4)
    expect(run.json).toMatchObject({ code: 'E_NOT_AUTHENTICATED' })
  })
})
