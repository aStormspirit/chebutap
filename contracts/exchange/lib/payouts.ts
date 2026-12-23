// Payouts of "gems -> FDFI" orders from the owner's own wallet.
// An order is never sent twice: it is claimed on the server before signing, its jetton transfer carries a query id
// made of the order id, and the order is closed or released only after the transfer is looked up on the chain.
import { Address, Cell, toNano } from '@ton/core';
import * as m from './messages.ts';
import { fromUnits, jettonWallet, type Chain } from './owner.ts';

export type Order = {
  id: number; telegramId: number; gems: number; tokenUnits: string; wallet: string;
  status: 'pending' | 'sending'; createdAt: string; sendingAt: string | null;
  /** Jetton wallet the tokens were sent from, and the number of the payout attempt. */
  sender: string | null; attempt: number;
};

export type PayoutServer = {
  list(): Promise<Order[]>;
  claim(ids: number[], sender: string): Promise<number[]>;
  /** False when the order has changed since it was listed. */
  finish(order: Order, status: 'paid' | 'pending' | 'rejected', txHash?: string): Promise<boolean>;
};

/** The part of a TonAPI transaction we need. */
export type ChainTx = {
  hash: string; lt: number; utime: number; success: boolean; in_msg?: { raw_body?: string; bounced?: boolean; source?: { address: string } };
};

export type TokenChain = Chain & {
  sendMany(messages: { to: Address; value: bigint; body: Cell }[]): Promise<void>;
  /** Transactions of the account, newest first, older than `beforeLt`. Must fail when the indexer lags behind. */
  history(account: Address, beforeLt?: number): Promise<ChainTx[]>;
  tonBalance(): Promise<bigint>;
};

/** Every wallet version can sign this many messages at once. */
export const BATCH = 4;
/** The wallet contract refuses a signed request after this time. */
export const SIGN_SECONDS = 300;
/** Not found on the chain this long after claiming: the request has expired and can never arrive. */
const EXPIRED_SECONDS = SIGN_SECONDS + 600;
/** A bounce comes back within seconds; wait this long before calling a transfer final. */
const FINAL_SECONDS = 60;
const TRANSFER_VALUE = toNano('0.1');
const TRANSFER = 0x0f8a7ea5;
const INTERNAL_TRANSFER = 0x178d4519;
const BOUNCED = 0xffffffff;
const QUERY_PREFIX = 0x46444649n; // "FDFI"

const CHANGED = 'уже изменена в другом меню';

export const orderQueryId = (id: number) => (QUERY_PREFIX << 32n) | BigInt(id);

function readTransfer(tx: ChainTx): { bounced: boolean; queryId: bigint } | null {
  if (!tx.in_msg?.raw_body) return null;
  const s = Cell.fromHex(tx.in_msg.raw_body).beginParse();
  if (s.remainingBits < 96) return null;
  let op = s.loadUint(32);
  const bounced = op === BOUNCED;
  // A body that only looks like a bounce must not pass for returned tokens: that would pay an order twice.
  if (bounced !== Boolean(tx.in_msg.bounced)) return null;
  if (bounced) {
    if (s.remainingBits < 96) return null;
    op = s.loadUint(32);
  }
  if (op !== (bounced ? INTERNAL_TRANSFER : TRANSFER)) return null;
  return { bounced, queryId: s.loadUintBig(64) };
}

export type Fate = { name: 'paid'; txHash: string } | { name: 'not-sent' } | { name: 'unknown' };

/** What happened to the claimed orders, by the transactions of the owner's jetton wallet. */
export async function traceOrders(chain: TokenChain, tokenWallet: Address, orders: Order[], now = Date.now() / 1000): Promise<Map<number, Fate>> {
  // Clocks of the server and of the chain may differ a little.
  const since = Math.min(...orders.map((order) => Date.parse(order.sendingAt!) / 1000)) - 120;
  const found: ChainTx[] = [];
  for (let before: number | undefined; ;) {
    const page = await chain.history(tokenWallet, before);
    found.push(...page.filter((tx) => tx.utime >= since));
    if (page.length === 0 || page[page.length - 1].utime < since) break;
    before = page[page.length - 1].lt;
  }
  return new Map(orders.map((order): [number, Fate] => {
    const mine = found.flatMap((tx) => {
      // Only the owner's own requests and returns to this wallet count. Anybody can send it any other message,
      // even one that cannot be parsed, so the sender is checked first.
      const fromOwner = tx.in_msg?.source !== undefined && Address.parse(tx.in_msg.source.address).equals(chain.owner);
      if (!tx.success || !(tx.in_msg?.bounced || fromOwner)) return [];
      const transfer = readTransfer(tx);
      return transfer?.queryId === orderQueryId(order.id) ? [{ ...transfer, tx }] : [];
    });
    const sent = mine.filter((item) => !item.bounced);
    const returned = mine.filter((item) => item.bounced);
    if (sent.length > returned.length) {
      const last = sent[0].tx;
      return [order.id, now - last.utime >= FINAL_SECONDS ? { name: 'paid', txHash: last.hash } : { name: 'unknown' }];
    }
    // Refused, returned, or never signed. A request that is still valid may yet arrive, so wait until it expires.
    const expired = now - Date.parse(order.sendingAt!) / 1000 >= EXPIRED_SECONDS;
    return [order.id, expired ? { name: 'not-sent' } : { name: 'unknown' }];
  }));
}

