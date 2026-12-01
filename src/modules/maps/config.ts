import { z } from "zod";

const envSchema = z.object({
  GEOAPIFY_SEARCH_KEY: z.string().trim().min(1),
  GEOAPIFY_DAILY_CREDITS: z.coerce.number().int().min(2).max(100_000_000).default(1500),
});

export function readMapConfig(env: NodeJS.ProcessEnv) {
  const result = envSchema.safeParse(env);
  const search = env.GEOAPIFY_SEARCH_ENABLED !== "false" && result.success
    ? { token: result.data.GEOAPIFY_SEARCH_KEY, requestBudget: Math.floor(result.data.GEOAPIFY_DAILY_CREDITS * 0.8) }
    : undefined;
  return { search };
}

export type MapConfig = ReturnType<typeof readMapConfig>;
export type SearchConfig = NonNullable<MapConfig["search"]>;
