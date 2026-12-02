import { z } from "zod";

export const categories = {
  tourist_attraction: { label: "Látnivalók", provider: "tourism.attraction" },
  museum: { label: "Múzeumok", provider: "entertainment.museum" },
  restaurant: { label: "Éttermek", provider: "catering.restaurant" },
  coffee_shop: { label: "Kávézók", provider: "catering.cafe" },
  park: { label: "Parkok", provider: "leisure.park" },
  lodging: { label: "Szállások", provider: "accommodation" },
  parking_lot: { label: "Parkolók", provider: "parking" },
  supermarket: { label: "Élelmiszerboltok", provider: "commercial.supermarket" },
  pharmacy: { label: "Gyógyszertárak", provider: "healthcare.pharmacy" },
  playground: { label: "Játszóterek", provider: "leisure.playground" },
};

const upstreamFeature = z.object({
  geometry: z.object({ type: z.literal("Point"), coordinates: z.tuple([z.number(), z.number()]) }).optional().catch(undefined),
  properties: z.object({
    place_id: z.string().min(1).max(512),
    lon: z.number().optional(), lat: z.number().optional(),
    name: z.string().optional(), address_line1: z.string().optional(), address_line2: z.string().optional(),
    category: z.string().optional().catch(undefined),
    result_type: z.string().optional().catch(undefined),
    city: z.string().optional(), town: z.string().optional(), village: z.string().optional(),
    street: z.string().optional().catch(undefined),
    formatted: z.string().optional(),
    website: z.string().optional().catch(undefined),
    opening_hours: z.string().optional().catch(undefined),
    contact: z.object({ phone: z.string().optional() }).optional().catch(undefined),
    datasource: z.object({ raw: z.record(z.string(), z.unknown()).optional() }).optional().catch(undefined),
  }),
});
const upstream = z.object({ features: z.array(z.unknown()) });

export function geoapifyFeatures(payload: unknown, { categoryResults = false, accommodationOnly = false, settlementsOnly = false } = {}) {
  return upstream.parse(payload).features.flatMap((item) => {
    const checked = upstreamFeature.safeParse(item);
    if (!checked.success) return [];
    const { geometry, properties } = checked.data;
    if (accommodationOnly && properties.category !== "accommodation" && !properties.category?.startsWith("accommodation.")) return [];
    if (settlementsOnly && properties.result_type !== "city") return [];
    const raw = properties.datasource?.raw;
    const locality = properties.city ?? properties.town ?? properties.village;
    const addressLine = properties.address_line1?.trim();
    const formatted = properties.formatted?.trim();
    const fallback = categoryResults
      ? [addressLine, properties.street?.trim(), formatted].find((address) =>
        address && address.toLocaleLowerCase("hu") !== locality?.trim().toLocaleLowerCase("hu"))
      : addressLine || formatted;
    const name = properties.name?.trim() || fallback;
    const point = geometry?.coordinates ?? (properties.lon !== undefined && properties.lat !== undefined ? [properties.lon, properties.lat] : undefined);
    if (!name || !point) return [];
    return [{ geometry: { type: "Point", coordinates: point }, properties: {
      place_id: properties.place_id, name, full_address: properties.formatted,
      place_formatted: properties.address_line2,
      context: locality ? { locality: { name: locality } } : undefined,
      metadata: {
        website: properties.website ?? raw?.website,
        phone: properties.contact?.phone ?? raw?.phone,
        opening_hours_text: properties.opening_hours ?? raw?.opening_hours,
      },
    } }];
  });
}
