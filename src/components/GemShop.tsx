import { useCallback, useEffect, useState } from 'react';
import { GEM_PACKS, SHOP_PACKS } from '../data/content';
import { formatNumber } from '../lib/format';
import { fetchGemExchange, type GemExchangeInfo } from '../lib/gemExchange';
import { canBuyGems, type GemPurchase, type GemStore } from '../lib/gemStore';
import { WebApp } from '../lib/telegram';
import type { GameStore } from '../store/gameStore';
import { formatUnits } from '../lib/walletTokens';
import { GemExchange } from './GemExchange';
import { DiamondIcon, StarIcon } from './icons';

const BOT_URL = 'https://t.me/Chebutapbot';

function notice(purchase: GemPurchase): { title: string; text: string } | null {
  if (!canBuyGems()) {
    return {
      title: 'Игра открыта не в Telegram',
      text: 'Купить алмазы можно только в Telegram. Откройте игру через @Chebutapbot.',
    };
  }
  switch (purchase.phase) {
    case 'waiting':
      return { title: 'Ждём подтверждения', text: 'Оплата обрабатывается. Алмазы придут сами, даже если закрыть игру.' };
    case 'cancelled':
      return { title: 'Отмена', text: 'Вы закрыли оплату. Звёзды не списаны.' };
    case 'failed':
      return { title: 'Ошибка оплаты', text: 'Оплата не прошла. Попробуйте ещё раз.' };
    case 'offline':
      return { title: 'Нет связи', text: 'Не удалось создать счёт. Проверьте интернет и повторите.' };
    case 'expired':
      return { title: 'Игра открыта слишком давно', text: 'Закройте игру, откройте её снова и повторите покупку.' };
    case 'unavailable':
      return { title: 'Магазин недоступен', text: 'Покупка сейчас не работает. Попробуйте позже.' };
    default:
      return null;
  }
}

type Props = { store: GameStore; gemStore: GemStore; onClose: () => void };

