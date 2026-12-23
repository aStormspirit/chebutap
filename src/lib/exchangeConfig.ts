// Address of the USDT <-> FDFI exchange contract (contracts/exchange). Without it the feature is hidden.
export const EXCHANGE_ADDRESS = (import.meta.env.VITE_EXCHANGE_ADDRESS as string | undefined)?.trim() ?? '';

/** TON Connect chain id: "-239" is mainnet, "-3" is testnet. */
export const EXCHANGE_CHAIN = (import.meta.env.VITE_EXCHANGE_NETWORK as string | undefined)?.trim() === 'mainnet' ? '-239' : '-3';
