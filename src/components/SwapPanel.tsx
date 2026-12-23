import { useCallback, useEffect, useRef, useState } from 'react';
import { CHAIN, UserRejectsError, useTonConnectUI } from '@tonconnect/ui-react';
import { WebApp } from '../lib/telegram';
import { formatUnits, type WalletToken } from '../lib/walletTokens';
import { EXCHANGE_CHAIN } from '../lib/exchangeConfig';
import {
  buildSwap, fetchExchangeInfo, fetchExchangeState, newQueryId, parseAmount, quote, SWAP_VALUE, swapDeadline, transactionUrl,
  unitsToInput, USDT_DECIMALS, waitForOutcome,
  type Direction, type ExchangeInfo, type ExchangeState, type SwapOutcome,
} from '../lib/exchange';
import { sendWalletTransaction } from '../lib/sendWalletTransaction';

type Props = {
  owner: string;
  tokens: WalletToken[];
  onBack: () => void;
  onRefresh: () => void;
};

type Stage =
  | { name: 'form'; error?: string }
  | { name: 'signing' }
  | { name: 'waiting' }
  | { name: 'slow' }
  | { name: 'left' }
  | { name: 'result'; outcome: SwapOutcome; direction: Direction; paid: bigint };

const TOKEN_SYMBOL = 'FDFI';

function CoinLabel({ usdt }: { usdt: boolean }) {
  return (
    <span className="swap-coin">
      <span className={`wallet-token__icon ${usdt ? 'swap-coin--usdt' : 'swap-coin--token'}`} aria-hidden>{usdt ? '₮' : 'F'}</span>
      {usdt ? 'USDT' : TOKEN_SYMBOL}
    </span>
  );
}

