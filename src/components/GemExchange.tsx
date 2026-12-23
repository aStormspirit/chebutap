import { useRef, useState } from 'react';
import { useTonAddress, useTonWallet } from '@tonconnect/ui-react';
import { formatNumber } from '../lib/format';
import { createGemExchange, newRequestId, type GemExchangeInfo, type GemOrder } from '../lib/gemExchange';
import { formatUnits, TESTNET_CHAIN } from '../lib/walletTokens';
import { WalletConnect } from './WalletConnect';

const FDFI_DECIMALS = 9;
/** A finished order is shown this long. */
const SHOW_FINISHED_MS = 7 * 24 * 60 * 60 * 1000;

const tokens = (units: string | number) => formatUnits(String(units), FDFI_DECIMALS);
const shortWallet = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;
const gemsWord = (n: number) => {
  const [d, h] = [n % 10, n % 100];
  if (d === 1 && h !== 11) return 'алмаз';
  return d >= 2 && d <= 4 && (h < 12 || h > 14) ? 'алмаза' : 'алмазов';
};

function OrderNotice({ order }: { order: GemOrder }) {
  const paid = order.status === 'paid';
  return (
    <div className="game-card gem-shop__notice" role="status">
      <strong>{paid ? 'Выплачено' : 'Отклонено'}</strong>
      <span>
        {paid
          ? `${tokens(order.tokenUnits)} FDFI отправлены на ваш кошелёк.`
          : order.refunded
            ? 'Обмен не состоялся: за эти алмазы вам вернули звёзды.'
            : `Обмен не состоялся. Алмазы вернулись на счёт: ${formatNumber(order.gems)}.`}
      </span>
    </div>
  );
}

type Props = {
  info: GemExchangeInfo;
  /** Diamonds the player has now; some of the bought ones may be already spent in the game. */
  gems: number;
  onBack: () => void;
  /** Reloads the order and the diamond balance. */
  onChanged: () => Promise<void>;
};

