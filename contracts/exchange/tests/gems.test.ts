// "Gems -> FDFI": the real SQL (PGlite), the real Edge Functions and the owner's payouts on a local blockchain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { Address, toNano } from '@ton/core';
import { Blockchain } from '@ton/sandbox';
import * as o from '../lib/owner.ts';
import * as p from '../lib/payouts.ts';

const ROOT = new URL('../../../supabase/', import.meta.url);
const TOKEN = '1:test';
const KEY = 'k'.repeat(64);
const WALLET = '0:' + 'ab'.repeat(32);

const db = new PGlite();
await db.exec('create role anon; create role authenticated; create role service_role;');
for (const file of ['20261223000000_star_payments.sql', '20261224000000_gem_exchanges.sql']) {
  await db.exec(readFileSync(new URL('migrations/' + file, ROOT), 'utf8'));
}

const env: Record<string, string | undefined> = {
  TELEGRAM_BOT_TOKEN: TOKEN, SUPABASE_URL: 'http://db', SUPABASE_SERVICE_ROLE_KEY: 'service', GEM_PAYOUT_KEY: KEY,
  TELEGRAM_WEBHOOK_SECRET: 'hook', SUPPORT_CONTACT: '@help', OWNER_TELEGRAM_ID: '1',
};
const handlers: ((req: Request) => Promise<Response>)[] = [];
(globalThis as any).Deno = { env: { get: (name: string) => env[name] }, serve: (handler: any) => handlers.push(handler) };
const telegram: { method: string; body: any }[] = [];
globalThis.fetch = (async (url: any, init: any) => {
  const args = JSON.parse(init.body);
  const target = String(url);
  if (target.startsWith('https://api.telegram.org/')) {
    telegram.push({ method: target.split('/').pop()!, body: args });
    return Response.json({ ok: true, result: true });
  }
  const names = Object.keys(args);
  const values = Object.values(args);
  // PostgREST answers with an error status, the function turns it into 502.
  const r: any = await db.query<any>(`select public.${target.split('/').pop()}(${names.map((n, i) => `${n} => $${i + 1}`).join(', ')}) as r`, values).catch(() => null);
  if (!r) return Response.json({}, { status: 409 });
  return Response.json(r.rows[0].r);
}) as typeof fetch;
const load = async (name: string) => {
  const url = new URL(`functions/${name}/index.ts`, ROOT).href;
  await import(url);
  return handlers.pop()!;
};
const player = await load('gem-exchange');
const payouts = await load('gem-payouts');
const store = await load('gem-store');
const webhook = await load('bot-webhook');

const initData = (id: number) => {
  const params: [string, string][] = [['auth_date', String(Math.floor(Date.now() / 1000))], ['user', JSON.stringify({ id })]];
  const secret = createHmac('sha256', 'WebAppData').update(TOKEN).digest();
  const hash = createHmac('sha256', secret).update(params.map(([k, v]) => `${k}=${v}`).sort().join('\n')).digest('hex');
  return new URLSearchParams([...params, ['hash', hash]]).toString();
};
const post = async (handler: any, body: any, headers = {}) => {
  const res = await handler(new Request('http://f', { method: 'POST', body: JSON.stringify(body), headers }));
  return { status: res.status, ...(await res.json()) } as any;
};
const ask = (id: number, body: any) => post(player, { initData: initData(id), ...body });
const info = (id: number) => ask(id, { action: 'info' });
const create = (id: number, gems: number, extra = {}) =>
  ask(id, { action: 'create', requestId: randomUUID(), gems, wallet: WALLET, network: env.GEM_EXCHANGE_NETWORK, ...extra });
const total = async (id: number) => (await post(store, { initData: initData(id), action: 'total' })).paidGems;
const owner = (body: any, key = KEY) => post(payouts, { network: env.GEM_EXCHANGE_NETWORK, ...body }, { 'x-payout-key': key });
let charge = 0;
const pay = async (id: number, gems: number, daysAgo = 30) => {
  const name = `c${++charge}`;
  await db.query('select public.record_star_payment($1, $2, $3, $4, $5)', [name, id, 'pack', gems, gems]);
  await db.query("update public.star_payments set paid_at = now() - make_interval(days => $2) where charge_id = $1", [name, daysAgo]);
  return name;
};
const network = (value: string | undefined, testers = '') => {
  env.GEM_EXCHANGE_NETWORK = value;
  env.GEM_EXCHANGE_TESTERS = testers;
};

