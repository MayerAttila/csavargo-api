import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { PrismaClient } from "../../generated/prisma/client.js";
import type { Auth } from "../auth/auth.js";
import { requireSession, unauthorizedSchema } from "../auth/routes.js";
import type { MapConfig } from "./config.js";
import { categories, geoapifyFeatures } from "./geoapify.js";
import { mapUsage, type SearchOperation } from "./usage.js";
import { registerRouting } from "./routing.js";

const longitude = z.number().min(-180).max(180);
const latitude = z.number().min(-90).max(90);
const coordinates = z.tuple([longitude, latitude]);
const sessionSchema = z.uuid().transform((value) => value.toLowerCase());
const placeId = z.string().min(1).max(512).refine((id) => id !== "." && id !== "..");
const suggestion = z.object({ place_id: placeId, name: z.string(), place_formatted: z.string().optional(), full_address: z.string().optional() });
const suggestionResult = suggestion.extend({ coordinates: coordinates.optional(), locality: z.string().optional() });
const feature = z.object({
  geometry: z.object({ type: z.literal("Point"), coordinates }),
  properties: suggestion.extend({
    context: z.object({
      place: z.object({ name: z.string() }).optional(),
      locality: z.object({ name: z.string() }).optional(),
    }).optional().catch(undefined),
    metadata: z.record(z.string(), z.unknown()).optional().catch(undefined),
    poi_category: z.array(z.string()).optional().catch(undefined),
  }),
});
const featureResponse = z.object({ features: z.array(feature) });
const providerFeatureSchema = (options?: Parameters<typeof geoapifyFeatures>[1]) => z.unknown().transform((payload) => {
  const features = geoapifyFeatures(payload, options);
  return {
  features: features.flatMap((item) => {
    const parsed = feature.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  }) };
});
const providerFeatures = providerFeatureSchema();
const suggestionProvider = (features: typeof providerFeatures) => features.transform(({ features }) => ({
  suggestions: features.slice(0, 5).map(({ geometry, properties }) => ({
    place_id: properties.place_id, name: properties.name, full_address: properties.full_address,
    place_formatted: properties.place_formatted, locality: properties.context?.locality?.name, coordinates: geometry.coordinates,
  })),
}));
const lodgingSuggestions = suggestionProvider(providerFeatureSchema({ accommodationOnly: true }));
const settlementSuggestions = suggestionProvider(providerFeatureSchema({ settlementsOnly: true }));
const errorSchema = z.object({ code: z.string(), message: z.string() });
const responses = { 400: errorSchema, 401: unauthorizedSchema, 403: errorSchema, 429: errorSchema, 502: errorSchema, 503: errorSchema };

const operations = {
  suggest: {
    input: z.strictObject({ query: z.string().trim().min(3).max(256), session: sessionSchema, proximity: coordinates.optional(),
      category: z.enum(["lodging", "settlement"]).optional() }),
    output: z.object({ suggestions: z.array(suggestionResult).max(5) }),
    provider: suggestionProvider(providerFeatures),
  },
  retrieve: {
    input: z.strictObject({ id: placeId, session: sessionSchema.optional() }),
    output: featureResponse,
    provider: providerFeatures,
  },
  category: {
    input: z.strictObject({
      id: z.string().refine((id) => Object.hasOwn(categories, id)),
      bounds: z.tuple([longitude, latitude, longitude, latitude]).refine(([w, s, e, n]) => w < e && s < n),
      limit: z.union([z.literal(12), z.literal(25)]),
    }),
    output: featureResponse,
    provider: providerFeatureSchema({ categoryResults: true }),
  },
  categories: {
    input: z.strictObject({}),
    output: z.object({ listItems: z.array(z.object({ canonical_id: z.string(), name: z.string() })) }),
    provider: z.object({ listItems: z.array(z.object({ canonical_id: z.string(), name: z.string() })) }),
  },
};

function providerRetry(response: Response) {
  const now = Date.now();
  const delay = response.headers.get("retry-after");
  if (delay && /^\d+$/.test(delay)) return Math.max(1, Math.min(Number(delay), 86_400));
  const reset = Date.parse(delay ?? "");
  const stamp = Number(response.headers.get("x-rate-limit-reset"));
  const deadline = Number.isFinite(reset) ? reset : stamp * 1000;
  return deadline > now ? Math.min(86_400, Math.ceil((deadline - now) / 1000)) : 60;
}