export default function SwapPanel({ owner, tokens, onBack, onRefresh }: Props) {
  const [tonConnectUI] = useTonConnectUI();
  const [info, setInfo] = useState<ExchangeInfo | null>(null);
  const [state, setState] = useState<ExchangeState | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [direction, setDirection] = useState<Direction>('buy');
  const [text, setText] = useState('');
  const [stage, setStage] = useState<Stage>({ name: 'form' });
  const running = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([fetchExchangeInfo(controller.signal), fetchExchangeState(controller.signal)])
      .then(([nextInfo, nextState]) => {
        setInfo(nextInfo);
        setState(nextState);
        setFailed(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [attempt]);

  useEffect(() => () => running.current?.abort(), []);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);

  const header = (
    <div className="wallet-tab__head">
      <button type="button" className="wallet-refresh" onClick={onBack}>‹ Назад</button>
      <strong className="swap-title">Обмен</strong>
      <span className="swap-head-space" />
    </div>
  );

  if (!info || !state) {
    return (
      <div className="wallet-tab">
        {header}
        {failed ? (
          <>
            <p className="wallet-error" role="alert">Не удалось загрузить курс.</p>
            <button type="button" className="btn btn--wood btn--block" onClick={reload}>Попробовать ещё раз</button>
          </>
        ) : (
          <p className="panel-sub">Загружаем курс…</p>
        )}
      </div>
    );
  }

  const buy = direction === 'buy';
  const usdt = tokens.find((token) => token.id === info.usdtMaster);
  const token = tokens.find((item) => item.id === info.tokenMaster);
  const [give, take] = buy ? [usdt, token] : [token, usdt];
  const [giveDecimals, takeDecimals] = buy ? [USDT_DECIMALS, info.tokenDecimals] : [info.tokenDecimals, USDT_DECIMALS];
  const [giveSymbol, takeSymbol] = buy ? ['USDT', TOKEN_SYMBOL] : [TOKEN_SYMBOL, 'USDT'];
  const giveBalance = give?.units ?? 0n;
  const reserve = buy ? state.reserveToken : state.reserveUsdt;
  const ton = tokens.find((item) => item.isNative)?.units ?? 0n;

  const amount = parseAmount(text, giveDecimals);
  const out = amount ? quote(state, direction, amount) : 0n;
  const usdtAmount = buy ? (amount ?? 0n) : out;

  let problem = '';
  if (state.paused) problem = 'Обмен временно остановлен';
  else if (text && amount === null) problem = 'Проверьте сумму';
  else if (amount) {
    if (amount > giveBalance) problem = `Не хватает ${giveSymbol}`;
    else if (out === 0n) problem = 'Слишком маленькая сумма';
    else if (usdtAmount > state.maxUsdt) problem = `За один обмен — до ${formatUnits(state.maxUsdt.toString(), USDT_DECIMALS)} USDT`;
    else if (out > reserve) problem = `В обменнике сейчас только ${formatUnits(reserve.toString(), takeDecimals)} ${takeSymbol}`;
    else if (ton < SWAP_VALUE) problem = 'Мало TON для комиссии сети: нужно 0,2 TON, остаток вернётся';
  }

  const handleSwap = async () => {
    // The ref also stops a second tap that comes before the screen has changed.
    if (!amount || problem || !give?.walletAddress || running.current) return;
    const controller = new AbortController();
    running.current = controller;
    await runSwap(amount, give.walletAddress, controller);
    if (running.current === controller) running.current = null;
  };

  const runSwap = async (amount: bigint, jettonWallet: string, controller: AbortController) => {
    const queryId = newQueryId();
    setStage({ name: 'signing' });
    // The state on screen could be old: if the terms have changed, show the new ones instead of sending.
    let fresh: ExchangeState;
    try {
      fresh = await fetchExchangeState(controller.signal);
    } catch {
      if (!controller.signal.aborted) setStage({ name: 'form', error: 'Не удалось проверить курс, ничего не списано. Повторите.' });
      return;
    }
    if (controller.signal.aborted) return;
    setState(fresh);
    if (quote(fresh, direction, amount) !== out) {
      setStage({ name: 'form', error: 'Курс изменился. Проверьте сумму и повторите.' });
      return;
    }
    if (fresh.paused || usdtAmount > fresh.maxUsdt || out > (buy ? fresh.reserveToken : fresh.reserveUsdt)) {
      setStage({ name: 'form' }); // the form explains the reason itself
      return;
    }
    try {
      await sendWalletTransaction(tonConnectUI, {
        validUntil: swapDeadline(),
        network: EXCHANGE_CHAIN as CHAIN,
        from: owner,
        messages: [buildSwap({ owner, jettonWallet, amount, minOut: out, queryId })],
      }, controller.signal);
    } catch (error) {
      if (controller.signal.aborted) return;
      setStage({
        name: 'form',
        error: error instanceof UserRejectsError
          ? 'Вы отменили подпись, ничего не списано.'
          : 'Кошелёк не подтвердил обмен. Проверьте баланс, прежде чем повторять.',
      });
      return;
    }
    if (controller.signal.aborted) return;
    setStage({ name: 'waiting' });
    const outcome = await waitForOutcome(info, { owner, direction, queryId }, controller.signal).catch(() => null);
    if (controller.signal.aborted) return;
    setStage(outcome ? { name: 'result', outcome, direction, paid: amount } : { name: 'slow' });
    onRefresh();
  };

  const finish = () => {
    running.current?.abort();
    running.current = null;
    setText('');
    setStage({ name: 'form' });
    reload();
    onRefresh();
  };

  const leave = () => {
    running.current?.abort();
    running.current = null;
    setStage({ name: 'left' });
  };

  if (stage.name === 'signing' || stage.name === 'waiting' || stage.name === 'slow' || stage.name === 'left') {
    return (
      <div className="wallet-tab">
        <div className="wallet-hero" role="status">
          <span className="wallet-hero__label">
            {{ signing: 'Подтвердите в кошельке', waiting: 'Обмен отправлен', slow: 'Сеть отвечает долго', left: 'Запрос ещё в кошельке' }[stage.name]}
          </span>
          <p className="wallet-hero__hint">
            {stage.name === 'signing' && 'Откройте кошелёк и подпишите обмен.'}
            {stage.name === 'waiting' && 'Ждём подтверждения сети. Обычно до минуты.'}
            {stage.name === 'left' && 'Он действует 5 минут. Отклоните его в кошельке или подождите, прежде чем начинать новый обмен.'}
            {stage.name === 'slow' && 'Не повторяйте обмен сразу: сначала проверьте баланс через пару минут.'}
          </p>
        </div>
        {stage.name !== 'waiting' && (
          <button type="button" className="btn btn--wood btn--block" onClick={stage.name === 'signing' ? leave : finish}>
            {stage.name === 'signing' ? 'Не ждать' : 'Понятно'}
          </button>
        )}
      </div>
    );
  }

  if (stage.name === 'result') {
    const { outcome, paid } = stage;
    const done = outcome.status === 'done';
    const failed = outcome.status === 'failed';
    const url = transactionUrl(outcome.hash);
    return (
      <div className="wallet-tab">
        <div className="wallet-hero" role="status">
          <span className="wallet-hero__label">{done ? 'Обмен выполнен' : failed ? 'Выплата не прошла' : 'Обмен не прошёл'}</span>
          <strong className="wallet-hero__amount">
            {done ? '+' : ''}{formatUnits((failed ? paid : outcome.amount).toString(), done ? takeDecimals : giveDecimals)}
          </strong>
          <span className="wallet-hero__symbol">{done ? takeSymbol : giveSymbol}</span>
          <p className="wallet-hero__hint">
            {done
              ? `Списано ${formatUnits(paid.toString(), giveDecimals)} ${giveSymbol}`
              : failed
                ? 'Токены остались на контракте. Сохраните ссылку на транзакцию и напишите в поддержку игры.'
                : 'Токены возвращаются на ваш кошелёк: изменился курс или в обменнике не хватило запаса.'}
          </p>
        </div>
        <button type="button" className="btn btn--green btn--block" onClick={finish}>Готово</button>
        <button type="button" className="btn btn--wood btn--block" onClick={() => WebApp.openLink(url)}>
          Посмотреть транзакцию
        </button>
      </div>
    );
  }

  const rate = formatUnits((buy ? state.buyRate : state.sellRate).toString(), info.tokenDecimals);

  return (
    <div className="wallet-tab">
      {header}
      <div className="swap-box">
        <div className="swap-row swap-label">
          <label htmlFor="swap-amount">Отдаёте</label>
          <span>
            Баланс: {formatUnits(giveBalance.toString(), giveDecimals)}{' '}
            <button type="button" className="swap-max" onClick={() => setText(unitsToInput(giveBalance, giveDecimals))}>Всё</button>
          </span>
        </div>
        <div className="swap-row">
          <input
            id="swap-amount"
            className="swap-amount"
            inputMode="decimal"
            autoComplete="off"
            placeholder="0"
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              setStage({ name: 'form' });
            }}
          />
          <CoinLabel usdt={buy} />
        </div>
      </div>
      <button
        type="button"
        className="swap-flip"
        aria-label="Поменять направление обмена"
        onClick={() => {
          setDirection(buy ? 'sell' : 'buy');
          setText('');
          setStage({ name: 'form' });
        }}
      >
        ⇅
      </button>
      <div className="swap-box">
        <div className="swap-row swap-label">
          <span>Получите</span>
          <span>Баланс: {formatUnits((take?.units ?? 0n).toString(), takeDecimals)}</span>
        </div>
        <div className="swap-row">
          <output className="swap-amount" htmlFor="swap-amount">{formatUnits(out.toString(), takeDecimals)}</output>
          <CoinLabel usdt={!buy} />
        </div>
      </div>
      <dl className="swap-box swap-details">
        <div className="swap-row"><dt>Курс</dt><dd>{buy ? `1 USDT = ${rate} ${TOKEN_SYMBOL}` : `${rate} ${TOKEN_SYMBOL} = 1 USDT`}</dd></div>
        <div className="swap-row"><dt>Доступно в обменнике</dt><dd>{formatUnits(reserve.toString(), takeDecimals)} {takeSymbol}</dd></div>
        <div className="swap-row"><dt>На комиссию сети</dt><dd>0,2 TON, остаток вернётся</dd></div>
      </dl>
      {(problem || stage.error) && <p className="wallet-error" role="alert">{problem || stage.error}</p>}
      <button type="button" className="btn btn--green btn--block" disabled={!amount || Boolean(problem)} onClick={handleSwap}>
        {amount && !problem ? `Обменять ${formatUnits(amount.toString(), giveDecimals)} ${giveSymbol}` : 'Обменять'}
      </button>
      <p className="panel-sub swap-note">Обмен проходит через контракт игры в сети TON</p>
    </div>
  );
}
