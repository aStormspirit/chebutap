import { Address, beginCell, Cell, internal, toNano } from '@ton/core';
import { Blockchain, type SandboxContract, type TreasuryContract } from '@ton/sandbox';
import { compile } from '../lib/compile.ts';
import * as m from '../lib/messages.ts';

export const usdt = (n: number) => BigInt(Math.round(n * 1e6));
export const fdfi = (n: number) => BigInt(Math.round(n * 1e9));
export type User = SandboxContract<TreasuryContract>;

export const codes = {
  exchange: await compile('exchange.tolk'),
  wallet: await compile('test-jetton/wallet.tolk'),
  minter: await compile('test-jetton/minter.tolk'),
};

export class World {
  exchange!: Address;
  wallets = new Map<string, Address>();
  constructor(
    readonly bc: Blockchain,
    readonly owner: User,
    readonly usdtMaster: Address,
    readonly tokenMaster: Address,
  ) {}

  send(from: User, to: Address, body: Cell | undefined, value = toNano('0.1')) {
    return from.send({ to, value, body, bounce: true });
  }

  async walletOf(master: Address, owner: Address): Promise<Address> {
    const key = `${master}:${owner}`;
    let known = this.wallets.get(key);
    if (!known) {
      const r = await this.bc.runGetMethod(master, 'get_wallet_address', [
        { type: 'slice', cell: beginCell().storeAddress(owner).endCell() },
      ]);
      known = r.stackReader.readAddress();
      this.wallets.set(key, known);
    }
    return known;
  }

  async balance(master: Address, owner: Address): Promise<bigint> {
    const address = await this.walletOf(master, owner);
    if ((await this.bc.getContract(address)).accountState?.type !== 'active') return 0n;
    return (await this.bc.runGetMethod(address, 'get_wallet_data')).stackReader.readBigNumber();
  }

  async state() {
    const s = (await this.bc.runGetMethod(this.exchange, 'get_exchange_state')).stackReader;
    return {
      paused: s.readBoolean(),
      buyRate: s.readBigNumber(),
      sellRate: s.readBigNumber(),
      maxUsdt: s.readBigNumber(),
      reserveUsdt: s.readBigNumber(),
      reserveToken: s.readBigNumber(),
    };
  }

  async deployExchange() {
    const { address, init } = m.exchangeInit(codes.exchange, {
      owner: this.owner.address,
      usdtMaster: this.usdtMaster,
      tokenMaster: this.tokenMaster,
      buyRate: fdfi(50),
      sellRate: fdfi(52),
      maxUsdt: usdt(100),
    });
    this.exchange = address;
    return this.owner.send({ to: address, value: toNano('0.2'), init });
  }

  async configure() {
    await this.send(
      this.owner,
      this.exchange,
      m.setWallets(
        await this.walletOf(this.usdtMaster, this.exchange),
        await this.walletOf(this.tokenMaster, this.exchange),
      ),
    );
  }

  async jettonSend(from: User, master: Address, amount: bigint, payload: Cell | null, opts: { value?: bigint; forward?: bigint; queryId?: bigint } = {}) {
    return this.send(
      from,
      await this.walletOf(master, from.address),
      m.jettonTransfer({
        amount,
        to: this.exchange,
        response: from.address,
        forwardValue: opts.forward ?? m.SWAP_FORWARD,
        payload,
        queryId: opts.queryId,
      }),
      opts.value ?? m.SWAP_VALUE,
    );
  }

  /** Reserves must never promise more than the contract really holds. */
  async assertSolvent() {
    const s = await this.state();
    const [u, t] = [await this.balance(this.usdtMaster, this.exchange), await this.balance(this.tokenMaster, this.exchange)];
    if (s.reserveUsdt > u || s.reserveToken > t) throw new Error(`insolvent: ${s.reserveUsdt}>${u} or ${s.reserveToken}>${t}`);
  }
}

export async function setup(opts: { depositUsdt?: number; depositToken?: number; unpause?: boolean } = {}) {
  const bc = await Blockchain.create();
  const owner = await bc.treasury('owner');
  const user = await bc.treasury('user');
  const content = (name: string) => beginCell().storeUint(1, 8).storeStringTail(name).endCell();
  const u = m.testMinterInit(codes.minter, codes.wallet, owner.address, content('usdt'));
  const t = m.testMinterInit(codes.minter, codes.wallet, owner.address, content('fdfi'));
  const w = new World(bc, owner, u.address, t.address);
  for (const minter of [u, t]) await owner.send({ to: minter.address, value: toNano('0.1'), init: minter.init });
  for (const who of [owner, user]) {
    await w.send(owner, u.address, m.mint(who.address, usdt(1000)), toNano('0.2'));
    await w.send(owner, t.address, m.mint(who.address, fdfi(100_000)), toNano('0.2'));
  }
  await w.deployExchange();
  await w.configure();
  const { depositUsdt = 500, depositToken = 50_000, unpause = true } = opts;
  if (depositUsdt) await w.jettonSend(owner, u.address, usdt(depositUsdt), m.depositPayload());
  if (depositToken) await w.jettonSend(owner, t.address, fdfi(depositToken), m.depositPayload());
  if (unpause) await w.send(owner, w.exchange, m.setPaused(false));
  return { bc, owner, user, w };
}

export { internal };
