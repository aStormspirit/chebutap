// The whole launch as the owner menu does it, on a local blockchain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Blockchain } from '@ton/sandbox';
import * as o from '../lib/owner.ts';

const chainOf = (bc: Blockchain, who: any): o.Chain => ({
  owner: who.address,
  send: async (args) => { await who.send({ ...args, bounce: !args.init }); },
  get: async (address, method, args = []) => (await bc.runGetMethod(address, method, args)).stackReader,
  isDeployed: async (address) => (await bc.getContract(address)).accountState?.type === 'active',
});

test('launch, deposit, change terms, pause, withdraw', async () => {
  const bc = await Blockchain.create();
  const chain = chainOf(bc, await bc.treasury('owner'));
  const stranger = chainOf(bc, await bc.treasury('stranger'));
  const t = await o.deployTestTokens(chain);
  const d: o.Deployment = {
    usdtMaster: t.usdtMaster.toString(), tokenMaster: t.tokenMaster.toString(), tokenDecimals: 9, buyRate: '50', sellRate: '52', maxUsdt: '100',
  };
  const exchange = await o.deployExchange(chain, d);
  assert.equal(await o.walletsAreCorrect(chain, exchange), false);
  await assert.rejects(o.deposit(chain, exchange, true, 1n));
  await o.linkWallets(chain, exchange);
  assert.deepEqual(await o.readHoldings(chain, exchange), { usdt: 0n, token: 0n });
  assert.equal(await o.walletsAreCorrect(chain, exchange), true);
  await assert.rejects(o.deposit(stranger, exchange, true, 1n));

  await o.deposit(chain, exchange, true, o.toUnits('200', 6));
  await o.deposit(chain, exchange, false, o.toUnits('50000', 9));
  await o.pause(chain, exchange, false);
  await o.changeTerms(chain, exchange, { buyRate: '49.5', sellRate: '51,25', maxUsdt: '10' }, 9);
  assert.throws(() => o.changeTerms(chain, exchange, { buyRate: '53', sellRate: '52', maxUsdt: '10' }, 9));
  await assert.rejects(o.withdraw(chain, exchange, true, o.toUnits('500', 6)));
  await o.withdraw(chain, exchange, true, o.toUnits('50', 6));
  assert.deepEqual(await o.readHoldings(chain, exchange), { usdt: 150_000_000n, token: 50_000_000_000_000n });
  assert.deepEqual(await o.readState(chain, exchange), {
    paused: false, buyRate: 49_500_000_000n, sellRate: 51_250_000_000n, maxUsdt: 10_000_000n,
    reserveUsdt: 150_000_000n, reserveToken: 50_000_000_000_000n,
  });
  assert.equal(o.fromUnits(49_500_000_000n, 9), '49.5');
  assert.equal(o.fromUnits(0n, 6), '0');
  assert.equal(o.fromUnits(100_000_000n, 6), '100');
});
