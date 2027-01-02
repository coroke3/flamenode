export const SOFTWARE_LABEL_MAX_ITEMS = 20;
export const SOFTWARE_LABEL_MAX_LENGTH = 80;

export function normalizeSoftwareCatalogName(value: string): string {
  if (typeof value !== "string") return "";
  return value
    .normalize("NFKC")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

export function normalizeSoftwareKey(value: string): string {
  return normalizeSoftwareCatalogName(value).replace(/\s+/g, "");
}

export function normalizeSoftwareLabels(
  raw: string | string[] | null | undefined,
): string[] {
  if (!raw) return [];
  const isArray = Array.isArray(raw);
  if (!isArray && typeof raw !== "string") return [];
  const sourceItems = isArray ? raw : raw.split(/[\n,;、，]+/);
  const items: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < sourceItems.length; i += 1) {
    if (!Object.hasOwn(sourceItems, i)) continue;
    const sourceItem = sourceItems[i];
    if (typeof sourceItem !== "string") continue;
    const item = sourceItem
      .normalize("NFKC")
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, SOFTWARE_LABEL_MAX_LENGTH);
    if (!item) continue;
    const key = normalizeSoftwareKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(item);
    if (items.length >= SOFTWARE_LABEL_MAX_ITEMS) break;
  }
  return items;
}