test('closed without the setting; testnet is only for testers and without the waiting time', async () => {
  await pay(10, 100, 0);
  network(undefined);
  assert.equal((await info(10)).enabled, false);
  assert.equal((await create(10, 50, { network: 'testnet' })).status, 403);
  network('testnet', '77, 10');
  assert.equal((await info(10)).available, 100);
  assert.equal((await info(11)).enabled, false);
  assert.equal((await post(player, { initData: 'user=%7B%22id%22%3A10%7D&hash=00', action: 'info' })).status, 401);
});

test('only bought gems older than 21 days can be exchanged', async () => {
  network('mainnet');
  await pay(20, 300, 22);
  await pay(20, 110, 3);
  const i = await info(20);
  assert.equal(i.available, 300);
  assert.equal(i.next.gems, 110);
  assert.equal(Math.round((Date.parse(i.next.at) - Date.now()) / 864e5), 18);
  assert.equal((await create(20, 301)).result, 'not_enough');
  assert.equal((await create(21, 50)).result, 'not_enough');
  assert.equal((await create(20, 300)).result, 'ok');
  assert.equal((await info(20)).available, 0);
  assert.equal(await total(20), 110);
});

test('a repeated request creates one order, a second open order is refused', async () => {
  network('mainnet');
  await pay(30, 650);
  const requestId = randomUUID();
  const both = await Promise.all([create(30, 100, { requestId }), create(30, 100, { requestId })]);
  assert.deepEqual(both.map((r) => r.result), ['ok', 'ok']);
  assert.equal(await total(30), 550);
  assert.equal((await create(30, 50)).result, 'open_exists');
  // Another player cannot learn or reuse somebody's request.
  await pay(31, 100);
  assert.notEqual((await create(31, 100, { requestId })).result, 'ok');
});

