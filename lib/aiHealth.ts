import { prisma } from "@/lib/prisma";
import { AGENTS } from "@/lib/agents";
import { HELPER_NAMES } from "@/lib/devotionalPurpose";
import { categoryOf, type TokenCategory } from "@/lib/tokenCategories";
import { ensureAiCallLogTable, pruneAiCallLog, readHeartbeat, type AiErrorType } from "@/lib/aiCallLog";

/** USD per million tokens (cache read 0.1×, 5-min cache write 1.25× of input).
 *  Haiku 5.5 is $0.10/$0.50 for prompts ≤100K tokens (agent prompts are far below that). */
const PRICING: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  // The /analyze page's models (its streamed calls log 0 tokens, so these rarely apply — see untracked in loadDailySpend).
  "claude-sonnet-4-6": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-opus-4-6": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
};
function priceFor(model: string | null) {
  if (!model) return null;
  const key = Object.keys(PRICING).find((k) => model.startsWith(k));
  return key ? PRICING[key] : null;
}

export type HourBucket = { hoursAgo: number; ok: number; errors: number };

export type HealthStatus =
  | { kind: "healthy" }
  | { kind: "error"; errorType: AiErrorType; message: string; at: Date }
  | { kind: "cron_down"; lastBeat: Date | null }
  | { kind: "idle" };

export type AiHealth = {
  status: HealthStatus;
  calls24h: number;
  errors24h: number;
  errorsByType: { type: string; count: number }[];
  inputTokens24h: number;
  outputTokens24h: number;
  costUsd24h: number;
  unpricedCalls24h: number;
  lastSuccessAt: Date | null;
  hourly: HourBucket[];
  recentErrors: { at: Date; route: string; agent: string | null; model: string | null; status: number | null; errorType: string | null; message: string | null }[];
  agentComments24h: number;
  agentPosts24h: number;
  lastAgentCommentAt: Date | null;
  cronDiscussAt: Date | null;
  userTriggerAt: Date | null;
  cronNewsAt: Date | null;
  tableError: string | null;
  /** Token spend per code path ("discuss:runDirectTurn", "news:vote", ...), biggest first. */
  byRoute: { route: string; calls: number; inputTokens: number; outputTokens: number; costUsd: number }[];
  /** Token spend per agent (gates included in the agent's turn), biggest first. */
  byAgent: { agent: string; calls: number; tokens: number; costUsd: number }[];
  /** The Curiosity Den's own debate pipeline: is it commenting, and within its hourly budget? */
  den: DenActivity | null;
  /** Per-person memory: how many people have a sketch and when the hourly build last ran. Counts only — never contents. */
  sketches: { people: number; lastSweepAt: Date | null } | null;
};

async function loadSketchActivity(): Promise<{ people: number; lastSweepAt: Date | null } | null> {
  try {
    const [people, marker] = await Promise.all([
      prisma.agentMemory.count({ where: { agentSlug: { startsWith: "$$sketch:" } } }),
      prisma.agentMemory.findUnique({ where: { agentSlug: "$$sketch-sweep" }, select: { beliefs: true } }),
    ]);
    const last = (marker?.beliefs as { lastRunAt?: string } | null)?.lastRunAt; // the sweep's own marker row: { lastRunAt }
    return { people, lastSweepAt: last ? new Date(last) : null };
  } catch {
    return null;
  }
}

export type DenActivity = {
  posts24h: number;
  agentComments24h: number;
  agentCommentsLastHour: number;
  lastAgentCommentAt: Date | null;
  /** Den posts from the last 24h that still have no comment at all. */
  uncommentedPosts24h: number;
};

/** Counts for The Curiosity Den; null if the space doesn't exist yet or the query fails. */
async function loadDenActivity(now: number): Promise<DenActivity | null> {
  try {
    const den = await prisma.space.findFirst({ where: { name: "The Curiosity Den" }, orderBy: { createdAt: "asc" }, select: { id: true } });
    if (!den) return null;
    const day = new Date(now - 24 * HOUR);
    const inDen = { userId: null, post: { spaceId: den.id } };
    const [posts24h, agentComments24h, agentCommentsLastHour, last, uncommentedPosts24h] = await Promise.all([
      prisma.post.count({ where: { spaceId: den.id, createdAt: { gte: day } } }),
      prisma.comment.count({ where: { ...inDen, createdAt: { gte: day } } }),
      prisma.comment.count({ where: { ...inDen, createdAt: { gte: new Date(now - HOUR) } } }),
      prisma.comment.findFirst({ where: inDen, orderBy: { createdAt: "desc" }, select: { createdAt: true } }),
      prisma.post.count({ where: { spaceId: den.id, createdAt: { gte: day }, comments: { none: {} } } }),
    ]);
    return { posts24h, agentComments24h, agentCommentsLastHour, lastAgentCommentAt: last?.createdAt ?? null, uncommentedPosts24h };
  } catch {
    return null;
  }
}

