import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { readConfig } from "../src/lib/config.js";
import { createPrisma } from "../src/lib/prisma.js";
import { readMapConfig } from "../src/modules/maps/config.js";
import { geoapifyFeatures } from "../src/modules/maps/geoapify.js";
import { mapUsage } from "../src/modules/maps/usage.js";

const databaseUrl = process.env.AUTH_TEST_DATABASE_URL;
const enabled = {
  GEOAPIFY_SEARCH_ENABLED: "true",
  GEOAPIFY_SEARCH_KEY: "pk.offline-test",
  GEOAPIFY_DAILY_CREDITS: "1000",
};

it("applies 80% of the daily allowance and guards missing or disabled configuration", () => {
  expect(readMapConfig(enabled).search).toMatchObject({ requestBudget: 800 });
  expect(readMapConfig({ ...enabled, GEOAPIFY_SEARCH_ENABLED: "false" }).search).toBeUndefined();
  expect(readMapConfig({ ...enabled, GEOAPIFY_DAILY_CREDITS: "invalid" }).search).toBeUndefined();
  expect(readMapConfig({ GEOAPIFY_SEARCH_KEY: "" }).search).toBeUndefined();
});

it("V27: uses specific category labels and preserves locality suggestions", () => {
  const properties = { lon: 19.05, lat: 47.49, city: "Budapest", address_line1: "Budapest" };
  const payload = { features: [
    { properties: { ...properties, place_id: "named", name: "Citadella" } },
    { properties: { ...properties, place_id: "address", street: "Citadella sétány" } },
    { properties: { ...properties, place_id: "locality" } },
  ] };
  expect(geoapifyFeatures(payload, { categoryResults: true }).map(({ properties }) => properties.name))
    .toEqual(["Citadella", "Citadella sétány"]);
  expect(geoapifyFeatures(payload).at(-1)?.properties.name).toBe("Budapest");
});

it("V31: accommodation suggestions exclude other and uncategorized places", () => {
  const categories = ["catering.restaurant", undefined, "accommodation.hotel", "accommodation.guest_house", "accommodation.apartment"];
  const payload = { features: categories.map((category, index) => ({
    properties: { place_id: String(index), name: `Place ${index}`, lon: 19.05, lat: 47.49, category },
  })) };
  expect(geoapifyFeatures(payload, { accommodationOnly: true }).map(({ properties }) => properties.place_id))
    .toEqual(["2", "3", "4"]);
  expect(geoapifyFeatures(payload)).toHaveLength(5);
});

it("keeps populated places and excludes streets, districts and attractions from destination suggestions", () => {
  const places = [["Pécs", "city"], ["Tihany", "city"], ["Kossuth utca", "street"], ["Belváros", "district"], ["Citadella", "amenity"]];
  const payload = { features: places.map(([name, result_type], index) => ({
    properties: { place_id: String(index), name, lon: 19.05, lat: 47.49, city: "Budapest", result_type },
  })) };
  expect(geoapifyFeatures(payload, { settlementsOnly: true }).map(({ properties }) => properties.name)).toEqual(["Pécs", "Tihany"]);
  expect(geoapifyFeatures(payload)).toHaveLength(places.length);
});