/** Diamond window: packs for Telegram Stars, then goods paid with diamonds. */
export function GemShop({ store, gemStore, onClose }: Props) {
  const [showTerms, setShowTerms] = useState(false);
  const { state, buyShopPack } = store;
  const { purchase, buy, refresh } = gemStore;
  const [exchange, setExchange] = useState<GemExchangeInfo | null>(null);
  const [exchangeOpen, setExchangeOpen] = useState(false);

  // Without an answer the exchange row is simply not shown.
  const loadExchange = useCallback(() => fetchGemExchange().then(setExchange, () => undefined), []);
  useEffect(() => void loadExchange(), [loadExchange]);
  const reloadExchange = useCallback(async () => {
    await Promise.all([loadExchange(), refresh().catch(() => undefined)]);
  }, [loadExchange, refresh]);

  if (exchange && exchangeOpen) {
    return <GemExchange info={exchange} gems={state.hard} onBack={() => setExchangeOpen(false)} onChanged={reloadExchange} />;
  }

  if (purchase.phase === 'done') {
    return (
      <>
        <h3 className="modal__title">Спасибо!</h3>
        <div className="gem-shop__done" role="status">
          <img src="/figma/game-gem.svg" width={92} height={77} alt="" />
          <strong>+{formatNumber(purchase.gems)}</strong>
          <span>Алмазы уже на вашем счету</span>
        </div>
        <button type="button" className="btn btn--green btn--block" onClick={onClose}>
          Отлично
        </button>
      </>
    );
  }

  if (showTerms) {
    return (
      <>
        <h3 className="modal__title">Условия и помощь</h3>
        <div className="game-card gem-shop__terms">
          {exchange ? (
            <p>
              Алмазы — игровая валюта. Купленные за звёзды можно обменять на токены FDFI
              {exchange.holdDays > 0 && ` через ${exchange.holdDays} день после покупки`}. Обмен окончательный: звёзды за
              обменянные алмазы не возвращаются.
            </p>
          ) : (
            <p>Алмазы — игровая валюта. Их можно тратить только в игре, обменять на деньги нельзя.</p>
          )}
          <p>Оплата проходит в звёздах Telegram. Алмазы начисляются после подтверждения оплаты.</p>
          <p>
            Алмазы не пришли или нужен возврат? Напишите боту @Chebutapbot команду /paysupport. При возврате купленные
            алмазы списываются.
          </p>
        </div>
        <div className="gem-shop__actions">
          <button type="button" className="btn btn--wood" onClick={() => setShowTerms(false)}>
            Назад
          </button>
          <button
            type="button"
            className="btn btn--green"
            onClick={() => {
              if (canBuyGems()) WebApp.openTelegramLink(BOT_URL);
              else window.open(BOT_URL, '_blank', 'noopener');
            }}
          >
            Открыть бота
          </button>
        </div>
      </>
    );
  }

  const message = notice(purchase);
  const locked = !canBuyGems() || purchase.phase === 'paying' || purchase.phase === 'waiting';

  return (
    <>
      <h3 className="modal__title">Алмазы</h3>
      <p className="panel-sub">Покупка за звёзды Telegram</p>
      {message && (
        <div className="game-card gem-shop__notice" role="status">
          <strong>{message.title}</strong>
          <span>{message.text}</span>
        </div>
      )}
      <ul className="card-list">
        {GEM_PACKS.map((pack, i) => (
          <li key={pack.id} className="game-card">
            <span className="game-card__icon">
              <img src="/figma/game-gem.svg" width={22 + i * 4} alt="" />
            </span>
            <div className="game-card__main">
              <strong>{pack.gems} алмазов</strong>
              {pack.bonus > 0 && <span className="game-card__meta gem-shop__bonus">+{pack.bonus}% в подарок</span>}
            </div>
            <button
              type="button"
              className="btn btn--green gem-shop__price"
              disabled={locked}
              aria-label={`Купить ${pack.gems} алмазов за ${pack.stars} звёзд`}
              onClick={() => void buy(pack)}
            >
              {purchase.phase === 'paying' && purchase.packId === pack.id ? (
                '…'
              ) : (
                <>
                  <StarIcon className="btn__icon" />
                  {pack.stars}
                </>
              )}
            </button>
          </li>
        ))}
      </ul>

      <h4 className="gem-shop__heading">Потратить алмазы</h4>
      <ul className="card-list">
        {exchange && (
          <li className="game-card">
            <span className="game-card__icon">
              <span className="wallet-token__icon swap-coin--token" aria-hidden>F</span>
            </span>
            <div className="game-card__main">
              <strong>Токены FDFI</strong>
              <span className="game-card__meta">1 алмаз = {formatUnits(String(exchange.unitsPerGem), 9)} FDFI</span>
            </div>
            <button type="button" className="btn btn--green" disabled={purchase.phase === 'paying' || purchase.phase === 'waiting'} onClick={() => setExchangeOpen(true)}>
              Обменять
            </button>
          </li>
        )}
        {SHOP_PACKS.map((pack) => (
          <li key={pack.id} className="game-card">
            <div className="game-card__main">
              <strong>{pack.label}</strong>
              <span className="game-card__meta">
                {pack.refillEnergy ? 'Восстановить энергию' : `+${formatNumber(pack.soft)} монет`}
              </span>
            </div>
            <button
              type="button"
              className="btn btn--wood"
              disabled={state.hard < pack.hardPrice}
              onClick={() => buyShopPack(pack)}
            >
              <DiamondIcon className="btn__icon" />
              {pack.hardPrice}
            </button>
          </li>
        ))}
      </ul>
      <p className="gem-shop__legal">
        Покупая, вы принимаете{' '}
        <button type="button" onClick={() => setShowTerms(true)}>
          условия
        </button>{' '}
        ·{' '}
        <button type="button" onClick={() => setShowTerms(true)}>
          Помощь с оплатой
        </button>
      </p>
    </>
  );
}
