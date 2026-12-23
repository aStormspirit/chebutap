import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useIsConnectionRestored, useTonAddress, useTonConnectUI } from '@tonconnect/ui-react';
import { WebApp } from '../lib/telegram';
import { connectTelegramWallet } from '../lib/connectTelegramWallet';

/** Way back from wallets that are Mini Apps themselves; ordinary apps such as Gram Wallet return by default. */
const TELEGRAM_RETURN_URL = 'https://t.me/Chebutapbot';

export function WalletConnect() {
  const [tonConnectUI] = useTonConnectUI();
  const address = useTonAddress();
  const restored = useIsConnectionRestored();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [choiceOpen, setChoiceOpen] = useState(false);
  const pendingConnection = useRef<AbortController | null>(null);

  useEffect(() => tonConnectUI.onStatusChange((wallet) => {
    if (wallet) pendingConnection.current = null;
    setError('');
    setDetailsOpen(false);
    setChoiceOpen(false);
  }, () => setError('Не удалось подключить кошелёк. Попробуйте ещё раз.')), [tonConnectUI]);

  useEffect(() => () => {
    if (!tonConnectUI.connector.connected) pendingConnection.current?.abort();
  }, [tonConnectUI]);

  /** Runs a connection attempt; a new one cancels the previous. */
  const connect = async (open: (signal: AbortSignal) => Promise<void>) => {
    setError('');
    setBusy(true);
    try {
      pendingConnection.current?.abort();
      const attempt = new AbortController();
      pendingConnection.current = attempt;
      await open(attempt.signal);
    } catch {
      if (!tonConnectUI.connector.connected) pendingConnection.current?.abort();
      setError('Не удалось открыть подключение. Попробуйте ещё раз.');
    } finally {
      setBusy(false);
      setChoiceOpen(false);
    }
  };

  const handleClick = () => {
    setError('');
    if (address) setDetailsOpen(!detailsOpen);
    else if (WebApp.initData || WebApp.platform !== 'unknown') setChoiceOpen(true);
    else void connect(() => tonConnectUI.openModal());
  };

  // TON UI's environment heuristics can choose an external browser for the Telegram wallet.
  // Use the initialized Telegram API directly.
  const connectInTelegram = () =>
    connect(async (signal) => {
      if (!WebApp.isVersionAtLeast('6.1')) throw new Error('Telegram needs an update');
      await connectTelegramWallet(tonConnectUI.connector, (link) => WebApp.openTelegramLink(link), signal);
    });

  const connectOther = () =>
    connect(() => {
      tonConnectUI.uiOptions = { actionsConfiguration: { twaReturnUrl: TELEGRAM_RETURN_URL } };
      return tonConnectUI.openModal();
    });

  return (
    <>
      <button
        type="button"
        className="gs-wallet"
        onClick={handleClick}
        disabled={!restored || busy}
        title={address || undefined}
        aria-expanded={address ? detailsOpen : undefined}
        aria-label={address ? `Кошелёк ${address} подключён. Показать подробности` : 'Подключить DeFi Wallet'}
      >
        <span className="gs-wallet__icon" aria-hidden="true">◈</span>
        <span className="gs-wallet__label">{!restored ? 'Восстановление…' : address ? `${address.slice(0, 6)}…${address.slice(-4)}` : 'Подключить DeFi Wallet'}</span>
        {address && <span className="gs-wallet__arrow" aria-hidden="true">⌄</span>}
      </button>
      {address && detailsOpen && (
        <div className="gs-wallet-details">
          <strong>Кошелёк подключён</strong>
          <p className="gs-wallet-details__address">{address}</p>
          <button type="button" disabled={busy} onClick={async () => {
            setBusy(true);
            setError('');
            try {
              await tonConnectUI.disconnect();
              setDetailsOpen(false);
            } catch {
              setError('Не удалось отключить кошелёк. Попробуйте ещё раз.');
            } finally {
              setBusy(false);
            }
          }}>Отключить</button>
        </div>
      )}
      {choiceOpen && !address && createPortal(
        <div className="modal-backdrop" onClick={() => setChoiceOpen(false)} role="presentation">
          <div className="modal" role="dialog" aria-modal="true" aria-label="Выбор кошелька" onClick={(e) => e.stopPropagation()}>
            <button type="button" className="modal__close" onClick={() => setChoiceOpen(false)} aria-label="Закрыть">
              ×
            </button>
            <h3 className="modal__title">Кошелёк</h3>
            <p className="panel-sub">Какой кошелёк подключить?</p>
            <ul className="card-list">
              <li className="game-card">
                <div className="game-card__main">
                  <strong>Кошелёк в Telegram</strong>
                  <span className="game-card__meta">Встроенный, откроется здесь же</span>
                </div>
                <button type="button" className="btn btn--wood" disabled={busy} aria-label="Выбрать кошелёк в Telegram" onClick={() => void connectInTelegram()}>
                  Выбрать
                </button>
              </li>
              <li className="game-card">
                <div className="game-card__main">
                  <strong>Другой кошелёк</strong>
                  <span className="game-card__meta">Gram Wallet, Keeper и другие</span>
                </div>
                <button type="button" className="btn btn--green" disabled={busy} aria-label="Выбрать другой кошелёк" onClick={() => void connectOther()}>
                  Выбрать
                </button>
              </li>
            </ul>
          </div>
        </div>,
        document.body,
      )}
      {error && <div className="gs-wallet-hint" role="alert">{error}</div>}
    </>
  );
}