/** Bought diamonds → FDFI. The order is paid by the owner of the game, so there is nothing to sign here. */
export function GemExchange({ info, gems, onBack, onChanged }: Props) {
  const wallet = useTonWallet();
  const friendly = useTonAddress();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [openedAt] = useState(() => Date.now());
  const running = useRef(false);
  // Kept until the server answers: a retry after a lost answer must not create a second order.
  const request = useRef<{ id: string; gems: number; wallet: string } | null>(null);

  const { last } = info;
  if (last && (last.status === 'pending' || last.status === 'sending')) {
    return (
      <>
        <h3 className="modal__title">Заявка принята</h3>
        <div className="gem-shop__done" role="status">
          <span className="wallet-token__icon wallet-token__icon--large swap-coin--token" aria-hidden>F</span>
          <strong>{tokens(last.tokenUnits)} FDFI</strong>
          <span>Придут на ваш кошелёк, обычно до 24 часов</span>
        </div>
        <div className="game-card gem-shop__notice">
          <strong>В обработке</strong>
          <span>Списано {formatNumber(last.gems)} {gemsWord(last.gems)}. Игру можно закрыть.</span>
        </div>
        <button type="button" className="btn btn--wood btn--block" onClick={onBack}>Назад</button>
      </>
    );
  }

  const max = Math.min(info.available, gems);
  const amount = /^\d{1,7}$/.test(text) ? Number(text) : 0;
  const rightNetwork = wallet?.account.chain === (info.network === 'testnet' ? TESTNET_CHAIN : '-239');

  let problem = '';
  if (max < info.minGems) problem = '';
  else if (wallet && !rightNetwork) problem = `Подключите кошелёк ${info.network === 'testnet' ? 'тестовой' : 'основной'} сети`;
  else if (text && !amount) problem = 'Введите целое число';
  else if (amount > max) problem = `Можно обменять не больше ${formatNumber(max)}`;
  else if (text && amount < info.minGems) problem = `Минимум ${info.minGems} алмазов`;

  const submit = async () => {
    if (!wallet || !amount || problem || running.current) return;
    running.current = true;
    setBusy(true);
    setError('');
    try {
      const target = wallet.account.address;
      if (request.current?.gems !== amount || request.current.wallet !== target) {
        request.current = { id: newRequestId(), gems: amount, wallet: target };
      }
      const result = await createGemExchange({ requestId: request.current.id, gems: amount, wallet: target, network: info.network });
      request.current = null;
      if (result === 'not_enough') setError('Столько алмазов обменять нельзя. Количество обновлено.');
      else setText('');
      await onChanged();
    } catch {
      setError('Нет ответа от сервера. Проверьте интернет и повторите: второй заявки не будет.');
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  const finishedRecently = last?.finishedAt && Date.parse(last.finishedAt) > openedAt - SHOW_FINISHED_MS;
  const rate = `1 алмаз = ${tokens(info.unitsPerGem)} FDFI`;

  return (
    <>
      <h3 className="modal__title">Алмазы → FDFI</h3>
      {last && finishedRecently && <OrderNotice order={last} />}
      {max < info.minGems ? (
        <div className="game-card gem-shop__notice" role="status">
          <strong>Пока нечего менять</strong>
          <span>
            Меняются алмазы, купленные за звёзды, от {info.minGems} штук. Алмазы за задания тратятся только в игре.
          </span>
        </div>
      ) : (
        <div className="gem-exchange">
          <div className="swap-box">
            <div className="swap-row swap-label">
              <label htmlFor="gem-exchange-amount">Отдаёте</label>
              <span>
                Можно обменять: {formatNumber(max)}{' '}
                <button type="button" className="swap-max" onClick={() => setText(String(max))}>Всё</button>
              </span>
            </div>
            <div className="swap-row">
              <input
                id="gem-exchange-amount"
                className="swap-amount"
                inputMode="numeric"
                autoComplete="off"
                placeholder="0"
                value={text}
                disabled={busy}
                onChange={(event) => {
                  setText(event.target.value.trim());
                  setError('');
                }}
              />
              <span className="swap-coin"><img src="/figma/game-gem.svg" width={24} alt="" />Алмазы</span>
            </div>
          </div>
          <span className="gem-exchange__arrow" aria-hidden>↓</span>
          <div className="swap-box">
            <span className="swap-label">Получите</span>
            <div className="swap-row">
              <output className="swap-amount" htmlFor="gem-exchange-amount">{tokens(amount * info.unitsPerGem)}</output>
              <span className="swap-coin"><span className="wallet-token__icon swap-coin--token" aria-hidden>F</span>FDFI</span>
            </div>
          </div>
          <dl className="swap-details gem-exchange__details">
            <div className="swap-row"><dt>Курс</dt><dd>{rate}</dd></div>
            {friendly && <div className="swap-row"><dt>Кошелёк</dt><dd>{shortWallet(friendly)}</dd></div>}
            <div className="swap-row"><dt>Когда придут</dt><dd>обычно до 24 часов</dd></div>
          </dl>
        </div>
      )}
      {info.holdDays > 0 && (
        <p className="game-card gem-exchange__hold">
          Меняются алмазы, купленные за звёзды больше {info.holdDays} дня назад.
          {info.next && ` Ещё ${formatNumber(info.next.gems)} станут доступны ${new Date(info.next.at).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' })}.`}
        </p>
      )}
      {(problem || error) && <p className="wallet-error" role="alert">{problem || error}</p>}
      {max >= info.minGems && (wallet ? (
        <button type="button" className="btn btn--green btn--block" disabled={!amount || Boolean(problem) || busy} onClick={() => void submit()}>
          {busy ? 'Отправляем…' : 'Обменять'}
        </button>
      ) : (
        <>
          <p className="panel-sub">Подключите кошелёк, чтобы получить FDFI.</p>
          <div className="wallet-empty__connect"><WalletConnect /></div>
        </>
      ))}
      <button type="button" className="btn btn--wood btn--block gem-exchange__back" onClick={onBack} disabled={busy}>Назад</button>
    </>
  );
}