const HOUR = 60 * 60 * 1000;
/** The discuss cron is scheduled every 5 minutes; three missed ticks means it isn't running. */
const CRON_STALE_MS = 15 * 60 * 1000;
/** Routes whose failures mean "agents can't talk". A one-off 400 from translate/analyze shouldn't turn the banner red. */
const AGENT_ROUTE_PREFIXES = ["discuss", "news", "admin-ping"];
/** 529s are retried automatically; only flag them when nothing has succeeded for this long. */
const OVERLOAD_ALERT_MS = 60 * 60 * 1000;

export async function loadAiHealth(): Promise<AiHealth> {
  const now = Date.now();
  const since = new Date(now - 24 * HOUR);

  let tableError: string | null = null;
  await ensureAiCallLogTable().catch((err: unknown) => {
    tableError = err instanceof Error ? err.message : String(err);
  });
  if (!tableError) await pruneAiCallLog();

  const spaceAgentNames = (await prisma.spaceAgent.findMany({ select: { name: true } }).catch(() => [])).map((r) => r.name);
  const agentNames = [...AGENTS.map((a) => a.name), ...spaceAgentNames, ...HELPER_NAMES];

  const [logs, latest, lastSuccess, recentErrors, agentComments24h, agentPosts24h, lastAgentComment, cronDiscussAt, userTriggerAt, cronNewsAt] =
    await Promise.all([
      prisma.aiCallLog
        .findMany({
          where: { createdAt: { gte: since } },
          select: { createdAt: true, route: true, agent: true, ok: true, errorType: true, model: true, inputTokens: true, outputTokens: true, cacheReadTokens: true, cacheWriteTokens: true },
        })
        .catch(() => []),
      prisma.aiCallLog
        .findFirst({
          where: { OR: AGENT_ROUTE_PREFIXES.map((r) => ({ route: { startsWith: r } })), createdAt: { gte: since } },
          orderBy: { createdAt: "desc" },
        })
        .catch(() => null),
      prisma.aiCallLog.findFirst({ where: { ok: true }, orderBy: { createdAt: "desc" }, select: { createdAt: true } }).catch(() => null),
      prisma.aiCallLog.findMany({ where: { ok: false }, orderBy: { createdAt: "desc" }, take: 20 }).catch(() => []),
      // Agents never have a userId, so this excludes a human whose display name happens to match an agent.
      prisma.comment.count({ where: { authorName: { in: agentNames }, userId: null, createdAt: { gte: since } } }),
      prisma.post.count({ where: { authorName: { in: agentNames }, userId: null, createdAt: { gte: since } } }),
      prisma.comment.findFirst({ where: { authorName: { in: agentNames }, userId: null }, orderBy: { createdAt: "desc" }, select: { createdAt: true } }),
      readHeartbeat("discuss", "cron"),
      readHeartbeat("discuss", "user"),
      readHeartbeat("news", "cron"),
    ]);

  const hourly: HourBucket[] = Array.from({ length: 24 }, (_, i) => ({ hoursAgo: 23 - i, ok: 0, errors: 0 }));
  const byType = new Map<string, number>();
  let inputTokens24h = 0, outputTokens24h = 0, costUsd24h = 0, unpricedCalls24h = 0, errors24h = 0;

  const routeAgg = new Map<string, { calls: number; inputTokens: number; outputTokens: number; costUsd: number }>();
  const agentAgg = new Map<string, { calls: number; tokens: number; costUsd: number }>();
  for (const l of logs) {
    // Clamp both ends: clock skew between instances can put a row slightly in the future.
    const hoursAgo = Math.max(0, Math.min(23, Math.floor((now - l.createdAt.getTime()) / HOUR)));
    const bucket = hourly[23 - hoursAgo];
    if (l.ok) bucket.ok++; else { bucket.errors++; errors24h++; byType.set(l.errorType ?? "other", (byType.get(l.errorType ?? "other") ?? 0) + 1); }
    inputTokens24h += l.inputTokens;
    const agg = routeAgg.get(l.route) ?? { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
    agg.calls++;
    agg.inputTokens += l.inputTokens;
    agg.outputTokens += l.outputTokens;
    const rp = priceFor(l.model);
    if (rp) agg.costUsd += (l.inputTokens * rp.input + l.outputTokens * rp.output + l.cacheReadTokens * rp.cacheRead + l.cacheWriteTokens * rp.cacheWrite) / 1e6;
    routeAgg.set(l.route, agg);
    const agentKey = l.agent ?? (l.route.startsWith("news") ? "뉴스 (에이전트 미상)" : "에이전트 아님 (번역·분석·테스트)");
    const aa = agentAgg.get(agentKey) ?? { calls: 0, tokens: 0, costUsd: 0 };
    aa.calls++;
    aa.tokens += l.inputTokens + l.outputTokens;
    if (rp) aa.costUsd += (l.inputTokens * rp.input + l.outputTokens * rp.output + l.cacheReadTokens * rp.cacheRead + l.cacheWriteTokens * rp.cacheWrite) / 1e6;
    agentAgg.set(agentKey, aa);
    outputTokens24h += l.outputTokens;
    const p = priceFor(l.model);
    if (p) {
      costUsd24h += (l.inputTokens * p.input + l.outputTokens * p.output + l.cacheReadTokens * p.cacheRead + l.cacheWriteTokens * p.cacheWrite) / 1e6;
    } else if (l.ok && l.inputTokens + l.outputTokens > 0) {
      unpricedCalls24h++;
    }
  }

  let status: HealthStatus;
  const lastSuccessMs = lastSuccess?.createdAt.getTime() ?? 0;
  const latestIsBlockingError =
    !!latest && !latest.ok && !!latest.errorType &&
    (latest.errorType !== "overloaded" || now - lastSuccessMs > OVERLOAD_ALERT_MS);
  if (latest && latestIsBlockingError && latest.errorType) {
    status = { kind: "error", errorType: latest.errorType as AiErrorType, message: latest.errorMessage ?? "", at: latest.createdAt }; // errorType column only ever holds AiErrorType values (written by recordAiCall)
  } else if (!cronDiscussAt || now - cronDiscussAt.getTime() > CRON_STALE_MS) {
    status = { kind: "cron_down", lastBeat: cronDiscussAt };
  } else if (logs.length === 0) {
    status = { kind: "idle" };
  } else {
    status = { kind: "healthy" };
  }

  return {
    status,
    calls24h: logs.length,
    errors24h,
    errorsByType: [...byType.entries()].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count),
    inputTokens24h,
    outputTokens24h,
    costUsd24h,
    unpricedCalls24h,
    lastSuccessAt: lastSuccess?.createdAt ?? null,
    hourly,
    recentErrors: recentErrors.map((e) => ({ at: e.createdAt, route: e.route, agent: e.agent, model: e.model, status: e.status, errorType: e.errorType, message: e.errorMessage })),
    agentComments24h,
    agentPosts24h,
    lastAgentCommentAt: lastAgentComment?.createdAt ?? null,
    cronDiscussAt,
    userTriggerAt,
    cronNewsAt,
    tableError,
    byRoute: [...routeAgg.entries()]
      .map(([route, a]) => ({ route, ...a }))
      .sort((a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens)),
    byAgent: [...agentAgg.entries()].map(([agent, a]) => ({ agent, ...a })).sort((a, b) => b.tokens - a.tokens),
    den: await loadDenActivity(now),
    sketches: await loadSketchActivity(),
  };
}

