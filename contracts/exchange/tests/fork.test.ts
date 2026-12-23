// The same exchange on a local copy of mainnet: real USDT and real FoodFi contracts. Nothing is sent to the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Address, beginCell, Cell, Dictionary, toNano } from '@ton/core';
import { Blockchain, RemoteBlockchainStorage, type RemoteBlockchainStorageClient } from '@ton/sandbox';
import * as m from '../lib/messages.ts';
import { fdfi, usdt, World } from './helpers.ts';

const USDT = Address.parse('EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs');
const FOODFI = Address.parse('EQBNPK_F_i9iXiE0TkldWtCFbHp53MelIEfmVANoO5CEvtJN');
const USDT_HOLDER = Address.parse('0:9650baefe1a7d54893516da54ee8b709a118ac76715aba39c1429b4a497047d1');
const FOODFI_HOLDER = Address.parse('0:a03c0e46f24e00f2c7a60fa8eb594e3aab46349e7170d32475c5a74bbf4a8172');

const api = async (path: string): Promise<any> => {
  for (let i = 0; ; i++) {
    const r = await fetch(`https://tonapi.io/v2/blockchain/${path}`, { signal: AbortSignal.timeout(15_000) });
    if (r.status === 404) return null;
    if (r.ok) return r.json();
    if (i >= 6 || r.status !== 429) throw new Error(`TonAPI ${r.status} ${path}`);
    await new Promise((done) => setTimeout(done, 1200 * (i + 1))); // public limit is about 1 request per second
  }
};

const tonapi: RemoteBlockchainStorageClient = {
  getLastBlockSeqno: async () => 1,
  getAccount: async (_seqno, address) => {
    const a = address.workChain === 0 ? await api(`accounts/${address.toRawString()}`) : null;
    if (!a?.code) return { state: { type: 'uninit' }, balance: BigInt(a?.balance ?? 0) };
    return {
      state: { type: 'active', state: { code: Cell.fromHex(a.code), data: Cell.fromHex(a.data) } },
      balance: BigInt(a.balance),
      lastTransaction: { lt: BigInt(a.last_transaction_lt), hash: Buffer.from(a.last_transaction_hash, 'hex') },
    };
  },
};

/** Finds library references inside the code and data of the real masters and loads those libraries. */
async function loadLibraries(bc: Blockchain) {
  const hashes = new Set<string>();
  const walk = (cell: Cell) => {
    if (cell.isExotic) {
      const s = cell.beginParse(true);
      if (s.remainingBits === 264 && s.loadUint(8) === 2) hashes.add(s.loadBuffer(32).toString('hex'));
      return;
    }
    cell.refs.forEach(walk);
  };
  for (const a of [USDT, FOODFI]) {
    const raw = await api(`accounts/${a.toRawString()}`);
    walk(Cell.fromHex(raw.code));
    walk(Cell.fromHex(raw.data));
  }
  const libs = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell());
  for (const hash of hashes) {
    const lib = await api(`libraries/${hash}`);
    assert.ok(lib, `library ${hash} not found`);
    libs.set(BigInt('0x' + hash), Cell.fromHex(lib.boc));
  }
  console.log('libraries loaded:', hashes.size);
  bc.libs = beginCell().storeDictDirect(libs).endCell();
}

test('real USDT and FoodFi: deposit, buy, sell, refund, withdraw', { timeout: 90_000 }, async () => {
  const bc = await Blockchain.create({ storage: new RemoteBlockchainStorage(tonapi) });
  // Known accounts are loaded first: their code may live in masterchain libraries.
  for (const a of [USDT, FOODFI]) await bc.getContract(a);
  await loadLibraries(bc);
  const owner = await bc.treasury('chebutap-owner');
  const user = await bc.treasury('chebutap-user');
  const w = new World(bc, owner, USDT, FOODFI);

  const take = async (holder: Address, master: Address, to: Address, amount: bigint) =>
    bc.sendMessage({
      info: {
        type: 'internal', ihrDisabled: true, bounce: true, bounced: false, src: holder,
        dest: await w.walletOf(master, holder), value: { coins: toNano('0.3') }, ihrFee: 0n, forwardFee: 0n, createdLt: 0n, createdAt: 0,
      },
      body: m.jettonTransfer({ amount, to, response: to, forwardValue: 0n, payload: null }),
    } as any);

  for (const who of [owner, user]) await take(USDT_HOLDER, USDT, who.address, usdt(1000));
  await take(FOODFI_HOLDER, FOODFI, owner.address, fdfi(100_000));
  assert.equal(await w.balance(USDT, user.address), usdt(1000));
  assert.equal(await w.balance(FOODFI, owner.address), fdfi(100_000));

  await w.deployExchange();
  await w.configure();
  await w.jettonSend(owner, FOODFI, fdfi(50_000), m.depositPayload());
  await w.jettonSend(owner, USDT, usdt(100), m.depositPayload());
  await w.send(owner, w.exchange, m.setPaused(false));
  let s = await w.state();
  assert.deepEqual([s.reserveUsdt, s.reserveToken], [usdt(100), fdfi(50_000)]);

  let ton = await user.getBalance();
  await w.jettonSend(user, USDT, usdt(10), m.swapPayload(fdfi(500)));
  assert.equal(await w.balance(FOODFI, user.address), fdfi(500));
  console.log('real buy costs, TON:', Number(ton - (await user.getBalance())) / 1e9);

  ton = await user.getBalance();
  await w.jettonSend(user, FOODFI, fdfi(260), m.swapPayload(usdt(5)));
  assert.equal(await w.balance(USDT, user.address), usdt(995));
  console.log('real sell costs, TON:', Number(ton - (await user.getBalance())) / 1e9);

  await w.jettonSend(user, USDT, usdt(500), m.swapPayload(0n));
  assert.equal(await w.balance(USDT, user.address), usdt(995));
  await w.assertSolvent();

  s = await w.state();
  await w.send(owner, w.exchange, m.withdraw(true, s.reserveUsdt, owner.address));
  await w.send(owner, w.exchange, m.withdraw(false, s.reserveToken, owner.address));
  assert.equal(await w.balance(USDT, w.exchange), 0n);
  assert.equal(await w.balance(FOODFI, w.exchange), 0n);
});
