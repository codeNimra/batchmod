import type { Context } from "@devvit/public-api";
import { KEYS } from "./redis-helpers.js";

/**
 * Priority score — higher = surfaces first in the queue.
 *
 * Formula (grounded in CHI 2026 findings that report count and account age
 * are the two signals mods weight most heavily):
 *
 *   score = (reportCount × 10) + (priorStrikes × 25) − (accountAgeDays / 30)
 *
 * Examples:
 *   New account (7 days), 5 reports, 2 prior strikes: 5×10 + 2×25 − 0.2 = 99.8
 *   Old account (3yr),    1 report,  0 prior strikes: 1×10 + 0    − 36  = -26
 */
export async function computeScore(
  ctx: Context,
  params: {
    reportCount: number;
    authorName: string;
    subredditName: string;
    accountAgeDays: number;
  }
): Promise<number> {
  const strikesRaw = await ctx.redis.get(
    KEYS.strikes(params.subredditName, params.authorName)
  );
  const strikes = parseInt(strikesRaw ?? "0", 10);

  return (
    params.reportCount * 10 +
    strikes * 25 -
    Math.floor(params.accountAgeDays / 30)
  );
}

export async function incrementStrikes(
  ctx: Context,
  subredditName: string,
  authorName: string
): Promise<void> {
  const key = KEYS.strikes(subredditName, authorName);
  const current = parseInt((await ctx.redis.get(key)) ?? "0", 10);
  await ctx.redis.set(key, String(current + 1));
}