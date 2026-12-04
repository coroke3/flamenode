export type SitemapBuildSource = "snapshot" | "fixture";

export type NamedSitemapBuildSource = Readonly<{
  name: string;
  source: SitemapBuildSource;
}>;

/** Refuse to compose independently memoized build data from different source modes. */
export function assertSitemapBuildSources(
  expected: SitemapBuildSource,
  sources: ReadonlyArray<NamedSitemapBuildSource>,
): void {
  for (const item of sources) {
    if (item.source !== expected) {
      throw new Error(`[sitemap] ${item.name} build source does not match the configured ${expected} source`);
    }
  }
}