export type DailyTokens = { day: string; total: number; byCategory: Record<TokenCategory, number> };

type DayRouteRow = { day: string; route: string; tokens: number };

/** Tokens per UTC day for the last `days` days, split into TOKEN_CATEGORIES (oldest first). */
export async function loadDailyTokens(days = 14): Promise<DailyTokens[]> {
  await ensureAiCallLogTable();
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const rows = await prisma.$queryRaw<DayRouteRow[]>`
    SELECT to_char(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS day, route,
           SUM("inputTokens" + "outputTokens")::int AS tokens
    FROM "AiCallLog" WHERE "createdAt" >= ${since} GROUP BY 1, 2`;
  const byDay = new Map<string, DailyTokens>();
  for (const r of rows) {
    let d = byDay.get(r.day);
    if (!d) {
      d = { day: r.day, total: 0, byCategory: { direct: 0, routine: 0, space: 0, gate: 0, news: 0, other: 0 } };
      byDay.set(r.day, d);
    }
    d.byCategory[categoryOf(r.route)] += r.tokens;
    d.total += r.tokens;
  }
  return [...byDay.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
}

export type DailySpend = {
  day: string;
  calls: number;
  okCalls: number;
  /** Estimated from logged tokens; calls of an unpriced model are not in it (see byModel). */
  costUsd: number;
  byModel: { model: string | null; calls: number; okCalls: number; inputTokens: number; outputTokens: number; costUsd: number | null }[];
  /** Successful calls that logged no tokens at all (streamed, e.g. /analyze): their cost is not in costUsd. */
  untracked: { route: string; calls: number }[];
  /** Where the day's cost went, by `route:purpose` label, biggest first. */
  byRoute: { route: string; calls: number; costUsd: number }[];
};

type SpendRow = { day: string; model: string | null; calls: number; ok_calls: number; input: number; output: number; cache_read: number; cache_write: number };
type UntrackedRow = { day: string; route: string; calls: number };
type RouteRow = { day: string; route: string; model: string | null; calls: number; input: number; output: number; cache_read: number; cache_write: number };

/**
 * What the AI calls cost per UTC day, by model, for the last `days` days (the log keeps 14) —
 * the answer to "why did the credit run out?". Estimated from logged tokens with PRICING; the
 * Anthropic API exposes no balance, so the Console's usage page stays the real figure.
 */
export async function loadDailySpend(days = 14): Promise<DailySpend[]> {
  await ensureAiCallLogTable();
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const [rows, untracked, routes] = await Promise.all([
    prisma.$queryRaw<SpendRow[]>`
      SELECT to_char(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS day, model,
             COUNT(*)::int AS calls, (COUNT(*) FILTER (WHERE ok))::int AS ok_calls,
             COALESCE(SUM("inputTokens"), 0)::int AS input, COALESCE(SUM("outputTokens"), 0)::int AS output,
             COALESCE(SUM("cacheReadTokens"), 0)::int AS cache_read, COALESCE(SUM("cacheWriteTokens"), 0)::int AS cache_write
      FROM "AiCallLog" WHERE "createdAt" >= ${since} GROUP BY 1, 2`,
    prisma.$queryRaw<UntrackedRow[]>`
      SELECT to_char(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS day, route, COUNT(*)::int AS calls
      FROM "AiCallLog"
      WHERE "createdAt" >= ${since} AND ok AND "inputTokens" = 0 AND "outputTokens" = 0 AND route <> 'admin-ping'
      GROUP BY 1, 2`,
    prisma.$queryRaw<RouteRow[]>`
      SELECT to_char(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS day, route, model, COUNT(*)::int AS calls,
             COALESCE(SUM("inputTokens"), 0)::int AS input, COALESCE(SUM("outputTokens"), 0)::int AS output,
             COALESCE(SUM("cacheReadTokens"), 0)::int AS cache_read, COALESCE(SUM("cacheWriteTokens"), 0)::int AS cache_write
      FROM "AiCallLog" WHERE "createdAt" >= ${since} GROUP BY 1, 2, 3`,
  ]);
  const byDay = new Map<string, DailySpend>();
  const dayOf = (day: string) => {
    let d = byDay.get(day);
    if (!d) { d = { day, calls: 0, okCalls: 0, costUsd: 0, byModel: [], untracked: [], byRoute: [] }; byDay.set(day, d); }
    return d;
  };
  for (const r of rows) {
    const d = dayOf(r.day);
    const p = priceFor(r.model);
    const cost = p ? (r.input * p.input + r.output * p.output + r.cache_read * p.cacheRead + r.cache_write * p.cacheWrite) / 1e6 : null;
    d.calls += r.calls;
    d.okCalls += r.ok_calls;
    if (cost !== null) d.costUsd += cost;
    d.byModel.push({ model: r.model, calls: r.calls, okCalls: r.ok_calls, inputTokens: r.input, outputTokens: r.output, costUsd: cost });
  }
  for (const u of untracked) dayOf(u.day).untracked.push({ route: u.route, calls: u.calls });
  for (const r of routes) {
    const p = priceFor(r.model);
    const cost = p ? (r.input * p.input + r.output * p.output + r.cache_read * p.cacheRead + r.cache_write * p.cacheWrite) / 1e6 : 0;
    const list = dayOf(r.day).byRoute;
    const same = list.find((x) => x.route === r.route);
    if (same) { same.calls += r.calls; same.costUsd += cost; } else list.push({ route: r.route, calls: r.calls, costUsd: cost });
  }
  for (const d of byDay.values()) d.byRoute.sort((a, b) => b.costUsd - a.costUsd);
  return [...byDay.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
}
