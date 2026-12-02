import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Auth } from "../auth/auth.js";
import { requireSession, unauthorizedSchema } from "../auth/routes.js";
import type { SearchConfig } from "./config.js";
import type { mapUsage } from "./usage.js";

export const routeMode = z.enum(["walk", "drive", "bicycle"]);
const point = z.tuple([z.number().min(-180).max(180), z.number().min(-90).max(90)]);
const input = z.strictObject({ mode: routeMode, points: z.array(point).min(2).max(50) });
const leg = z.object({ distanceMeters: z.number().nonnegative(), durationSeconds: z.number().nonnegative() });
const output = z.object({ legs: z.array(leg) });
const errorSchema = z.object({ code: z.string(), message: z.string() });
const providerResult = z.object({ results: z.array(z.object({
  distance: z.number().nonnegative(),
  legs: z.array(z.object({ distance: z.number().nonnegative(), time: z.number().nonnegative() })),
})).min(1) });
type Point = z.infer<typeof point>;
type Mode = z.infer<typeof routeMode>;
type Leg = z.infer<typeof leg>;

const cacheDuration = 24 * 60 * 60 * 1000;
const cacheLimit = 5_000;
const batchLegs = 19;
const unavailable = { code: "ROUTING_UNAVAILABLE", message: "Az útvonaltervezés jelenleg nem érhető el." };

class RouteError extends Error {
  constructor(readonly status: 422 | 429 | 502 | 503, readonly code: string, message: string, readonly retryAfter?: number) {
    super(message);
  }
}

type Options = {
  auth?: Auth;
  search?: SearchConfig;
  usage?: ReturnType<typeof mapUsage>;
  allowedOrigin: string;
  fetchProvider: typeof fetch;
  providerRetry: (response: Response) => number;
};

export function registerRouting(app: FastifyInstance, { auth, search, usage, allowedOrigin, fetchProvider, providerRetry }: Options) {
  const cache = new Map<string, { value: Leg; expiresAt: number }>();
  const pending = new Map<string, Promise<Leg[]>>();
  const legKey = (mode: Mode, start: Point, end: Point) => `${mode}:${start}:${end}`;

  function cached(key: string) {
    const entry = cache.get(key);
    if (entry && entry.expiresAt > Date.now()) return entry.value;
    cache.delete(key);
  }

  async function loadBatch(mode: Mode, points: Point[], userId: string): Promise<Leg[]> {
    if (!search || !usage) throw new RouteError(503, unavailable.code, unavailable.message);
    let admission;
    try { admission = await usage.admit("routing", userId, undefined, points.length - 1); }
    catch { throw new RouteError(503, unavailable.code, unavailable.message); }
    if (!admission.ok) {
      throw new RouteError(429, admission.code, admission.code === "MAP_BUDGET" ? "A napi útvonaltervezési keret elfogyott."
        : "Az útvonaltervezés elérte a kérési korlátot. Próbáld újra később.", admission.retryAfter);
    }
    for (const threshold of admission.crossed) app.log.warn({ event: "map_budget_threshold", ...threshold }, "Map budget threshold reached");
    const url = new URL("https://api.geoapify.com/v1/routing");
    url.search = new URLSearchParams({ mode, waypoints: points.map(([lon, lat]) => `${lat},${lon}`).join("|"),
      intermediate_waypoint_mode: "stopover", format: "json", units: "metric", apiKey: search.token }).toString();
    const response = await fetchProvider(url, { signal: AbortSignal.timeout(6_000), redirect: "error" });
    if (response.status === 429) {
      const delay = providerRetry(response);
      await usage.pause(delay);
      throw new RouteError(429, "MAP_PROVIDER_LIMIT", "Az útvonaltervezés elérte a kérési korlátot. Próbáld újra később.", delay);
    }
    if (response.status === 400) throw new RouteError(422, "ROUTE_NOT_FOUND", "Ezzel a közlekedési móddal nem található útvonal a helyszínek között.");
    if (!response.ok) throw new RouteError(502, unavailable.code, unavailable.message);
    const parsed = providerResult.parse(await response.json()).results[0];
    const surcharge = Math.floor(parsed.distance / 500_000);
    if (surcharge && admission.routingDay) await usage.addRoutingSurcharge(admission.routingDay, surcharge);
    if (parsed.legs.length !== points.length - 1) throw new RouteError(502, unavailable.code, unavailable.message);
    return parsed.legs.map(({ distance, time }) => ({ distanceMeters: distance, durationSeconds: time }));
  }

  async function batch(mode: Mode, points: Point[], userId: string) {
    const key = `${mode}:${points.join("|")}`;
    const existing = pending.get(key);
    if (existing) return existing;
    const request = loadBatch(mode, points, userId).then((legs) => {
      legs.forEach((value, index) => {
        const key = legKey(mode, points[index], points[index + 1]);
        cache.delete(key);
        cache.set(key, { value, expiresAt: Date.now() + cacheDuration });
        if (cache.size > cacheLimit) cache.delete(cache.keys().next().value!);
      });
      return legs;
    }).finally(() => pending.delete(key));
    pending.set(key, request);
    return request;
  }

  app.withTypeProvider<ZodTypeProvider>().post("/api/maps/routing", {
    bodyLimit: 4096,
    schema: { tags: ["Maps"], operationId: "mapRouteDurations", security: [{ sessionCookie: [] }], body: input,
      response: { 200: output, 400: errorSchema, 401: unauthorizedSchema, 403: errorSchema, 422: errorSchema,
        429: errorSchema, 502: errorSchema, 503: errorSchema } },
  }, async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    if (!auth) return reply.code(401).send({ code: "UNAUTHORIZED", message: "A folytatáshoz jelentkezz be." });
    if (request.headers.origin && request.headers.origin !== allowedOrigin) {
      return reply.code(403).send({ code: "INVALID_ORIGIN", message: "Nem engedélyezett kérési forrás." });
    }
    const session = await requireSession(auth, request, reply);
    if (!session) return;
    if (!search || !usage) return reply.code(503).send(unavailable);
    const { points, mode } = request.body;
    const available = (index: number) => points[index].every((coordinate, axis) => coordinate === points[index + 1][axis])
      ? { distanceMeters: 0, durationSeconds: 0 } : cached(legKey(mode, points[index], points[index + 1]));
    const legs: Leg[] = [];
    try {
      while (legs.length < points.length - 1) {
        const start = legs.length;
        const existing = available(start);
        if (existing) { legs.push(existing); continue; }
        let end = start + 1;
        while (end < points.length - 1 && end - start < batchLegs && !available(end)) end++;
        legs.push(...await batch(mode, points.slice(start, end + 1), session.user.id));
      }
      return { legs };
    } catch (error) {
      if (error instanceof RouteError) {
        if (error.retryAfter) reply.header("retry-after", error.retryAfter);
        return reply.code(error.status).send({ code: error.code, message: error.message });
      }
      request.log.warn({ event: "map_routing_failed" }, "Map routing request failed");
      return reply.code(502).send(unavailable);
    }
  });
}
