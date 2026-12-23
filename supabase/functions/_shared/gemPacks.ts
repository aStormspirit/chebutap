// Пакеты алмазов за Telegram Stars и содержимое счёта.
// Те же пакеты показывает игра: `GEM_PACKS` в src/data/content.ts. Менять в обоих местах.

export type GemPack = { id: string; gems: number; stars: number };

export const GEM_PACKS: GemPack[] = [
  { id: 'gems_50', gems: 50, stars: 50 },
  { id: 'gems_110', gems: 110, stars: 100 },
  { id: 'gems_300', gems: 300, stars: 250 },
  { id: 'gems_650', gems: 650, stars: 500 },
];

export type Order = { packId: string; gems: number; stars: number; userId: number };

// Количество и цена лежат в счёте, поэтому старый счёт после смены цен выдаёт то, что в нём обещано.
// Payload задаёт только сервер, покупатель изменить его не может.
export const encodeOrder = (o: Order) => `g1:${o.packId}:${o.gems}:${o.stars}:${o.userId}`;

export function decodeOrder(payload: unknown): Order | null {
  const m = /^g1:(\w+):(\d+):(\d+):(\d+)$/.exec(String(payload ?? ''));
  if (!m) return null;
  return { packId: m[1], gems: Number(m[2]), stars: Number(m[3]), userId: Number(m[4]) };
}