/** Closes the claimed orders whose fate is known. Returns the ones still in question. */
export async function settle(chain: TokenChain, server: PayoutServer, tokenMaster: Address, log: (text: string) => void, now?: number): Promise<Order[]> {
  const sending = (await server.list()).filter((order) => order.status === 'sending');
  if (sending.length === 0) return [];
  const wallet = await jettonWallet(chain, tokenMaster, chain.owner);
  // The history of another wallet says nothing about these orders: releasing them would pay twice.
  const [own, foreign] = [sending.filter((order) => order.sender === wallet.toRawString()), sending.filter((order) => order.sender !== wallet.toRawString())];
  for (const order of foreign) {
    log(`Заявка ${order.id}: отправлена с другого кошелька. Подключите его, чтобы проверить выплату`);
  }
  if (own.length === 0) return foreign;
  const fates = await traceOrders(chain, wallet, own, now);
  const open = [...foreign];
  for (const order of own) {
    const fate = fates.get(order.id)!;
    if (fate.name === 'unknown') {
      open.push(order);
    } else if (fate.name === 'paid') {
      const done = await server.finish(order, 'paid', fate.txHash);
      log(`Заявка ${order.id}: ${done ? 'выплачена' : CHANGED}`);
    } else {
      const done = await server.finish(order, 'pending');
      log(`Заявка ${order.id}: ${done ? 'токены не ушли, выплата снята' : CHANGED}`);
    }
  }
  return open;
}

/** Sends one batch of pending orders. The outcome is found out later by `settle`. */
export async function payBatch(chain: TokenChain, server: PayoutServer, tokenMaster: Address, tokenDecimals: number, orders: Order[]): Promise<number> {
  if (orders.length === 0 || orders.length > BATCH) throw new Error('Неверное число заявок');
  const wallet = await jettonWallet(chain, tokenMaster, chain.owner);
  const balance = (await chain.isDeployed(wallet)) ? (await chain.get(wallet, 'get_wallet_data')).readBigNumber() : 0n;
  const total = orders.reduce((sum, order) => sum + BigInt(order.tokenUnits), 0n);
  if (balance < total) {
    throw new Error(`На кошельке ${fromUnits(balance, tokenDecimals)} FDFI, а нужно ${fromUnits(total, tokenDecimals)}`);
  }
  if ((await chain.tonBalance()) < TRANSFER_VALUE * BigInt(orders.length) + toNano('0.05')) {
    throw new Error('Мало TON для комиссии: нужно по 0,1 на каждую заявку, остаток вернётся');
  }
  const claimed = new Set(await server.claim(orders.map((order) => order.id), wallet.toRawString()));
  const taken = orders.filter((order) => claimed.has(order.id));
  if (taken.length === 0) throw new Error('Заявки уже обработаны или отменены');
  await chain.sendMany(taken.map((order) => ({
    to: wallet,
    value: TRANSFER_VALUE,
    body: m.jettonTransfer({
      amount: BigInt(order.tokenUnits), to: Address.parse(order.wallet), response: chain.owner,
      forwardValue: 1n, payload: null, queryId: orderQueryId(order.id),
    }),
  })));
  return taken.length;
}

export function payoutServer(url: string, key: string, network: string): PayoutServer {
  const call = async (body: Record<string, unknown>) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-payout-key': key },
      body: JSON.stringify({ network, ...body }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`Сервер заявок ответил ${response.status}`);
    return response.json() as Promise<any>;
  };
  return {
    list: async () => (await call({ action: 'list' })).orders,
    claim: async (ids, sender) => (await call({ action: 'claim', ids, sender })).ids,
    finish: async (order, status, txHash) =>
      (await call({ action: 'finish', id: order.id, attempt: order.attempt, status, txHash })).ok,
  };
}

/** Reads the history of an account from TonAPI. */
export function tonApiHistory(base: string): TokenChain['history'] {
  const get = async (path: string): Promise<any> => {
    for (let i = 0; ; i++) {
      const response = await fetch(base + path, { signal: AbortSignal.timeout(20_000) });
      if (response.ok) return response.json();
      if (response.status !== 429 || i >= 5) throw new Error(`TonAPI ${response.status}`);
      await new Promise((done) => setTimeout(done, 1500));
    }
  };
  return async (account, beforeLt) => {
    if (beforeLt === undefined) {
      const head = await get('/blockchain/masterchain-head');
      if (Date.now() / 1000 - head.gen_utime > 120) throw new Error('TonAPI отстаёт от сети, повторите позже');
    }
    const before = beforeLt === undefined ? '' : `&before_lt=${beforeLt}`;
    return (await get(`/blockchain/accounts/${account.toRawString()}/transactions?limit=100${before}`)).transactions;
  };
}
