/** R2 object の Cache-Control ヘッダ生成。max-age は Cache API TTL と揃える。 */
export function staticR2CacheControl(
  maxAgeSec: number,
  staleWhileRevalidateSec?: number,
): string {
  const safeMaxAge = Number.isFinite(maxAgeSec) ? maxAgeSec : 60;
  const maxAge = Math.max(1, Math.floor(safeMaxAge));
  const defaultSwr = Math.max(maxAge * 5, maxAge + 60);
  const safeSwr =
    staleWhileRevalidateSec !== undefined && Number.isFinite(staleWhileRevalidateSec)
      ? staleWhileRevalidateSec
      : defaultSwr;
  const swr = Math.max(maxAge, Math.floor(safeSwr));
  return `public, max-age=${maxAge}, stale-while-revalidate=${swr}`;
}

/** 公開静的 JSON の R2 max-age（秒）。web loader の TTL と整合させる。 */
export const STATIC_R2_MAX_AGE_SEC = {
  top: 600,
  listRecent: 180,
  listPopular: 600,
  eventsIndex: 180,
  searchIndex: 300,
  usersIndex: 600,
  // top 本体は10分のまま、枠数projectionだけ30秒で更新する。
  topSlotStats: 30,
  recommend: 600,
  rules: 3600,
  blocklistPool: 600,
  trending: 300,
  videoDetail: 180,
  eventDetail: 120,
  userDetail: 60,
} as const;