describe.skipIf(!databaseUrl)("isolated database map usage", () => {
  const config = { token: "pk.offline-test", requestBudget: 3 };
  let first: ReturnType<typeof createPrisma>;
  let second: ReturnType<typeof createPrisma>;
  beforeAll(() => {
    if (!databaseUrl || !new URL(databaseUrl).pathname.endsWith("_test")) throw new Error("Dedicated test database required");
    first = createPrisma(databaseUrl);
    second = createPrisma(databaseUrl);
  });
  beforeEach(async () => {
    await first.mapSearchCounter.deleteMany();
    await first.mapSearchSession.deleteMany();
  });
  afterAll(async () => {
    await Promise.all([first?.$disconnect(), second?.$disconnect()]);
  });

  it("enforces a shared daily cap under concurrent requests and resets at the UTC day boundary", async () => {
    let now = new Date("2026-11-30T23:59:58.500Z");
    const one = mapUsage(first, config, () => now);
    const two = mapUsage(second, config, () => now);
    const results = await Promise.all([one, two, one, two].map((instance, index) => instance.admit("category", String(index))));
    expect(results.filter(({ ok }) => ok)).toHaveLength(3);
    expect(results).toContainEqual(expect.objectContaining({ ok: false, code: "MAP_BUDGET" }));
    now = new Date("2026-12-01T00:00:00.000Z");
    expect(await two.admit("category", "first")).toMatchObject({ ok: true });
  });

  it("reserves the maximum category credit cost before dispatch", async () => {
    const usage = mapUsage(first, config, () => new Date("2026-11-30T12:00:00.000Z"));
    expect(await usage.admit("category", "first", undefined, 2)).toMatchObject({ ok: true });
    expect(await usage.admit("category", "other", undefined, 2)).toMatchObject({ code: "MAP_BUDGET" });
    expect(await usage.admit("suggest", "first", randomUUID())).toMatchObject({ ok: true });
  });

  it("caps routing separately while charging both meters, including the distance surcharge", async () => {
    const usage = mapUsage(first, { ...config, requestBudget: 12 }, () => new Date("2026-11-30T12:00:00.000Z"));
    const admission = await usage.admit("routing", "first", undefined, 2);
    expect(admission).toMatchObject({ ok: true, routingDay: "2026-11-30" });
    await usage.addRoutingSurcharge("2026-11-30", 1);
    expect(await usage.admit("routing", "first")).toMatchObject({ code: "MAP_BUDGET" });
    expect(await usage.admit("category", "first")).toMatchObject({ ok: true });
    expect(await first.mapSearchCounter.findUnique({ where: { key: "geoapify:day:2026-11-30" } })).toMatchObject({ count: 4 });
  });

  it("counts each upstream request, checks ownership, and permits exactly one session retrieve", async () => {
    const one = mapUsage(first, config, () => new Date("2026-11-30T23:59:58.000Z"));
    const two = mapUsage(second, config, () => new Date("2026-11-30T23:59:58.000Z"));
    const session = randomUUID();
    expect(await one.admit("retrieve", "first", session)).toMatchObject({ code: "MAP_SESSION" });
    expect(await one.admit("suggest", "first", session)).toMatchObject({ ok: true });
    expect(await two.admit("retrieve", "other", session)).toMatchObject({ code: "MAP_SESSION" });
    expect(await two.admit("suggest", "first", session)).toMatchObject({ ok: true });
    expect(await two.admit("retrieve", "first", session)).toMatchObject({ ok: true });
    expect(await one.admit("retrieve", "first", session)).toMatchObject({ code: "MAP_SESSION" });
    expect(await first.mapSearchCounter.findUnique({ where: { key: "geoapify:day:2026-11-30" } }))
      .toMatchObject({ count: 3 });
  });

  it("enforces per-second limits and shares the provider cooldown", async () => {
    let now = new Date("2026-11-25T10:00:00.000Z");
    const roomy = { ...config, requestBudget: 100 };
    const one = mapUsage(first, roomy, () => now);
    const two = mapUsage(second, roomy, () => now);
    const results = await Promise.all([one, two, one, two, one].map((instance) => instance.admit("categories", "account")));
    expect(results.filter(({ ok }) => ok)).toHaveLength(4);
    expect(results).toContainEqual(expect.objectContaining({ code: "MAP_RATE_LIMIT" }));
    await one.pause(30);
    expect(await two.admit("categories", "account")).toMatchObject({ code: "MAP_PROVIDER_LIMIT", retryAfter: 30 });
    now = new Date("2026-11-25T10:00:30.000Z");
    expect(await two.admit("categories", "account")).toMatchObject({ ok: true });
  });

  it("enforces the account limit without blocking a different account", async () => {
    let time = Date.parse("2026-11-25T10:00:00.000Z");
    const one = mapUsage(first, { ...config, requestBudget: 100 }, () => new Date(time));
    for (let request = 0; request < 30; request++) {
      time += 1000;
      expect(await one.admit("categories", "first")).toMatchObject({ ok: true });
    }
    expect(await one.admit("categories", "first")).toMatchObject({ code: "MAP_RATE_LIMIT", retryAfter: 30 });
    expect(await one.admit("categories", "other")).toMatchObject({ ok: true });
  });

  it("validates and authenticates search, forwards safe parameters, and stops after upstream 429", async () => {
    const provider = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ features: [{ geometry: { type: "Point", coordinates: [18.23, 46.07] }, properties: { place_id: "abc", city: "Pécs", formatted: "Pécs, Magyarország", address_line1: "Pécs" } }] }))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "20" } }));
    const app = await buildApp({ config: readConfig({ ...enabled, NODE_ENV: "test", DATABASE_URL: databaseUrl!,
      BETTER_AUTH_SECRET: "test-secret-for-map-search-at-least-32", WEB_ORIGIN: "http://localhost:3000" }),
    mapFetch: provider, mailer: async () => {} });
    const email = `${randomUUID()}@example.test`;
    try {
      const payload = { query: "Pécs", session: randomUUID() };
      expect((await app.inject({ method: "POST", url: "/api/maps/suggest", payload })).statusCode).toBe(401);
      const signup = await app.inject({ method: "POST", url: "/api/auth/sign-up/email", remoteAddress: "198.51.100.17",
        payload: { name: "Map Tester", email, password: randomUUID() } });
      expect(signup.statusCode).toBe(200);
      const cookie = signup.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
      const request = (operation: string, body: object) => app.inject({
        method: "POST", url: `/api/maps/${operation}`, headers: { cookie }, payload: body,
      });
      expect((await request("suggest", { ...payload, query: "a" })).statusCode).toBe(400);
      expect((await request("suggest", payload)).json()).toEqual({ suggestions: [{ place_id: "abc", name: "Pécs", locality: "Pécs", full_address: "Pécs, Magyarország", coordinates: [18.23, 46.07] }] });
      expect(new URL(String(provider.mock.calls[0][0])).searchParams.get("lang")).toBe("hu");
      const limited = await request("retrieve", { id: "abc", session: payload.session });
      expect(limited.headers["retry-after"]).toBe("20");
      expect(limited.json()).toMatchObject({ code: "MAP_PROVIDER_LIMIT" });
      const next = await request("category", { id: "park", bounds: [18, 46, 20, 48], limit: 25 });
      expect(next.statusCode).toBe(429);
      expect(provider).toHaveBeenCalledTimes(2);

      await first.$executeRaw`ALTER TABLE "MapSearchCounter" RENAME TO "MapSearchCounterUnavailable"`;
      try {
        const unavailable = await request("category", { id: "park", bounds: [18, 46, 20, 48], limit: 25 });
        expect(unavailable.statusCode).toBe(503);
        expect(unavailable.json()).toMatchObject({ code: "MAP_UNAVAILABLE" });
        expect(provider).toHaveBeenCalledTimes(2);
      } finally {
        await first.$executeRaw`ALTER TABLE "MapSearchCounterUnavailable" RENAME TO "MapSearchCounter"`;
      }
    } finally {
      await app.close();
      await first.user.deleteMany({ where: { email } });
    }
  });

  it("batches ordered route legs and reuses cached legs across an itinerary change", async () => {
    const provider = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ results: [{ distance: 1400,
      legs: [{ distance: 800, time: 600 }, { distance: 600, time: 420 }] }] }))
      .mockResolvedValueOnce(Response.json({ results: [{ distance: 400, legs: [{ distance: 400, time: 240 }] }] }));
    const app = await buildApp({ config: readConfig({ ...enabled, GEOAPIFY_DAILY_CREDITS: "15", NODE_ENV: "test", DATABASE_URL: databaseUrl!,
      BETTER_AUTH_SECRET: "test-secret-for-map-search-at-least-32", WEB_ORIGIN: "http://localhost:3000" }),
    mapFetch: provider, mailer: async () => {} });
    const email = `${randomUUID()}@example.test`;
    const [a, b, c, d] = [[19.01, 47.49], [19.03, 47.48], [19.05, 47.47], [19.04, 47.48]];
    try {
      const request = (points: number[][], cookie = "", mode = "walk") => app.inject({
        method: "POST", url: "/api/maps/routing", headers: { cookie }, payload: { mode, points },
      });
      expect((await request([a, b, c])).statusCode).toBe(401);
      const signup = await app.inject({ method: "POST", url: "/api/auth/sign-up/email", remoteAddress: "198.51.100.18",
        payload: { name: "Route Tester", email, password: randomUUID() } });
      expect(signup.statusCode).toBe(200);
      const cookie = signup.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
      const firstLeg = { distanceMeters: 800, durationSeconds: 600 };
      expect((await request([a, b, c], cookie)).json()).toEqual({ legs: [firstLeg, { distanceMeters: 600, durationSeconds: 420 }] });
      const firstRequest = new URL(String(provider.mock.calls[0][0]));
      expect(firstRequest.searchParams.get("waypoints")).toBe("47.49,19.01|47.48,19.03|47.47,19.05");
      expect(firstRequest.searchParams.get("intermediate_waypoint_mode")).toBe("stopover");
      expect((await request([a, b, d], cookie)).json()).toEqual({ legs: [firstLeg, { distanceMeters: 400, durationSeconds: 240 }] });
      expect(new URL(String(provider.mock.calls[1][0])).searchParams.get("waypoints")).toBe("47.48,19.03|47.48,19.04");
      expect((await request([a, b], cookie, "drive")).json()).toMatchObject({ code: "MAP_BUDGET" });
      expect((await request([a, b, c], cookie)).statusCode).toBe(200);
      expect(provider).toHaveBeenCalledTimes(2);
    } finally {
      await app.close();
      await first.user.deleteMany({ where: { email } });
    }
  });
});
