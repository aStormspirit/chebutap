import { test } from 'node:test';
import assert from 'node:assert/strict';
import { beginCell, toNano } from '@ton/core';
import * as m from '../lib/messages.ts';
import { codes, fdfi, setup, usdt } from './helpers.ts';

const notification = (amount: bigint, sender: any, payload: any, op = 0x7362d09c) =>
  beginCell().storeUint(op, 32).storeUint(0, 64).storeCoins(amount).storeAddress(sender).storeMaybeRef(payload).endCell();

function exitCode(result: any, to: any): number | undefined {
  const tx = result.transactions.find((t: any) => t.inMessage?.info.type === 'internal' && t.inMessage.info.dest.equals(to));
  return tx?.description.computePhase.exitCode;
}

test('forged notification directly from a player is rejected', async () => {
  const { w, user } = await setup();
  const before = await w.state();
  for (const payload of [m.swapPayload(0n), m.depositPayload()]) {
    const r = await w.send(user, w.exchange, notification(usdt(100), user.address, payload), toNano('0.3'));
    assert.equal(exitCode(r, w.exchange), 402);
  }
  assert.deepEqual(await w.state(), before);
  assert.equal(await w.balance(w.tokenMaster, user.address), fdfi(100_000));
});

test('fake jetton with the same code and name is rejected', async () => {
  const { w, user } = await setup();
  const before = await w.state();
  const fake = m.testMinterInit(codes.minter, codes.wallet, user.address, beginCell().storeUint(1, 8).storeStringTail('usdt').endCell());
  await user.send({ to: fake.address, value: toNano('0.1'), init: fake.init });
  await w.send(user, fake.address, m.mint(user.address, usdt(1000)), toNano('0.2'));
  assert.equal(await w.balance(fake.address, user.address), usdt(1000));
  await w.jettonSend(user, fake.address, usdt(100), m.swapPayload(0n));
  assert.deepEqual(await w.state(), before);
  assert.equal(await w.balance(w.tokenMaster, user.address), fdfi(100_000));
});

test('owner commands from a stranger are rejected', async () => {
  const { w, user } = await setup();
  const before = await w.state();
  const bodies = [
    m.setWallets(user.address, w.exchange),
    m.setTerms(fdfi(1e6), fdfi(1e6), usdt(1e6)),
    m.setPaused(true),
    m.withdraw(true, usdt(1), user.address),
    m.withdraw(false, fdfi(1), user.address),
    m.withdrawGrams(1n, user.address),
  ];
  for (const body of bodies) assert.equal(exitCode(await w.send(user, w.exchange, body), w.exchange), 401);
  assert.deepEqual(await w.state(), before);
});

test('jetton wallets are set once, even by the owner', async () => {
  const { w, owner, user } = await setup();
  assert.equal(exitCode(await w.send(owner, w.exchange, m.setWallets(user.address, owner.address)), w.exchange), 404);
});

test('terms where a player profits from there-and-back are rejected', async () => {
  const { w, owner } = await setup();
  assert.equal(exitCode(await w.send(owner, w.exchange, m.setTerms(fdfi(53), fdfi(52), usdt(100))), w.exchange), 403);
  assert.equal(exitCode(await w.send(owner, w.exchange, m.setTerms(0n, fdfi(52), usdt(100))), w.exchange), 403);
});

test('unpause before the wallets are set is rejected', async () => {
  const { w, owner, bc, user } = await setup();
  const { World } = await import('./helpers.ts');
  const other = new World(bc, user, w.usdtMaster, w.tokenMaster);
  await other.deployExchange();
  assert.equal(exitCode(await other.send(user, other.exchange, m.setPaused(false)), other.exchange), 405);
  void owner;
});

test('withdraw: within the reserve, above it, and jettons that came without a notification', async () => {
  const { w, owner } = await setup();
  await w.send(owner, w.exchange, m.withdraw(true, usdt(200), owner.address));
  assert.equal((await w.state()).reserveUsdt, usdt(300));
  assert.equal(await w.balance(w.usdtMaster, owner.address), usdt(700));

  assert.equal(exitCode(await w.send(owner, w.exchange, m.withdraw(true, usdt(301), owner.address)), w.exchange), 406);

  await w.jettonSend(owner, w.usdtMaster, usdt(50), null, { forward: 0n });
  assert.equal((await w.state()).reserveUsdt, usdt(300));
  await w.send(owner, w.exchange, m.setPaused(true));
  await w.send(owner, w.exchange, m.withdraw(true, usdt(350), owner.address));
  assert.equal((await w.state()).reserveUsdt, 0n);
  assert.equal(await w.balance(w.usdtMaster, owner.address), usdt(1000));
  await w.assertSolvent();
});

