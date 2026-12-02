import type { PrismaClient } from "../../generated/prisma/client.js";
import type { SearchConfig } from "./config.js";

export type SearchOperation = "suggest" | "retrieve" | "category" | "categories";
type Admission =
  | { ok: true; crossed: { meter: string; percentage: number }[]; routingDay?: string }
  | { ok: false; code: "MAP_BUDGET" | "MAP_RATE_LIMIT" | "MAP_PROVIDER_LIMIT" | "MAP_SESSION"; retryAfter?: number };

const cooldownKey = "geoapify:cooldown";
const lock = 79452133;
const dailyKeyFor = (day: string) => `geoapify:day:${day}`;
const routingKeyFor = (day: string) => `geoapify:routing:day:${day}`;

export function mapUsage(prisma: PrismaClient, config: SearchConfig, clock = () => new Date()) {
  async function admit(operation: SearchOperation | "routing", userId: string, sessionId?: string, credits = 1): Promise<Admission> {
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(${lock}::bigint)`;
      const now = clock();
      const timestamp = now.getTime();
      const remaining = (date: Date) => Math.max(1, Math.ceil((date.getTime() - timestamp) / 1_000));
      const endOfWindow = (size: number) => new Date((Math.floor(timestamp / size) + 1) * size);
      const day = now.toISOString().slice(0, 10);

      await tx.$executeRaw`DELETE FROM "MapSearchCounter" WHERE "key" IN
        (SELECT "key" FROM "MapSearchCounter" WHERE "expiresAt" <= ${now} LIMIT 16)`;
      await tx.$executeRaw`DELETE FROM "MapSearchSession" WHERE "id" IN
        (SELECT "id" FROM "MapSearchSession" WHERE "expiresAt" <= ${now} LIMIT 16)`;

      const cooldown = await tx.mapSearchCounter.findUnique({ where: { key: cooldownKey } });
      if (cooldown && cooldown.expiresAt > now) return { ok: false, code: "MAP_PROVIDER_LIMIT", retryAfter: remaining(cooldown.expiresAt) };

      const existing = sessionId ? await tx.mapSearchSession.findUnique({ where: { id: sessionId } }) : null;
      if (existing && (existing.userId !== userId || existing.completed || existing.expiresAt <= now
        || (operation === "suggest" && existing.suggestions >= 49))) return { ok: false, code: "MAP_SESSION" };
      if (operation === "retrieve" && sessionId && !existing) return { ok: false, code: "MAP_SESSION" };

      const counters = [
        { key: `second:${Math.floor(timestamp / 1000)}`, limit: 4, expiresAt: endOfWindow(1000) },
        { key: `account:${userId}:${Math.floor(timestamp / 60000)}`, limit: 30, expiresAt: endOfWindow(60000) },
      ];
      const dailyKey = dailyKeyFor(day);
      const routingKey = routingKeyFor(day);
      counters.push({ key: dailyKey, limit: config.requestBudget, expiresAt: endOfWindow(86_400_000) });
      if (operation === "routing") counters.push({ key: routingKey, limit: Math.max(1, Math.floor(config.requestBudget / 4)), expiresAt: endOfWindow(86_400_000) });
      const charge = (key: string) => key === dailyKey || key === routingKey ? credits : 1;

      const rows = await tx.mapSearchCounter.findMany({ where: { key: { in: counters.map(({ key }) => key) } } });
      const counts = new Map(rows.map(({ key, count }) => [key, count]));
      for (const counter of counters) {
        if ((counts.get(counter.key) ?? 0) + charge(counter.key) > counter.limit) {
          return { ok: false, code: counter.key === dailyKey || counter.key === routingKey ? "MAP_BUDGET" : "MAP_RATE_LIMIT", retryAfter: remaining(counter.expiresAt) };
        }
      }

      const crossed: { meter: string; percentage: number }[] = [];
      for (const counter of counters) {
        const previous = counts.get(counter.key) ?? 0;
        const count = previous + charge(counter.key);
        await tx.mapSearchCounter.upsert({
          where: { key: counter.key },
          create: { key: counter.key, count, expiresAt: counter.expiresAt },
          update: { count },
        });
        if (counter.key === dailyKey) {
          for (const percentage of [70, 90]) {
            const threshold = Math.ceil(counter.limit * percentage / 100);
            if (previous < threshold && count >= threshold) crossed.push({ meter: "daily_credits", percentage });
          }
        }
      }
      if (sessionId) {
        if (existing) await tx.mapSearchSession.update({
          where: { id: sessionId },
          data: operation === "suggest" ? { suggestions: { increment: 1 } } : { completed: true },
        });
        else await tx.mapSearchSession.create({
          data: { id: sessionId, userId, suggestions: 1, expiresAt: new Date(timestamp + 180_000) },
        });
      }
      return operation === "routing" ? { ok: true, crossed, routingDay: day } : { ok: true, crossed };
    });
  }

  async function pause(seconds: number) {
    const expiresAt = new Date(clock().getTime() + seconds * 1000);
    await prisma.$executeRaw`INSERT INTO "MapSearchCounter" ("key", "count", "expiresAt")
      VALUES (${cooldownKey}, 0, ${expiresAt})
      ON CONFLICT ("key") DO UPDATE SET "expiresAt" = GREATEST("MapSearchCounter"."expiresAt", EXCLUDED."expiresAt")`;
  }
  async function addRoutingSurcharge(day: string, credits: number) {
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(${lock}::bigint)`;
      await tx.mapSearchCounter.updateMany({ where: { key: { in: [dailyKeyFor(day), routingKeyFor(day)] } }, data: { count: { increment: credits } } });
    });
  }
  return { admit, pause, addRoutingSurcharge };
}