export function registerMapRoutes(app: FastifyInstance, auth: Auth | undefined, prisma: PrismaClient | undefined,
  config: MapConfig | undefined, webOrigin: string, fetchProvider: typeof fetch = fetch) {
  const search = config?.search;
  const usage = search && prisma ? mapUsage(prisma, search) : undefined;
  const allowedOrigin = new URL(webOrigin).origin;
  const meta = { tags: ["Maps"], security: [{ sessionCookie: [] }] };
  registerRouting(app, { auth, search, usage, allowedOrigin, fetchProvider, providerRetry });
  function register<T extends SearchOperation>(operation: T, providerPath: (body: z.output<(typeof operations)[T]["input"]>) =>
    { path?: string; params?: Record<string, string>; sessionId?: string; credits?: number; parseProvider?: (payload: unknown) => unknown }) {
    const schemas = operations[operation];
    app.post(`/api/maps/${operation}`, {
      bodyLimit: 4096,
      schema: { ...meta, operationId: `mapSearch_${operation}`, body: schemas.input, response: { 200: schemas.output, ...responses } },
    }, async (request, reply) => {
      reply.header("cache-control", "no-store");
      if (!auth) return reply.code(401).send({ code: "UNAUTHORIZED", message: "A folytatáshoz jelentkezz be." });
      if (request.headers.origin && request.headers.origin !== allowedOrigin) {
        return reply.code(403).send({ code: "INVALID_ORIGIN", message: "Nem engedélyezett kérési forrás." });
      }
      const session = await requireSession(auth, request, reply);
      if (!session) return;
      const unavailable = { code: "MAP_UNAVAILABLE", message: "A helykeresés átmenetileg szünetel." };
      if (!search || !usage) return reply.code(503).send(unavailable);
      const validated = schemas.input.parse(request.body) as z.output<(typeof operations)[T]["input"]>;
      const { path, params, sessionId, credits, parseProvider } = providerPath(validated);
      if (!path) return { listItems: Object.entries(categories).map(([id, { label }]) => ({ canonical_id: id, name: label })) };
      let admission;
      try {
        admission = await usage.admit(operation, session.user.id, sessionId, credits);
      } catch {
        request.log.warn({ event: "map_budget_unavailable", operation }, "Map search paused");
        return reply.code(503).send(unavailable);
      }
      if (!admission.ok) {
        if (admission.retryAfter) reply.header("retry-after", admission.retryAfter);
        const invalidSession = admission.code === "MAP_SESSION";
        request.log.info({ event: "map_search_blocked", operation, code: admission.code }, "Map search blocked");
        return reply.code(invalidSession ? 400 : 429).send({
          code: admission.code,
          message: invalidSession ? "A keresés lejárt. Keress újra." : admission.code === "MAP_BUDGET"
            ? "A napi helykeresési keret elfogyott." : "A helykeresés elérte a kérési korlátot. Próbáld újra később.",
        });
      }
      for (const threshold of admission.crossed) {
        request.log.warn({ event: "map_budget_threshold", ...threshold }, "Map search budget threshold reached");
      }
      const url = new URL(`https://api.geoapify.com/${path}`);
      url.search = new URLSearchParams({ ...params, lang: "hu", apiKey: search.token }).toString();
      let status = 0;
      const started = performance.now();
      try {
        const response = await fetchProvider(url, { redirect: "error", signal: AbortSignal.timeout(4_000) });
        status = response.status;
        if (status === 429) {
          const wait = providerRetry(response);
          await usage.pause(wait);
          return reply.code(429).header("retry-after", wait).send({
            code: "MAP_PROVIDER_LIMIT", message: "A helykeresés elérte a kérési korlátot. Próbáld újra később.",
          });
        }
        if (response.ok) {
          const payload = await response.json();
          return parseProvider ? parseProvider(payload) : schemas.provider.parse(payload);
        }
      } catch {
        // Provider messages and request URLs can contain private search data.
      } finally {
        request.log.info({ event: "map_search_request", operation, status, durationMs: Math.round(performance.now() - started) }, "Map search request");
      }
      return reply.code(502).send(unavailable);
    });
  }

  register("suggest", ({ query, session, proximity, category }) => ({
    path: "v1/geocode/autocomplete", sessionId: session,
    params: { text: query, format: "geojson", limit: category === "lodging" ? "20" : "5",
      ...(category === "lodging" ? { type: "amenity" } : category === "settlement" ? { type: "city" } : {}),
      ...(proximity ? { bias: `proximity:${proximity.join(",")}` } : {}) },
    parseProvider: category === "lodging" ? (payload) => lodgingSuggestions.parse(payload)
      : category === "settlement" ? (payload) => settlementSuggestions.parse(payload) : undefined,
  }));
  register("retrieve", ({ id, session }) => ({
    path: "v2/place-details", sessionId: session, params: { id, features: "details" },
  }));
  register("category", ({ id, bounds, limit }) => {
    const [west, south, east, north] = bounds;
    return { path: "v2/places", credits: Math.ceil(limit / 20), params: {
      categories: categories[id as keyof typeof categories].provider, filter: `rect:${bounds.join(",")}`, limit: String(limit),
      bias: `proximity:${(west + east) / 2},${(south + north) / 2}`,
    } };
  });
  register("categories", () => ({}));
}