test('bad input is refused', async () => {
  network('mainnet');
  await pay(35, 650);
  for (const bad of [{ gems: 49 }, { gems: 50.5 }, { gems: '60' }, { gems: -100 }, { wallet: 'EQabc' }, { wallet: '-1:' + 'ab'.repeat(32) }, { network: 'testnet' }, { requestId: 'x' }]) {
    assert.equal((await create(35, 60, bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal(await total(35), 650);
});

test('the owner key is required and only allowed status changes happen', async () => {
  network('mainnet');
  await pay(40, 100);
  await create(40, 100);
  const id = (await info(40)).last.id;
  assert.equal((await owner({ action: 'list' }, 'wrong')).status, 401);
  const finish = async (status: string, attempt: number) => (await owner({ action: 'finish', id, status, attempt, txHash: 'a'.repeat(64) })).ok;
  const claim = async () => (await owner({ action: 'claim', ids: [id], sender: WALLET })).ids;
  assert.equal(await finish('paid', 0), false);
  assert.deepEqual(await claim(), [id]);
  assert.deepEqual(await claim(), []);
  assert.equal(await finish('rejected', 1), false);
  assert.equal(await finish('pending', 1), true);
  // The second menu decided on the first attempt; its late answer must not release the second one.
  assert.deepEqual(await claim(), [id]);
  assert.equal(await finish('pending', 1), false);
  assert.equal(await finish('paid', 1), false);
  assert.deepEqual(await claim(), []);
  assert.equal(await finish('pending', 2), true);
  assert.equal(await finish('rejected', 2), true);
  assert.equal(await finish('pending', 2), false);
  assert.equal(await total(40), 100);
});

test('refunded stars cancel a waiting order, exchanged ones are not refunded', async () => {
  network('mainnet');
  const refund = (id: string) => post(webhook, { message: { chat: { id: 1, type: 'private' }, from: { id: 1 }, text: '/refund ' + id } }, { 'x-telegram-bot-api-secret-token': 'hook' });
  const first = await pay(50, 100);
  await create(50, 100);
  telegram.length = 0;
  await refund(first);
  assert.deepEqual(telegram.map((call) => call.method), ['sendMessage']);
  assert.equal((await info(50)).last.status, 'pending');
  await db.query('select public.mark_star_payment_refunded($1)', [first]);
  assert.deepEqual([(await info(50)).last.status, (await info(50)).last.refunded], ['rejected', true]);
  assert.equal(await total(50), 0);

  const second = await pay(51, 100);
  await create(51, 100);
  const id = (await info(51)).last.id;
  await owner({ action: 'claim', ids: [id], sender: WALLET });

  // Stars taken back by Telegram itself while the order was being sent: it is not queued again.
  await db.query('select public.mark_star_payment_refunded($1)', [second]);
  assert.equal(await total(51), 0);
  // A purchase would only cover the debt, so it is refused before the stars are taken.
  const checkout = async (userId: number) => {
    telegram.length = 0;
    await post(webhook, { pre_checkout_query: { id: 'q', from: { id: userId }, currency: 'XTR', total_amount: 50, invoice_payload: `g1:gems_50:50:50:${userId}` } }, { 'x-telegram-bot-api-secret-token': 'hook' });
    return telegram[0].body.ok;
  };
  assert.equal(await checkout(51), false);
  assert.equal(await checkout(50), true);
  await owner({ action: 'finish', id, status: 'pending', attempt: 1 });
  assert.equal((await info(51)).last.status, 'rejected');
});

test('payouts: paid once, a refused or lost signature goes back to the queue', async () => {
  network('testnet', '60,61,62');
  const bc = await Blockchain.create();
  const who = await bc.treasury('owner');
  const txs: p.ChainTx[] = [];
  let mode: 'ok' | 'lost' | 'answer-lost' = 'ok';
  let clock = Date.now() / 1000;
  const record = (r: any) => {
    for (const tx of r.transactions) {
      const msg = tx.inMessage;
      if (msg?.info.type !== 'internal') continue;
      txs.unshift({
        hash: tx.hash().toString('hex'), lt: Number(tx.lt), utime: Math.floor(clock), success: tx.description.computePhase?.success ?? false,
        in_msg: { raw_body: msg.body.toBoc().toString('hex'), bounced: msg.info.bounced, source: { address: msg.info.src.toRawString() } },
        account: msg.info.dest.toRawString(),
      } as any);
    }
  };
  const chain: p.TokenChain = {
    owner: who.address,
    send: async (args) => { record(await who.send({ ...args, bounce: !args.init })); },
    sendMany: async (messages) => {
      if (mode === 'lost') throw new Error('rejected');
      for (const args of messages) record(await who.send({ ...args, bounce: true }));
      if (mode === 'answer-lost') throw new Error('no answer');
    },
    get: async (address, method, args = []) => (await bc.runGetMethod(address, method, args)).stackReader,
    isDeployed: async (address) => (await bc.getContract(address)).accountState?.type === 'active',
    history: async (account, before) => txs.filter((tx: any) => tx.account === account.toRawString() && (before === undefined || tx.lt < before)).slice(0, 2),
    tonBalance: () => who.getBalance(),
  };
  const server: p.PayoutServer = {
    list: async () => (await owner({ action: 'list' })).orders,
    claim: async (ids, sender) => (await owner({ action: 'claim', ids, sender })).ids,
    finish: async (order, status, txHash) => (await owner({ action: 'finish', id: order.id, attempt: order.attempt, status, txHash })).ok,
  };
  const { tokenMaster } = await o.deployTestTokens(chain);
  const balance = async (address: Address) => {
    const wallet = await o.jettonWallet(chain, tokenMaster, address);
    return (await chain.isDeployed(wallet)) ? (await chain.get(wallet, 'get_wallet_data')).readBigNumber() : 0n;
  };
  const players = [await bc.treasury('p0'), await bc.treasury('p1'), await bc.treasury('p2')];
  for (const [i, who] of players.entries()) {
    await pay(60 + i, 100, 0);
    assert.equal((await create(60 + i, 100, { wallet: who.address.toRawString() })).result, 'ok');
  }
  const pending = async () => (await server.list()).filter((order) => order.status === 'pending');
  const settle = (seconds: number) => p.settle(chain, server, tokenMaster, () => {}, clock + seconds);

  // The answer of the wallet is lost, but the tokens left: never sent again.
  mode = 'answer-lost';
  await assert.rejects(p.payBatch(chain, server, tokenMaster, 9, (await pending()).slice(0, 2)));
  assert.equal((await settle(5)).length, 2);
  // Another wallet of the owner has no such transfers: the orders must stay closed for payment.
  const other = { ...chain, owner: players[0].address };
  assert.equal((await p.settle(other, server, tokenMaster, () => {}, clock + 5000)).length, 2);
  assert.equal((await pending()).length, 1);
  assert.equal((await settle(90)).length, 0);
  assert.equal(await balance(players[0].address), 40_000_000_000n);
  assert.equal((await info(60)).last.status, 'paid');
  assert.equal((await info(60)).last.txHash.length, 64);

  // Not signed: stays claimed while the request could still arrive, then returns to the queue and is paid.
  mode = 'lost';
  const last = await pending();
  assert.equal(last.length, 1);
  await assert.rejects(p.payBatch(chain, server, tokenMaster, 9, last));
  assert.equal((await settle(600)).length, 1);
  assert.equal((await pending()).length, 0);
  // A stranger's message with the same number must not look like a payment.
  const ownerWallet = await o.jettonWallet(chain, tokenMaster, who.address);
  const { jettonTransfer } = await import('../lib/messages.ts');
  record(await players[1].send({ to: ownerWallet, value: toNano('0.1'), body: jettonTransfer({ amount: 1n, to: players[1].address, response: players[1].address, forwardValue: 0n, payload: null, queryId: p.orderQueryId(last[0].id) }) }));
  assert.equal((await settle(1000)).length, 0);
  assert.equal((await pending()).length, 1);
  mode = 'ok';
  await p.payBatch(chain, server, tokenMaster, 9, await pending());
  await settle(90);
  assert.equal(await balance(players[2].address), 40_000_000_000n);
  assert.equal((await server.list()).length, 0);
  await assert.rejects(p.payBatch(chain, server, tokenMaster, 9, last), /уже обработаны/);
  assert.equal(await balance(players[2].address), 40_000_000_000n);

  // A transfer that came back is not a payment.
  const order = { ...last[0], sendingAt: new Date(clock * 1000).toISOString() };
  const bounce = (flag: boolean) => {
    const own = txs.find((tx: any) => tx.account === ownerWallet.toRawString() && tx.success)!;
    const body = Buffer.concat([Buffer.from('ffffffff178d4519', 'hex'), Buffer.from(p.orderQueryId(order.id).toString(16).padStart(16, '0'), 'hex'), Buffer.alloc(16)]);
    return { ...own, in_msg: { raw_body: cell(body), bounced: flag, source: { address: WALLET } } };
  };
  const { beginCell } = await import('@ton/core');
  function cell(data: Buffer) { return beginCell().storeBuffer(data).endCell().toBoc().toString('hex'); }
  const fate = async (extra: p.ChainTx[]) =>
    (await p.traceOrders({ ...chain, history: async (_a, before) => (before === undefined ? [...extra, ...txs.filter((tx: any) => tx.account === ownerWallet.toRawString())] : []) }, ownerWallet, [order], clock + 1000)).get(order.id)!.name;
  // A stranger's message with a body that cannot be parsed must not stop the payouts.
  assert.equal(await fate([{ ...bounce(false), in_msg: { raw_body: 'zz', bounced: false, source: { address: WALLET } } }]), 'paid');
  assert.equal(await fate([bounce(true)]), 'not-sent');
  assert.equal(await fate([bounce(false)]), 'paid');
});
