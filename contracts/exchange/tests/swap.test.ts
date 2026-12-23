import { test } from 'node:test';
import assert from 'node:assert/strict';
import { beginCell, toNano } from '@ton/core';
import * as m from '../lib/messages.ts';
import { fdfi, setup, usdt, type World, type User } from './helpers.ts';

const snapshot = async (w: World, user: User) => ({
  usdt: await w.balance(w.usdtMaster, user.address),
  token: await w.balance(w.tokenMaster, user.address),
});

/** The swap must not happen: the player keeps every jetton, the reserves do not move. */
async function assertRefunded(w: World, user: User, action: () => Promise<unknown>) {
  const [before, stateBefore] = [await snapshot(w, user), await w.state()];
  await action();
  assert.deepEqual(await snapshot(w, user), before);
  assert.deepEqual(await w.state(), stateBefore);
  await w.assertSolvent();
}

test('buy: USDT -> FDFI at the buy rate', async () => {
  const { w, user } = await setup();
  const ton = await user.getBalance();
  await w.jettonSend(user, w.usdtMaster, usdt(10), m.swapPayload(fdfi(500)));
  assert.deepEqual(await snapshot(w, user), { usdt: usdt(990), token: fdfi(100_500) });
  const s = await w.state();
  assert.equal(s.reserveUsdt, usdt(510));
  assert.equal(s.reserveToken, fdfi(49_500));
  await w.assertSolvent();
  const spent = ton - (await user.getBalance());
  console.log('buy costs player, TON:', Number(spent) / 1e9);
  assert.ok(spent < toNano('0.1'));
});

test('sell: FDFI -> USDT at the sell rate', async () => {
  const { w, user } = await setup();
  await w.jettonSend(user, w.tokenMaster, fdfi(520), m.swapPayload(usdt(10)));
  assert.deepEqual(await snapshot(w, user), { usdt: usdt(1010), token: fdfi(99_480) });
  await w.assertSolvent();
});

test('payout reaches a player who has never held the token', async () => {
  const { w, bc, user } = await setup();
  const fresh = await bc.treasury('fresh');
  await w.send(user, await w.walletOf(w.usdtMaster, user.address), m.jettonTransfer({
    amount: usdt(5), to: fresh.address, response: user.address, forwardValue: 0n, payload: null,
  }));
  await w.jettonSend(fresh, w.usdtMaster, usdt(5), m.swapPayload(0n));
  assert.equal(await w.balance(w.tokenMaster, fresh.address), fdfi(250));
});

test('there and back never earns the player anything, dust included', async () => {
  const { w, user } = await setup();
  for (const amount of [1n, 3n, 999_999n, usdt(7.123457)]) {
    const before = await snapshot(w, user);
    await w.jettonSend(user, w.usdtMaster, amount, m.swapPayload(0n));
    const got = (await snapshot(w, user)).token - before.token;
    await w.jettonSend(user, w.tokenMaster, got, m.swapPayload(0n));
    const after = await snapshot(w, user);
    assert.ok(after.usdt <= before.usdt && after.token <= before.token + got, `amount ${amount}`);
    if (after.token !== before.token) assert.equal(after.usdt, before.usdt - amount); // sale of dust was refunded
    await w.assertSolvent();
  }
});

test('refund: reserve is not enough', async () => {
  const { w, user } = await setup({ depositUsdt: 0, depositToken: 100 });
  await assertRefunded(w, user, () => w.jettonSend(user, w.usdtMaster, usdt(10), m.swapPayload(0n)));
  await assertRefunded(w, user, () => w.jettonSend(user, w.tokenMaster, fdfi(520), m.swapPayload(0n)));
});

test('limit per swap works in both directions', async () => {
  const { w, user } = await setup();
  await assertRefunded(w, user, () => w.jettonSend(user, w.usdtMaster, usdt(100) + 1n, m.swapPayload(0n)));
  await assertRefunded(w, user, () => w.jettonSend(user, w.tokenMaster, fdfi(5200) + fdfi(1), m.swapPayload(0n)));
  await w.jettonSend(user, w.usdtMaster, usdt(100), m.swapPayload(0n));
  assert.equal((await snapshot(w, user)).usdt, usdt(900));
});

test('refund: rate changed while the player was signing', async () => {
  const { w, user, owner } = await setup();
  await w.send(owner, w.exchange, m.setTerms(fdfi(40), fdfi(60), usdt(100)));
  await assertRefunded(w, user, () => w.jettonSend(user, w.usdtMaster, usdt(10), m.swapPayload(fdfi(500))));
  await assertRefunded(w, user, () => w.jettonSend(user, w.tokenMaster, fdfi(520), m.swapPayload(usdt(10))));
});

test('refund: exchange is paused', async () => {
  const { w, user } = await setup({ unpause: false });
  await assertRefunded(w, user, () => w.jettonSend(user, w.usdtMaster, usdt(10), m.swapPayload(0n)));
});

test('refund: no payload, unknown payloads, deposit from a stranger', async () => {
  const { w, user } = await setup();
  const payloads = [
    null,
    beginCell().endCell(),
    beginCell().storeUint(0, 32).storeStringTail('hello').endCell(),
    beginCell().storeUint(m.PAYLOAD_SWAP, 32).endCell(),
    beginCell().storeUint(m.PAYLOAD_SWAP, 32).storeUint(1, 64).endCell(),
    beginCell().storeUint(0x12345678, 32).storeUint(0, 128).endCell(),
    m.depositPayload(),
  ];
  for (const payload of payloads) {
    await assertRefunded(w, user, () => w.jettonSend(user, w.usdtMaster, usdt(10), payload));
  }
});

test('too large minOut and amounts do not break anything', async () => {
  const { w, user } = await setup();
  await assertRefunded(w, user, () => w.jettonSend(user, w.usdtMaster, usdt(1), m.swapPayload(2n ** 128n - 1n)));
  await assertRefunded(w, user, () => w.jettonSend(user, w.usdtMaster, usdt(1000), m.swapPayload(0n)));
});

test('gas: whatever TON is attached, reserves stay backed; from 0.08 TON the swap goes through', async () => {
  for (const forward of ['0.005', '0.01', '0.02', '0.03', '0.05', '0.079', '0.08', '0.1']) {
    const { w, user } = await setup();
    const before = await snapshot(w, user);
    await w.jettonSend(user, w.usdtMaster, usdt(10), m.swapPayload(0n), { forward: toNano(forward), value: toNano('0.3') });
    await w.assertSolvent();
    const after = await snapshot(w, user);
    const swapped = after.token === before.token + fdfi(500);
    const refunded = after.usdt === before.usdt && after.token === before.token;
    console.log(`forward ${forward}:`, swapped ? 'swapped' : refunded ? 'refunded' : 'jettons kept on contract');
    assert.equal(swapped, Number(forward) >= 0.08);
  }
});
