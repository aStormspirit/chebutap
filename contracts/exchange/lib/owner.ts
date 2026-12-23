// Everything the owner does with the exchange. The caller supplies the way to send and to read,
// so the same code runs with a real wallet (scripts/owner.ts) and in tests.
import { createHash } from 'node:crypto';
import { Address, beginCell, Cell, Dictionary, toNano, type StateInit, type TupleItem, type TupleReader } from '@ton/core';
import { compile } from './compile.ts';
import * as m from './messages.ts';

export type Chain = {
  owner: Address;
  send(args: { to: Address; value: bigint; init?: StateInit; body?: Cell }): Promise<void>;
  get(address: Address, method: string, args?: TupleItem[]): Promise<TupleReader>;
  isDeployed(address: Address): Promise<boolean>;
};

export type Terms = { buyRate: string; sellRate: string; maxUsdt: string }; // human numbers: FDFI per 1 USDT, USDT
export type Deployment = Terms & { usdtMaster: string; tokenMaster: string; tokenDecimals: number; exchange?: string };

export function toUnits(text: string, decimals: number): bigint {
  const match = /^(\d+)(?:[.,](\d+))?$/.exec(text.trim());
  if (!match || (match[2]?.length ?? 0) > decimals) throw new Error(`Неверное число: ${text}`);
  return BigInt(match[1] + (match[2] ?? '').padEnd(decimals, '0'));
}

export function fromUnits(value: bigint, decimals: number): string {
  const digits = value.toString().padStart(decimals + 1, '0');
  return `${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`.replace(/\.?0+$/, '');
}

function jettonContent(meta: Record<string, string>): Cell {
  const dict = Dictionary.empty(Dictionary.Keys.Buffer(32), Dictionary.Values.Cell());
  for (const [key, value] of Object.entries(meta)) {
    dict.set(createHash('sha256').update(key).digest(), beginCell().storeUint(0, 8).storeStringTail(value).endCell());
  }
  return beginCell().storeUint(0, 8).storeDict(dict).endCell();
}

/** Testnet only: two free jettons that play the roles of USDT and FDFI. */
export async function deployTestTokens(chain: Chain): Promise<{ usdtMaster: Address; tokenMaster: Address }> {
  const [minter, wallet] = [await compile('test-jetton/minter.tolk'), await compile('test-jetton/wallet.tolk')];
  const usdt = m.testMinterInit(minter, wallet, chain.owner, jettonContent({ name: 'Test USDT', symbol: 'tUSDT', decimals: '6' }));
  const token = m.testMinterInit(minter, wallet, chain.owner, jettonContent({ name: 'FoodFi Test', symbol: 'tFDFI', decimals: '9' }));
  await chain.send({ to: usdt.address, value: toNano('0.2'), init: usdt.init, body: m.mint(chain.owner, toUnits('10000', 6)) });
  await chain.send({ to: token.address, value: toNano('0.2'), init: token.init, body: m.mint(chain.owner, toUnits('1000000', 9)) });
  return { usdtMaster: usdt.address, tokenMaster: token.address };
}

export function parseTerms(t: Terms, tokenDecimals: number) {
  const terms = {
    buyRate: toUnits(t.buyRate, tokenDecimals),
    sellRate: toUnits(t.sellRate, tokenDecimals),
    maxUsdt: toUnits(t.maxUsdt, m.USDT_DECIMALS),
  };
  if (terms.buyRate <= 0n || terms.sellRate < terms.buyRate) {
    throw new Error('Курс продажи должен быть не меньше курса покупки, иначе запас можно выкачать обменом туда-обратно');
  }
  return terms;
}

export async function deployExchange(chain: Chain, d: Deployment): Promise<Address> {
  const { address, init } = m.exchangeInit(await compile('exchange.tolk'), {
    owner: chain.owner,
    usdtMaster: Address.parse(d.usdtMaster),
    tokenMaster: Address.parse(d.tokenMaster),
    ...parseTerms(d, d.tokenDecimals),
  });
  await chain.send({ to: address, value: toNano('0.3'), init });
  return address;
}

export async function jettonWallet(chain: Chain, master: Address, owner: Address): Promise<Address> {
  const r = await chain.get(master, 'get_wallet_address', [{ type: 'slice', cell: beginCell().storeAddress(owner).endCell() }]);
  return r.readAddress();
}

