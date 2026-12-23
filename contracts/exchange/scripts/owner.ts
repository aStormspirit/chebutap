// Owner menu: npm run owner:testnet
// Transactions are signed in the owner's wallet via TON Connect; no keys are stored here.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { Address, beginCell, storeStateInit } from '@ton/core';
import { createNetworkProvider, type UIProvider } from '@ton/blueprint';
import * as o from '../lib/owner.ts';
import * as p from '../lib/payouts.ts';

const require = createRequire(import.meta.url);
const { InquirerUIProvider } = require('@ton/blueprint/dist/ui/InquirerUIProvider.js');

// Blueprint ships an old TON Connect SDK with an outdated wallet list: take the current official one.
const { TonConnect } = createRequire(require.resolve('@ton/blueprint'))('@tonconnect/sdk');
TonConnect.prototype.getWallets = async () => {
  const response = await fetch('https://config.ton.org/wallets-v2.json', { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`Не удалось загрузить список кошельков: ${response.status}`);
  const wallets = (await response.json()) as any[];
  return wallets.flatMap((w) => {
    const bridge = w.bridge.find((b: any) => b.type === 'sse');
    if (!bridge || !w.universal_url) return [];
    return [{
      name: w.name, appName: w.app_name, imageUrl: w.image, aboutUrl: w.about_url, platforms: w.platforms,
      universalLink: w.universal_url, bridgeUrl: bridge.url,
    }];
  });
};

const mainnet = process.argv.includes('--mainnet');
if (mainnet === process.argv.includes('--testnet')) {
  console.error('Укажите сеть: --testnet или --mainnet');
  process.exit(1);
}
const network = mainnet ? 'mainnet' : 'testnet';
const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'deployments', `${network}.json`);
const load = (): o.Deployment | null => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null);
const save = (d: o.Deployment) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(d, null, 2) + '\n');
};

const ui: UIProvider = new InquirerUIProvider();
const provider = await createNetworkProvider(ui, { _: [], [`--${network}`]: true, '--tonconnect': true, '--tonviewer': true } as any);
const owner = provider.sender().address;
if (!owner) throw new Error('Кошелёк не подключён');

// Blueprint neither checks the network of the wallet nor puts it into the request, so we do both.
const { connector } = (provider.sender() as any).provider;
const chainId = mainnet ? '-239' : '-3';
if (connector.wallet.account.chain !== chainId) {
  await connector.disconnect();
  console.error(`Кошелёк подключён не к той сети. Переключите его на ${network} и запустите меню ещё раз.`);
  process.exit(1);
}

// The public node allows about one request per second.
async function retry<T>(read: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await read();
    } catch (error) {
      const status = (error as any)?.response?.status ?? (error as any)?.status;
      if (i >= 5 || (status !== 429 && !/\b429\b/.test(String(error)))) throw error;
      await new Promise((done) => setTimeout(done, 1500));
    }
  }
}

type Message = Parameters<o.Chain['send']>[0];
const sendMany = async (messages: Message[]) => {
  ui.write('Подтвердите транзакцию в кошельке…');
  await connector.sendTransaction({
    validUntil: Math.floor(Date.now() / 1000) + p.SIGN_SECONDS,
    network: chainId,
    from: owner.toRawString(),
    messages: messages.map((args) => ({
      address: args.to.toString({ bounceable: !args.init, testOnly: !mainnet }),
      amount: args.value.toString(),
      payload: args.body?.toBoc().toString('base64'),
      stateInit: args.init && beginCell().store(storeStateInit(args.init)).endCell().toBoc().toString('base64'),
    })),
  });
  ui.write('Отправлено. Ждём сеть 20 секунд…');
  await new Promise((done) => setTimeout(done, 20_000));
};