test('withdraw of more than there is bounces and does not invent a reserve', async () => {
  const { w, owner } = await setup();
  await w.send(owner, w.exchange, m.setPaused(true));
  await w.send(owner, w.exchange, m.withdraw(true, usdt(10_000), owner.address));
  assert.equal((await w.state()).reserveUsdt, 0n);
  await w.assertSolvent();
  assert.equal(exitCode(await w.send(owner, w.exchange, m.withdraw(true, 1n, owner.address, m.UNTRACKED_QUERY_ID)), w.exchange), 407);
});

test('withdraw with too little gas bounces and restores the reserve', async () => {
  const { w, owner } = await setup();
  await w.send(owner, w.exchange, m.withdraw(false, fdfi(100), owner.address), toNano('0.02'));
  assert.equal((await w.state()).reserveToken, fdfi(50_000));
  assert.equal(await w.balance(w.tokenMaster, owner.address), fdfi(50_000));
  await w.assertSolvent();
});

test('late notification after everything is withdrawn does not invent a reserve', async () => {
  const { w, bc, owner, user } = await setup();
  await w.send(owner, w.exchange, m.setPaused(true));
  // The player's jettons are already on the contract, but the notification about them is still on the way.
  await w.jettonSend(user, w.usdtMaster, usdt(100), null, { forward: 0n });
  await w.send(owner, w.exchange, m.withdraw(true, usdt(600), owner.address));
  await bc.sendMessage({
    info: {
      type: 'internal', ihrDisabled: true, bounce: false, bounced: false, src: await w.walletOf(w.usdtMaster, w.exchange), dest: w.exchange,
      value: { coins: toNano('0.12') }, ihrFee: 0n, forwardFee: 0n, createdLt: 0n, createdAt: 0,
    },
    body: notification(usdt(100), user.address, m.swapPayload(0n)),
  } as any);
  assert.equal((await w.state()).reserveUsdt, 0n);
  await w.assertSolvent();

  await w.send(owner, w.exchange, m.setPaused(false));
  const before = await w.balance(w.tokenMaster, user.address);
  await w.jettonSend(user, w.tokenMaster, fdfi(520), m.swapPayload(0n));
  assert.equal(await w.balance(w.tokenMaster, user.address), before);
});

test('forged bounce does not change the reserve', async () => {
  const { w, bc, user } = await setup();
  const before = await w.state();
  const body = beginCell().storeUint(0xffffffff, 32).storeUint(0x0f8a7ea5, 32).storeUint(0, 64).storeCoins(usdt(1e6)).endCell();
  await bc.sendMessage({
    info: {
      type: 'internal', ihrDisabled: true, bounce: false, bounced: true, src: user.address, dest: w.exchange,
      value: { coins: toNano('0.1') }, ihrFee: 0n, forwardFee: 0n, createdLt: 0n, createdAt: 0,
    },
    body,
  } as any);
  assert.deepEqual(await w.state(), before);
});

test('TON withdrawal leaves money for storage', async () => {
  const { w, bc, owner } = await setup();
  await owner.send({ to: w.exchange, value: toNano('1') });
  await w.send(owner, w.exchange, m.withdrawGrams(toNano('0.9'), owner.address));
  assert.equal(exitCode(await w.send(owner, w.exchange, m.withdrawGrams(toNano('100'), owner.address)), w.exchange), 406);
  assert.ok((await bc.getContract(w.exchange)).balance >= toNano('0.05'));
});

test('swaps do not eat the TON of the contract', async () => {
  const { w, bc, user } = await setup();
  // Fixed clock: a second ticking over would charge storage rent, which is not what is checked here.
  bc.now = Math.floor(Date.now() / 1000) + 60;
  await w.jettonSend(user, w.usdtMaster, usdt(1), m.swapPayload(0n));
  const before = (await bc.getContract(w.exchange)).balance;
  for (let i = 0; i < 10; i++) await w.jettonSend(user, w.usdtMaster, usdt(1), i % 2 ? m.swapPayload(0n) : null);
  assert.ok((await bc.getContract(w.exchange)).balance >= before);
});
