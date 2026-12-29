/** Match a codebase domain to a Google Search Console property. */

export type SearchConsoleSiteRef = {
  siteUrl: string;
};

function normalizeHost(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  let candidate = trimmed;
  if (candidate.includes("://")) {
    try {
      candidate = new URL(candidate).hostname;
    } catch {
      candidate = candidate.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
    }
  }
  candidate = candidate.split("/")[0] ?? candidate;
  candidate = candidate.split("?")[0] ?? candidate;
  candidate = candidate.replace(/:\d+$/, "");
  candidate = candidate.replace(/\.$/, "");
  if (
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(
      candidate,
    )
  ) {
    return null;
  }
  return candidate.startsWith("www.") ? candidate.slice(4) : candidate;
}

export function searchConsoleProjectDomain(
  healthCheckDomain: string | null | undefined,
  projectName: string | null | undefined,
): string | null {
  const fromHealth = healthCheckDomain ? normalizeHost(healthCheckDomain) : null;
  if (fromHealth) return fromHealth;
  return projectName ? normalizeHost(projectName) : null;
}

function siteHost(
  siteUrl: string,
): { host: string; domainProperty: boolean } | null {
  const trimmed = siteUrl.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase().startsWith("sc-domain:")) {
    const host = normalizeHost(trimmed.slice("sc-domain:".length));
    return host ? { host, domainProperty: true } : null;
  }
  const host = normalizeHost(trimmed);
  return host ? { host, domainProperty: false } : null;
}

/** Prefer a domain property, then an apex URL prefix, then any host match. */
export function matchSearchConsoleSite<T extends SearchConsoleSiteRef>(
  sites: readonly T[],
  domain: string,
): T | null {
  const target = normalizeHost(domain);
  if (!target) return null;
  const matches = sites
    .map((site) => ({ site, parsed: siteHost(site.siteUrl) }))
    .filter(
      (
        entry,
      ): entry is {
        site: T;
        parsed: { host: string; domainProperty: boolean };
      } => entry.parsed != null && entry.parsed.host === target,
    );
  return (
    matches.find((entry) => entry.parsed.domainProperty)?.site ??
    matches.find((entry) => {
      const raw = entry.site.siteUrl.trim().toLowerCase();
      return raw.startsWith("https://") && !raw.includes("://www.");
    })?.site ??
    matches[0]?.site ??
    null
  );
}