export async function readConfig(chain: Chain, exchange: Address) {
  const r = await chain.get(exchange, 'get_exchange_config');
  return {
    owner: r.readAddress(), usdtMaster: r.readAddress(), tokenMaster: r.readAddress(),
    usdtWallet: r.readAddressOpt(), tokenWallet: r.readAddressOpt(),
  };
}

export async function readState(chain: Chain, exchange: Address) {
  const r = await chain.get(exchange, 'get_exchange_state');
  return {
    paused: r.readBoolean(), buyRate: r.readBigNumber(), sellRate: r.readBigNumber(), maxUsdt: r.readBigNumber(),
    reserveUsdt: r.readBigNumber(), reserveToken: r.readBigNumber(),
  };
}

/** Asks both masters for the wallets of the exchange and stores them in the contract. Can be done only once. */
export async function linkWallets(chain: Chain, exchange: Address): Promise<void> {
  const config = await readConfig(chain, exchange);
  await chain.send({
    to: exchange,
    value: toNano('0.05'),
    body: m.setWallets(
      await jettonWallet(chain, config.usdtMaster, exchange),
      await jettonWallet(chain, config.tokenMaster, exchange),
    ),
  });
}

/** True when the stored wallets are really the wallets of this exchange. Checked before money goes in. */
export async function walletsAreCorrect(chain: Chain, exchange: Address): Promise<boolean> {
  const c = await readConfig(chain, exchange);
  if (!c.usdtWallet || !c.tokenWallet) return false;
  return c.usdtWallet.equals(await jettonWallet(chain, c.usdtMaster, exchange))
    && c.tokenWallet.equals(await jettonWallet(chain, c.tokenMaster, exchange));
}

export async function deposit(chain: Chain, exchange: Address, isUsdt: boolean, amount: bigint): Promise<void> {
  if (!(await walletsAreCorrect(chain, exchange))) throw new Error('Кошельки токенов не привязаны, пополнять нельзя');
  const c = await readConfig(chain, exchange);
  if (!c.owner.equals(chain.owner)) throw new Error('Пополнить запас может только владелец контракта');
  await chain.send({
    to: await jettonWallet(chain, isUsdt ? c.usdtMaster : c.tokenMaster, chain.owner),
    value: toNano('0.15'),
    body: m.jettonTransfer({ amount, to: exchange, response: chain.owner, forwardValue: toNano('0.05'), payload: m.depositPayload() }),
  });
}

export const changeTerms = (chain: Chain, exchange: Address, t: Terms, tokenDecimals: number) => {
  const { buyRate, sellRate, maxUsdt } = parseTerms(t, tokenDecimals);
  return chain.send({ to: exchange, value: toNano('0.05'), body: m.setTerms(buyRate, sellRate, maxUsdt) });
};

export const pause = (chain: Chain, exchange: Address, paused: boolean) =>
  chain.send({ to: exchange, value: toNano('0.05'), body: m.setPaused(paused) });

/** What really lies on the contract; may be more than the reserve. */
export async function readHoldings(chain: Chain, exchange: Address) {
  const c = await readConfig(chain, exchange);
  const balance = async (wallet: Address | null) => {
    // The wallet appears with the first transfer. Network errors must not look like an empty balance.
    if (!wallet || !(await chain.isDeployed(wallet))) return 0n;
    return (await chain.get(wallet, 'get_wallet_data')).readBigNumber();
  };
  return { usdt: await balance(c.usdtWallet), token: await balance(c.tokenWallet) };
}

export async function withdraw(chain: Chain, exchange: Address, isUsdt: boolean, amount: bigint): Promise<void> {
  const [state, holdings] = [await readState(chain, exchange), await readHoldings(chain, exchange)];
  if (amount > (isUsdt ? holdings.usdt : holdings.token)) throw new Error('На контракте нет столько токенов');
  if (!state.paused && amount > (isUsdt ? state.reserveUsdt : state.reserveToken)) {
    throw new Error('Больше запаса можно вывести только на паузе: поставьте паузу и подождите минуту');
  }
  await chain.send({ to: exchange, value: toNano('0.15'), body: m.withdraw(isUsdt, amount, chain.owner) });
}
