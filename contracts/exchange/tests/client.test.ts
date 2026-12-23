// The code of the game (src/lib/exchange.ts) against the contract: same messages, same rounding, same parsing.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { Address, beginCell, Cell } from '@ton/core';
import { fdfi, setup, usdt } from './helpers.ts';

const dir = mkdtempSync(join(tmpdir(), 'exchange-client-'));
const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
  rmSync(dir, { recursive: true, force: true });
});

async function loadClient(address: Address) {
  const outfile = join(dir, `${address.hash.toString('hex')}.mjs`);
  await build({
    entryPoints: [fileURLToPath(new URL('../../../src/lib/exchange.ts', import.meta.url))],
    bundle: true, format: 'esm', platform: 'browser', outfile, logLevel: 'error',
    define: { 'import.meta.env': JSON.stringify({ VITE_EXCHANGE_ADDRESS: address.toString(), VITE_EXCHANGE_NETWORK: 'testnet' }) },
  });
  return import(pathToFileURL(outfile).href);
}

const apiTx = (tx: any) => {
  const msg = (x: any) => ({
    source: x.info.src && { address: x.info.src.toRawString() },
    destination: x.info.dest && { address: x.info.dest.toRawString() },
    raw_body: x.body.toBoc().toString('hex'),
  });
  return { hash: tx.hash().toString('hex'), in_msg: msg(tx.inMessage), out_msgs: [...tx.outMessages.values()].map(msg) };
};

test('client reads the contract, swaps both ways and recognises a refund', async () => {
  const { w, bc, user } = await setup();
  const client = await loadClient(w.exchange);
  const signal = new AbortController().signal;

  // TonAPI replacement: answers with the state of the local blockchain, in the format of TonAPI.
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    assert.ok(url.startsWith('https://testnet.tonapi.io/v2/'), url);
    const method = /methods\/(\w+)$/.exec(url)?.[1];
    if (!method) return new Response(JSON.stringify({ metadata: { decimals: '9' } }));
    const { stack } = await bc.runGetMethod(w.exchange, method);
    return new Response(JSON.stringify({
      success: true,
      stack: stack.map((item: any) => item.type === 'int'
        ? { type: 'num', num: item.value < 0n ? `-0x${(-item.value).toString(16)}` : `0x${item.value.toString(16)}` }
        : { type: 'cell', cell: item.cell.toBoc().toString('hex') }),
    }));
  }) as typeof fetch;

  const info = await client.fetchExchangeInfo(signal);
  assert.equal(info.usdtMaster, w.usdtMaster.toRawString());
  assert.equal(info.tokenMaster, w.tokenMaster.toRawString());
  assert.equal(info.tokenDecimals, 9);
  assert.deepEqual(await client.fetchExchangeState(signal), await w.state());

  const owner = user.address.toRawString();
  const swap = async (direction: 'buy' | 'sell', amount: bigint, minOut?: bigint) => {
    const state = await client.fetchExchangeState(signal);
    const out = client.quote(state, direction, amount);
    const master = direction === 'buy' ? w.usdtMaster : w.tokenMaster;
    const queryId = client.newQueryId();
    const message = client.buildSwap({
      owner, jettonWallet: (await w.walletOf(master, user.address)).toRawString(), amount, minOut: minOut ?? out, queryId,
    });
    const target = Address.parseFriendly(message.address);
    assert.ok(target.isBounceable && target.isTestOnly);
    const result = await user.send({ to: target.address, value: BigInt(message.amount), body: Cell.fromBase64(message.payload), bounce: true });
    const transactions = result.transactions.filter((t: any) => t.inMessage?.info.dest?.equals?.(w.exchange)).map(apiTx);
    assert.equal(client.readOutcome(transactions, info, { owner, direction, queryId: queryId + 1n }), null);
    return { out, outcome: client.readOutcome(transactions, info, { owner, direction, queryId }) };
  };

  const bought = await swap('buy', usdt(12.345678));
  assert.equal(bought.outcome.status, 'done');
  assert.equal(bought.outcome.amount, bought.out);
  assert.equal(await w.balance(w.tokenMaster, user.address), fdfi(100_000) + bought.out);

  const sold = await swap('sell', fdfi(333.333333333));
  assert.equal(sold.outcome.status, 'done');
  assert.equal(await w.balance(w.usdtMaster, user.address), usdt(1000) - usdt(12.345678) + sold.out);

  const refunded = await swap('buy', usdt(10), fdfi(501));
  assert.deepEqual([refunded.outcome.status, refunded.outcome.amount], ['refunded', usdt(10)]);
});

test('amount parsing', async () => {
  const { w } = await setup();
  const { parseAmount, unitsToInput } = await loadClient(w.exchange);
  assert.equal(parseAmount('10,5', 6), usdt(10.5));
  assert.equal(parseAmount('1 000.000001', 6), 1_000_000_001n);
  assert.equal(parseAmount('7.', 6), usdt(7));
  for (const bad of ['', '-1', '1e3', '1.2.3', 'abc', '0.0000001', '.']) assert.equal(parseAmount(bad, 6), null, bad);
  for (const units of [0n, 1n, 1_000_000n, 35_100_000n]) assert.equal(parseAmount(unitsToInput(units, 6), 6), units);
});

test('client notices a payout refused by the jetton wallet', async () => {
  const { w } = await setup();
  const { payoutBounced } = await loadClient(w.exchange);
  const info = { usdtWallet: 'u', tokenWallet: 't' };
  const bounce = (queryId: bigint, source = 't') => [{
    hash: '', out_msgs: [],
    in_msg: {
      source: { address: source },
      raw_body: beginCell().storeUint(0xffffffff, 32).storeUint(0x0f8a7ea5, 32).storeUint(queryId, 64).storeCoins(5).endCell().toBoc().toString('hex'),
    },
  }];
  assert.equal(payoutBounced(bounce(7n), info, { direction: 'buy', queryId: 7n }), true);
  assert.equal(payoutBounced(bounce(8n), info, { direction: 'buy', queryId: 7n }), false);
  assert.equal(payoutBounced(bounce(7n, 'u'), info, { direction: 'buy', queryId: 7n }), false);
});