const chain: p.TokenChain = {
  owner,
  send: (args) => sendMany([args]),
  sendMany,
  history: p.tonApiHistory(mainnet ? 'https://tonapi.io/v2' : 'https://testnet.tonapi.io/v2'),
  tonBalance: () => retry(async () => (await provider.provider(owner).getState()).balance),
  get: (address, method, args = []) => retry(async () => (await provider.provider(address).get(method, args)).stack),
  isDeployed: (address) => retry(() => provider.isContractDeployed(address)),
};

const show = (a: Address) => a.toString({ testOnly: !mainnet });
const exchange = (d: o.Deployment | null): Address => {
  if (!d?.exchange) throw new Error('Сначала разверните контракт');
  return Address.parse(d.exchange);
};
const askTerms = async (): Promise<o.Terms> => ({
  buyRate: await ui.input('Покупка: сколько FDFI игрок получает за 1 USDT (например 50)'),
  sellRate: await ui.input('Продажа: сколько FDFI игрок отдаёт за 1 USDT (например 52)'),
  maxUsdt: await ui.input('Лимит одного обмена, USDT (например 100)'),
});
const askToken = async () => (await ui.choose('Какой токен?', ['FDFI', 'USDT'], (x) => x)) === 'USDT';

const PAYOUT_URL = 'https://zpcwafdgezfuqdurtodt.supabase.co/functions/v1/gem-payouts';
const payoutKeyFile = join(dirname(file), '..', 'temp', 'payout-key');
const payouts = () => {
  if (!existsSync(payoutKeyFile)) throw new Error('Нет ключа выплат. Запустите supabase\\setup-gem-exchange.ps1');
  return p.payoutServer(PAYOUT_URL, readFileSync(payoutKeyFile, 'utf8').trim(), network);
};
const describe = (order: p.Order, decimals: number) =>
  `№${order.id}: ${order.gems} алмазов → ${o.fromUnits(BigInt(order.tokenUnits), decimals)} FDFI, игрок ${order.telegramId}, ${show(Address.parse(order.wallet))}`;
const payoutSetup = () => {
  const d = load();
  if (!d) throw new Error(`Нет файла ${file} с адресами токенов`);
  return { server: payouts(), master: Address.parse(d.tokenMaster), decimals: d.tokenDecimals };
};

