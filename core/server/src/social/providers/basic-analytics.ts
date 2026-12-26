import type {
  SocialAnalyticsMetric,
  SocialAnalyticsPoint,
  SocialAnalyticsSnapshot,
  SocialLivePlatform,
} from "@backsteros/contracts";

import type { AccountInsights, DailySeries } from "./account-insights.js";

const DAY = 24 * 60 * 60 * 1000;

function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export type BasicAnalyticsPost = {
  postId: string;
  title: string;
  createdAt: string;
  interactions: number;
  /** Views/impressions when the provider reports them per post. */
  impressions?: number | null;
};

/**
 * Analytics built from the account's own recent posts (interactions per day,
 * posts, followers). Used by direct providers without a full insights API.
 */
export function buildBasicAnalytics(input: {
  platform: SocialLivePlatform;
  platformLabel: string;
  accountKind: "personal" | "business";
  period: "7d" | "30d";
  posts: readonly BasicAnalyticsPost[];
  followers: number;
  /** Daily account insights, when the provider has them. */
  account?: AccountInsights;
  now?: Date;
}): SocialAnalyticsSnapshot {
  const now = input.now ?? new Date();
  const days = input.period === "30d" ? 30 : 7;
  const since = now.getTime() - days * DAY;
  const at = (post: BasicAnalyticsPost) => Date.parse(post.createdAt);
  const inPeriod = input.posts.filter(post => at(post) >= since);
  const before = input.posts.filter(post => at(post) < since && at(post) >= since - days * DAY);

  const byDay = new Map<string, number>();
  for (const post of inPeriod) {
    const key = dayKey(new Date(at(post)));
    byDay.set(key, (byDay.get(key) ?? 0) + post.interactions);
  }
  const series: SocialAnalyticsPoint[] = [];
  for (let index = days - 1; index >= 0; index -= 1) {
    const date = new Date(now.getTime() - index * DAY);
    const key = dayKey(date);
    series.push({
      date: key,
      label: days === 7 ? date.toLocaleDateString("en", { weekday: "short" }) : String(date.getUTCDate()),
      value: byDay.get(key) ?? 0,
    });
  }
  const total = inPeriod.reduce((sum, post) => sum + post.interactions, 0);
  const previous = before.reduce((sum, post) => sum + post.interactions, 0);
  const change = previous > 0 ? Math.round(((total - previous) / previous) * 100) : null;
  const count = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
  const impressionsKnown = inPeriod.some(post => typeof post.impressions === "number");
  const impressions = inPeriod.reduce((sum, post) => sum + (post.impressions ?? 0), 0);

  const sumRange = (data: DailySeries, from: number, to: number) => {
    let sum = 0;
    for (const [key, value] of data) {
      const time = Date.parse(`${key}T12:00:00Z`);
      if (time >= from && time < to) sum += value;
    }
    return sum;
  };
  const accountMetric = (
    id: SocialAnalyticsMetric["id"],
    label: string,
    data: DailySeries,
  ): SocialAnalyticsMetric => {
    const current = sumRange(data, since, now.getTime() + DAY);
    const prior = sumRange(data, since - days * DAY, since);
    const pct = prior > 0 ? Math.round(((current - prior) / prior) * 100) : null;
    return {
      id,
      label,
      valueLabel: count.format(current),
      deltaLabel: pct === null ? "—" : `${pct >= 0 ? "+" : ""}${pct}%`,
      delta: pct === null || pct === 0 ? "flat" : pct > 0 ? "up" : "down",
      valueFormat: "count",
      series: series.map(point => ({ ...point, value: data.get(point.date) ?? 0 })),
    };
  };
  const accountViews = input.account?.views ?? null;
  const accountReach = input.account?.reach ?? null;
  const gains = input.account?.followerGains ?? null;
  const viewsTotal = accountViews ? sumRange(accountViews, since, now.getTime() + DAY) : impressions;

  const metrics: SocialAnalyticsMetric[] = [];
  if (accountViews) {
    metrics.push(accountMetric("impressions", "Views", accountViews));
  } else if (impressionsKnown) {
    metrics.push({
      id: "impressions",
      label: "Views",
      valueLabel: count.format(impressions),
      deltaLabel: "—",
      delta: "flat",
      valueFormat: "count",
      series: series.map(point => ({
        ...point,
        value: inPeriod
          .filter(post => dayKey(new Date(at(post))) === point.date)
          .reduce((sum, post) => sum + (post.impressions ?? 0), 0),
      })),
    });
  }
  metrics.push(
    {
      id: "engagement",
      label: "Interactions",
      valueLabel: count.format(total),
      deltaLabel: change === null ? "—" : `${change >= 0 ? "+" : ""}${change}%`,
      delta: change === null || change === 0 ? "flat" : change > 0 ? "up" : "down",
      valueFormat: "count",
      series,
    },
    accountReach
      ? accountMetric("reach", input.account?.reachLabel ?? "Reach", accountReach)
      : {
      id: "reach",
      label: "Posts",
      valueLabel: String(inPeriod.length),
      deltaLabel: `${before.length} before`,
      delta: inPeriod.length > before.length ? "up" : inPeriod.length < before.length ? "down" : "flat",
      valueFormat: "count",
      series: series.map(point => ({
        ...point,
        value: inPeriod.filter(post => dayKey(new Date(at(post))) === point.date).length,
      })),
    },
    followersMetric(),
  );

  function followersMetric(): SocialAnalyticsMetric {
    if (!gains) {
      return {
        id: "followers",
        label: "Followers",
        valueLabel: count.format(input.followers),
        deltaLabel: "—",
        delta: "flat",
        valueFormat: "count",
        series: series.map(point => ({ ...point, value: input.followers })),
      };
    }
    // Walk back from today's total using the daily gains.
    const gained = sumRange(gains, since, now.getTime() + DAY);
    let running = input.followers;
    const values = new Map<string, number>();
    for (let index = series.length - 1; index >= 0; index -= 1) {
      const point = series[index]!;
      values.set(point.date, running);
      running -= gains.get(point.date) ?? 0;
    }
    return {
      id: "followers",
      label: "Followers",
      valueLabel: count.format(input.followers),
      deltaLabel: `${gained >= 0 ? "+" : ""}${count.format(gained)} new`,
      delta: gained > 0 ? "up" : gained < 0 ? "down" : "flat",
      valueFormat: "count",
      series: series.map(point => ({ ...point, value: values.get(point.date) ?? input.followers })),
    };
  }

  const top = [...inPeriod]
    .sort((a, b) => b.interactions - a.interactions)
    .slice(0, 5)
    .map(post => ({
      id: `top:${post.postId}`,
      postId: post.postId,
      title: post.title.slice(0, 80) || "Untitled post",
      platform: input.platform,
      impressionsLabel: typeof post.impressions === "number" ? count.format(post.impressions) : "—",
      engagementLabel: count.format(post.interactions),
      engagementRateLabel:
        post.impressions && post.impressions > 0
          ? `${((post.interactions / post.impressions) * 100).toFixed(1)}%`
          : "—",
    }));

  return {
    source: "live",
    accountKind: input.accountKind,
    period: input.period,
    platform: input.platform,
    subtitle: `${input.accountKind === "business" ? "Business" : "Personal"} · ${input.platformLabel}`,
    periodLabel: days === 7 ? "Last 7 days" : "Last 30 days",
    hasAnalyticsAccess: true,
    metrics,
    platformBreakdown: [
      {
        id: input.platform,
        label: input.platformLabel,
        impressionsLabel: accountViews || impressionsKnown ? count.format(viewsTotal) : "—",
        engagementLabel: count.format(total),
        followersLabel: count.format(input.followers),
        sharePercent: 100,
      },
    ],
    topPosts: top,
    topPostSeries: series,
    topPostTitle: top[0]?.title ?? null,
  };
}
