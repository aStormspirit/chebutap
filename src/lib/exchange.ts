// Client of the exchange contract: reads its state via TonAPI, builds the swap message, finds the outcome.
import './bufferPolyfill';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import { EXCHANGE_ADDRESS, EXCHANGE_CHAIN } from './exchangeConfig';
import { apiBase, getJson, TESTNET_CHAIN } from './walletTokens';

const OP_TRANSFER = 0x0f8a7ea5;
const OP_NOTIFICATION = 0x7362d09c;
const OP_BOUNCED = 0xffffffff;
const PAYLOAD_SWAP = 0x53574150;
const USDT_UNIT = 1_000_000n;
export const USDT_DECIMALS = 6;

/** Attached to a swap; whatever the network does not use comes back to the player. */
export const SWAP_VALUE = toNano('0.2');
const SWAP_FORWARD = toNano('0.12');

export type Direction = 'buy' | 'sell'; // buy: USDT -> FDFI, sell: FDFI -> USDT

export type ExchangeInfo = {
  usdtMaster: string; // raw addresses
  tokenMaster: string;
  usdtWallet: string;
  tokenWallet: string;
  tokenDecimals: number;
};

export type ExchangeState = {
  paused: boolean;
  buyRate: bigint; // token units the player gets for 1 USDT
  sellRate: bigint; // token units the player pays for 1 USDT
  maxUsdt: bigint;
  reserveUsdt: bigint;
  reserveToken: bigint;
};

type StackItem = { type: string; num?: string; cell?: string; slice?: string };

const api = apiBase(EXCHANGE_CHAIN);

async function getMethod(name: string, signal: AbortSignal): Promise<StackItem[]> {
  const result = await getJson<{ success: boolean; stack: StackItem[] }>(
    `${api}/blockchain/accounts/${encodeURIComponent(EXCHANGE_ADDRESS)}/methods/${name}`,
    signal,
  );
  if (!result.success) throw new Error(`${name} failed`);
  return result.stack;
}

function readNumber(item: StackItem | undefined): bigint {
  const text = item?.num;
  if (!text) throw new Error('Unexpected contract answer');
  return text.startsWith('-') ? -BigInt(text.slice(1)) : BigInt(text);
}

function readAddress(item: StackItem | undefined): string {
  const boc = item?.cell ?? item?.slice;
  if (!boc) throw new Error('Exchange is not configured');
  return Cell.fromHex(boc).beginParse().loadAddress().toRawString();
}

export async function fetchExchangeInfo(signal: AbortSignal): Promise<ExchangeInfo> {
  const stack = await getMethod('get_exchange_config', signal);
  const tokenMaster = readAddress(stack[2]);
  const jetton = await getJson<{ metadata: { decimals: string } }>(`${api}/jettons/${encodeURIComponent(tokenMaster)}`, signal);
  return {
    usdtMaster: readAddress(stack[1]),
    tokenMaster,
    usdtWallet: readAddress(stack[3]),
    tokenWallet: readAddress(stack[4]),
    tokenDecimals: Number(jetton.metadata.decimals),
  };
}

export async function fetchExchangeState(signal: AbortSignal): Promise<ExchangeState> {
  const s = await getMethod('get_exchange_state', signal);
  return {
    paused: readNumber(s[0]) !== 0n,
    buyRate: readNumber(s[1]),
    sellRate: readNumber(s[2]),
    maxUsdt: readNumber(s[3]),
    reserveUsdt: readNumber(s[4]),
    reserveToken: readNumber(s[5]),
  };
}

/** Same rounding as in the contract. */
export function quote(state: ExchangeState, direction: Direction, amount: bigint): bigint {
  return direction === 'buy' ? (amount * state.buyRate) / USDT_UNIT : (amount * USDT_UNIT) / state.sellRate;
}

/** "10,5" -> units; null when it is not a valid amount for this token. */
export function parseAmount(text: string, decimals: number): bigint | null {
  const match = /^(\d+)(?:[.,](\d*))?$/.exec(text.replace(/\s/g, ''));
  if (!match || (match[2]?.length ?? 0) > decimals) return null;
  return BigInt(match[1] + (match[2] ?? '').padEnd(decimals, '0'));
}

/** Exact value for the input field, without rounding. */
export function unitsToInput(value: bigint, decimals: number): string {
  const digits = value.toString().padStart(decimals + 1, '0');
  const fraction = digits.slice(-decimals).replace(/0+$/, '');
  return digits.slice(0, -decimals) + (fraction ? `,${fraction}` : '');
}

export function newQueryId(): bigint {
  // 63 bits: never equal to the id the contract reserves for its own withdrawals.
  return crypto.getRandomValues(new BigUint64Array(1))[0] >> 1n;
}