const actions: Record<string, () => Promise<void>> = {
  'Выплатить заявки за алмазы': async () => {
    const { server, master, decimals } = payoutSetup();
    const said = new Set<string>();
    const log = (text: string) => {
      if (!said.has(text)) ui.write(text);
      said.add(text);
    };
    let open = await p.settle(chain, server, master, log);
    if (open.length > 0) {
      ui.write(`Ещё проверяются в сети: ${open.map((order) => `№${order.id}`).join(', ')}. Они закроются при следующем запуске этого пункта.`);
    }
    const pending = (await server.list()).filter((order) => order.status === 'pending');
    if (pending.length === 0) return ui.write('Новых заявок нет');
    const batch = pending.slice(0, p.BATCH);
    ui.write([`Заявок в очереди: ${pending.length}. Сейчас к выплате:`, ...batch.map((order) => describe(order, decimals))].join('\n'));
    if (!(await ui.prompt('Отправить эти токены?'))) return;
    ui.write('Если передумаете и отклоните подпись в кошельке, заявки вернутся в очередь через 15 минут.');
    await p.payBatch(chain, server, master, decimals, batch);
    ui.write('Проверяем выплаты в сети, это около минуты…');
    for (let i = 0; i < 6; i++) {
      open = await p.settle(chain, server, master, log);
      if (!open.some((order) => batch.some((sent) => sent.id === order.id))) return;
      await new Promise((done) => setTimeout(done, 15_000));
    }
    ui.write('Сеть ещё не подтвердила часть выплат. Запустите этот пункт через 15 минут, второй раз токены не уйдут.');
  },
  'Отклонить заявку за алмазы': async () => {
    const { server, decimals } = payoutSetup();
    const pending = (await server.list()).filter((order) => order.status === 'pending');
    if (pending.length === 0) return ui.write('Новых заявок нет');
    const order = await ui.choose('Какую?', pending, (item) => describe(item, decimals));
    if (!(await ui.prompt(`Отклонить №${order.id} и вернуть игроку ${order.gems} алмазов?`))) return;
    ui.write((await server.finish(order, 'rejected')) ? 'Отклонена, алмазы вернутся игроку' : 'Заявка уже обработана');
  },
  'Показать состояние': async () => {
    const d = load();
    const address = exchange(d);
    const s = await o.readState(chain, address);
    const units = d!.tokenDecimals;
    const holdings = await o.readHoldings(chain, address);
    ui.write([
      `Контракт: ${show(address)}`,
      `Состояние: ${s.paused ? 'на паузе' : 'открыт'}`,
      `Кошельки токенов: ${(await o.walletsAreCorrect(chain, address)) ? 'привязаны верно' : 'НЕ ПРИВЯЗАНЫ'}`,
      `Покупка: 1 USDT = ${o.fromUnits(s.buyRate, units)} FDFI; продажа: ${o.fromUnits(s.sellRate, units)} FDFI = 1 USDT`,
      `Лимит обмена: ${o.fromUnits(s.maxUsdt, 6)} USDT`,
      `Запас: ${o.fromUnits(s.reserveToken, units)} FDFI, ${o.fromUnits(s.reserveUsdt, 6)} USDT`,
      `Всего на контракте: ${o.fromUnits(holdings.token, units)} FDFI, ${o.fromUnits(holdings.usdt, 6)} USDT`,
    ].join('\n'));
  },
  ...(mainnet ? {} : {
    '1. Создать тестовые токены': async () => {
      const t = await o.deployTestTokens(chain);
      save({
        usdtMaster: show(t.usdtMaster), tokenMaster: show(t.tokenMaster), tokenDecimals: 9,
        buyRate: '50', sellRate: '52', maxUsdt: '100',
      });
    },
  }),
  '2. Развернуть контракт обмена': async () => {
    const d = load();
    if (!d) throw new Error(`Нет файла ${file} с адресами токенов`);
    if (d.exchange && !(await ui.prompt(`Контракт уже есть: ${d.exchange}. Развернуть ещё один?`))) return;
    const terms = await askTerms();
    const next = { ...d, ...terms };
    save({ ...next, exchange: show(await o.deployExchange(chain, next)) });
    ui.write(`Адрес контракта: ${load()!.exchange}`);
  },
  '3. Привязать кошельки токенов': () => o.linkWallets(chain, exchange(load())),
  '4. Пополнить запас': async () => {
    const d = load();
    const isUsdt = await askToken();
    await o.deposit(chain, exchange(d), isUsdt, o.toUnits(await ui.input('Сколько?'), isUsdt ? 6 : d!.tokenDecimals));
  },
  '5. Открыть обмен': () => o.pause(chain, exchange(load()), false),
  'Поставить на паузу': () => o.pause(chain, exchange(load()), true),
  'Изменить курс и лимит': async () => {
    const d = load();
    const terms = await askTerms();
    await o.changeTerms(chain, exchange(d), terms, d!.tokenDecimals);
    save({ ...d!, ...terms });
  },
  'Вывести токены на свой кошелёк': async () => {
    const d = load();
    const isUsdt = await askToken();
    await o.withdraw(chain, exchange(d), isUsdt, o.toUnits(await ui.input('Сколько?'), isUsdt ? 6 : d!.tokenDecimals));
  },
};

if (mainnet && (await ui.input('Это основная сеть и настоящие деньги. Введите MAINNET, чтобы продолжить')) !== 'MAINNET') process.exit(1);

for (;;) {
  const action = await ui.choose('Что сделать?', [...Object.keys(actions), 'Выход'], (x) => x);
  if (action === 'Выход') process.exit(0);
  try {
    await actions[action]();
  } catch (error) {
    ui.write(`Ошибка: ${error instanceof Error ? error.message : String(error)}`);
  }
}
