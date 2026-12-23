// Message and state builders for src/exchange.tolk and src/test-jetton.
import { Address, beginCell, Cell, contractAddress, toNano, type StateInit } from '@ton/core';

export const USDT_DECIMALS = 6;
export const UNTRACKED_QUERY_ID = 0xffffffffffffffffn;
export const PAYLOAD_SWAP = 0x53574150;
export const PAYLOAD_DEPOSIT = 0x4445504f;

export type ExchangeConfig = {
  owner: Address;
  usdtMaster: Address;
  tokenMaster: Address;
  buyRate: bigint;
  sellRate: bigint;
  maxUsdt: bigint;
};

// The contract always starts on pause: first set the wallets, then deposit, then unpause.
export function exchangeInit(code: Cell, c: ExchangeConfig): { address: Address; init: StateInit } {
  const data = beginCell()
    .storeAddress(c.owner)
    .storeBit(true)
    .storeUint(c.buyRate, 128)
    .storeUint(c.sellRate, 128)
    .storeCoins(c.maxUsdt)
    .storeCoins(0)
    .storeCoins(0)
    .storeRef(beginCell().storeAddress(c.usdtMaster).storeAddress(c.tokenMaster))
    .storeMaybeRef(null)
    .endCell();
  const init = { code, data };
  return { address: contractAddress(0, init), init };
}

const op = (code: number, queryId: bigint | number = 0) => beginCell().storeUint(code, 32).storeUint(queryId, 64);

export const setWallets = (usdt: Address, token: Address) =>
  op(0x45580001).storeAddress(usdt).storeAddress(token).endCell();

export const setTerms = (buyRate: bigint, sellRate: bigint, maxUsdt: bigint) =>
  op(0x45580002).storeUint(buyRate, 128).storeUint(sellRate, 128).storeCoins(maxUsdt).endCell();

export const setPaused = (paused: boolean) => op(0x45580003).storeBit(paused).endCell();

export const withdraw = (isUsdt: boolean, amount: bigint, to: Address, queryId: bigint = 0n) =>
  op(0x45580004, queryId).storeBit(isUsdt).storeCoins(amount).storeAddress(to).endCell();

export const withdrawGrams = (amount: bigint, to: Address) =>
  op(0x45580005).storeCoins(amount).storeAddress(to).endCell();

export const swapPayload = (minOut: bigint) =>
  beginCell().storeUint(PAYLOAD_SWAP, 32).storeUint(minOut, 128).endCell();

export const depositPayload = () => beginCell().storeUint(PAYLOAD_DEPOSIT, 32).endCell();

export function jettonTransfer(p: {
  amount: bigint;
  to: Address;
  response: Address;
  forwardValue: bigint;
  payload: Cell | null;
  queryId?: bigint;
}) {
  return op(0x0f8a7ea5, p.queryId ?? 0n)
    .storeCoins(p.amount)
    .storeAddress(p.to)
    .storeAddress(p.response)
    .storeMaybeRef(null)
    .storeCoins(p.forwardValue)
    .storeMaybeRef(p.payload)
    .endCell();
}

export function testMinterInit(minterCode: Cell, walletCode: Cell, admin: Address, content: Cell) {
  const data = beginCell().storeCoins(0).storeAddress(admin).storeRef(content).storeRef(walletCode).endCell();
  const init = { code: minterCode, data };
  return { address: contractAddress(0, init), init };
}

export const mint = (to: Address, amount: bigint) => op(0x642b7d07).storeAddress(to).storeCoins(amount).endCell();

export const SWAP_VALUE = toNano('0.2');
export const SWAP_FORWARD = toNano('0.12');