export function buildSwap(params: { owner: string; jettonWallet: string; amount: bigint; minOut: bigint; queryId: bigint }) {
  const payload = beginCell().storeUint(PAYLOAD_SWAP, 32).storeUint(params.minOut, 128).endCell();
  const body = beginCell()
    .storeUint(OP_TRANSFER, 32)
    .storeUint(params.queryId, 64)
    .storeCoins(params.amount)
    .storeAddress(Address.parse(EXCHANGE_ADDRESS))
    .storeAddress(Address.parse(params.owner))
    .storeMaybeRef(null)
    .storeCoins(SWAP_FORWARD)
    .storeMaybeRef(payload)
    .endCell();
  return {
    address: Address.parse(params.jettonWallet).toString({ bounceable: true, testOnly: EXCHANGE_CHAIN === TESTNET_CHAIN }),
    amount: SWAP_VALUE.toString(),
    payload: body.toBoc().toString('base64'),
  };
}

/** Unix time after which the wallet refuses to sign: 5 minutes from now. */
export const swapDeadline = () => Math.floor(Date.now() / 1000) + 300;

export type SwapOutcome = { status: 'done' | 'refunded' | 'failed'; amount: bigint; hash: string };

type ApiMessage = { source?: { address: string }; destination?: { address: string }; raw_body?: string };
type ApiTransaction = { hash: string; in_msg?: ApiMessage; out_msgs: ApiMessage[] };

/** What the contract did with this swap, or null while it has not seen it yet. */
export function readOutcome(
  transactions: ApiTransaction[],
  info: ExchangeInfo,
  swap: { owner: string; direction: Direction; queryId: bigint },
): SwapOutcome | null {
  const [from, to] = swap.direction === 'buy' ? [info.usdtWallet, info.tokenWallet] : [info.tokenWallet, info.usdtWallet];
  const owner = Address.parse(swap.owner);
  for (const tx of transactions) {
    if (tx.in_msg?.source?.address !== from || !tx.in_msg.raw_body) continue;
    const incoming = Cell.fromHex(tx.in_msg.raw_body).beginParse();
    if (incoming.remainingBits < 96 || incoming.loadUint(32) !== OP_NOTIFICATION || incoming.loadUintBig(64) !== swap.queryId) continue;
    incoming.loadCoins();
    if (!incoming.loadAddress().equals(owner)) continue;

    const out = tx.out_msgs[0];
    if (!out?.raw_body) continue;
    const sent = Cell.fromHex(out.raw_body).beginParse();
    sent.skip(96);
    return { status: out.destination?.address === to ? 'done' : 'refunded', amount: sent.loadCoins(), hash: tx.hash };
  }
  return null;
}

/** True when the jetton wallet of the contract refused to pay out this swap. */
export function payoutBounced(
  transactions: ApiTransaction[],
  info: ExchangeInfo,
  swap: { direction: Direction; queryId: bigint },
): boolean {
  const payer = swap.direction === 'buy' ? info.tokenWallet : info.usdtWallet;
  return transactions.some(({ in_msg }) => {
    if (in_msg?.source?.address !== payer || !in_msg.raw_body) return false;
    const body = Cell.fromHex(in_msg.raw_body).beginParse();
    return body.remainingBits >= 128
      && body.loadUint(32) === OP_BOUNCED && body.loadUint(32) === OP_TRANSFER && body.loadUintBig(64) === swap.queryId;
  });
}

/** Polls until the contract has handled the swap; null when it takes too long. */
export async function waitForOutcome(
  info: ExchangeInfo,
  swap: { owner: string; direction: Direction; queryId: bigint },
  signal: AbortSignal,
): Promise<SwapOutcome | null> {
  const url = `${api}/blockchain/accounts/${encodeURIComponent(EXCHANGE_ADDRESS)}/transactions?limit=50`;
  const deadline = Date.now() + 180_000;
  let paid: SwapOutcome | null = null;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 4000));
    signal.throwIfAborted();
    try {
      const { transactions } = await getJson<{ transactions: ApiTransaction[] }>(url, signal);
      const outcome = readOutcome(transactions, info, swap);
      if (outcome?.status !== 'done') {
        if (outcome) return outcome;
      } else if (payoutBounced(transactions, info, swap)) {
        return { ...outcome, status: 'failed' };
      } else if (paid) {
        return outcome;
      } else {
        paid = outcome; // look once more: a refused payout comes back a few seconds later
      }
    } catch (error) {
      if (signal.aborted) throw error; // otherwise a network hiccup or a rate limit: try again
    }
  }
  return paid;
}

export function transactionUrl(hash: string): string {
  return `https://${EXCHANGE_CHAIN === TESTNET_CHAIN ? 'testnet.' : ''}tonviewer.com/transaction/${hash}`;
}
