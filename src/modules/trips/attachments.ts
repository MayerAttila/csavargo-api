import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { PrismaClient } from "../../generated/prisma/client.js";
import type { Auth } from "../auth/auth.js";
import { requireSession, unauthorizedSchema } from "../auth/routes.js";
import { plan } from "./routes.js";

const maxBytes = 5 * 1024 * 1024;
const maxFiles = 5;
const maxEncodedLength = 4 * Math.ceil(maxBytes / 3);
const slug = z.string().max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const tripParams = z.object({ slug });
const fileParams = tripParams.extend({ id: z.uuid() });
const target = z.strictObject({ date: z.iso.date().optional(), stopId: z.string().min(1).max(512).optional(),
  travelLeg: z.enum(["arrival", "departure"]).optional(),
}).refine(({ date, stopId, travelLeg }) => travelLeg ? !date && !stopId : Boolean(date && stopId),
  { message: "Choose a program or a travel leg" });
const upload = z.strictObject({ id: z.uuid(), name: z.string().trim().min(1).max(180), data: z.base64().min(1).max(maxEncodedLength) });
const attachment = z.object({ id: z.uuid(), name: z.string(), size: z.number().int().positive() });
const download = z.any().meta({ content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } });
const metadata = { id: true, name: true, size: true } as const;
const error = z.object({ code: z.string(), message: z.string() });
const responses = { 401: unauthorizedSchema, 403: error, 404: error, 503: error };
const routeMeta = { tags: ["Trips"], security: [{ sessionCookie: [] }] };
const unavailable = { code: "ATTACHMENTS_UNAVAILABLE", message: "A csatolmányok jelenleg nem érhetők el." };
const notFound = { code: "ATTACHMENT_NOT_FOUND", message: "A program vagy a csatolmány nem található." };

export function registerTripAttachmentRoutes(app: FastifyInstance, auth: Auth | undefined, prisma: PrismaClient | undefined, webOrigin: string) {
  const routes = app.withTypeProvider<ZodTypeProvider>();
  const origin = new URL(webOrigin).origin;
  async function access(request: FastifyRequest, reply: FastifyReply, write = false) {
    reply.header("cache-control", "private, no-store");
    if (!auth || !prisma) {
      await reply.code(503).send(unavailable);
      return;
    }
    if (write && request.headers.origin && request.headers.origin !== origin) {
      await reply.code(403).send({ code: "INVALID_ORIGIN", message: "Nem engedélyezett kérési forrás." });
      return;
    }
    const session = await requireSession(auth, request, reply);
    if (session) return { prisma, userId: session.user.id };
  }

  routes.get("/api/trips/:slug/attachments", {
    schema: { ...routeMeta, operationId: "listTripStopAttachments", params: tripParams, querystring: target,
      response: { 200: z.array(attachment), ...responses } },
  }, async (request, reply) => {
    const context = await access(request, reply);
    if (!context) return;
    const { prisma, userId } = context;
    const trip = await prisma.tripPlan.findUnique({ where: { userId_slug: { userId, slug: request.params.slug } }, select: { id: true, plan: true } });
    const scope = trip && attachmentScope(trip.plan, request.query);
    if (!trip || !scope) return reply.code(404).send(notFound);
    return prisma.tripStopAttachment.findMany({ where: { userId, tripId: trip.id, ...scope }, select: metadata,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  });

  routes.post("/api/trips/:slug/attachments", {
    bodyLimit: maxEncodedLength + 2048,
    schema: { ...routeMeta, operationId: "uploadTripStopAttachment", params: tripParams, querystring: target, body: upload,
      response: { 201: attachment, 400: error, 409: error, 413: error, ...responses } },
  }, async (request, reply) => {
    const context = await access(request, reply, true);
    if (!context) return;
    const { prisma, userId } = context;
    const { id, data } = request.body;
    const name = Buffer.from(request.body.name).toString().replace(/[\p{Cc}/\\]/gu, "").trim();
    const bytes = Buffer.from(data, "base64");
    if (!name || !bytes.length) return reply.code(400).send({ code: "INVALID_ATTACHMENT", message: "A fájl neve vagy tartalma érvénytelen." });
    if (bytes.length > maxBytes) return reply.code(413).send({ code: "ATTACHMENT_TOO_LARGE", message: "A fájl legfeljebb 5 MB lehet." });
    const result = await prisma.$transaction(async (tx) => {
      const [trip] = await tx.$queryRaw<{ id: string; plan: unknown }[]>`
        SELECT id, plan FROM "TripPlan" WHERE "userId" = ${userId} AND slug = ${request.params.slug} FOR UPDATE
      `;
      const scope = trip && attachmentScope(trip.plan, request.query);
      if (!trip || !scope) return { code: "missing" } as const;
      const where = { userId, tripId: trip.id, ...scope };
      const prior = await tx.tripStopAttachment.findFirst({ where: { ...where, id }, select: metadata });
      if (prior) return { file: prior };
      if (await tx.tripStopAttachment.count({ where }) >= maxFiles) return { code: "limit" } as const;
      const inserted = await tx.tripStopAttachment.createMany({ skipDuplicates: true, data: { ...where, id, name, size: bytes.length, bytes } });
      return inserted.count ? { file: { id, name, size: bytes.length } } : { code: "conflict" } as const;
    });
    if (result.code === "missing") return reply.code(404).send(notFound);
    if (result.code === "limit") return reply.code(409).send({ code: "ATTACHMENT_LIMIT", message: "Legfeljebb 5 fájl csatolható." });
    if (result.code === "conflict") return reply.code(409).send({ code: "ATTACHMENT_CONFLICT", message: "A feltöltés ütközött. Próbáld újra." });
    return reply.code(201).send(result.file);
  });

  routes.get("/api/trips/:slug/attachments/:id", {
    schema: { ...routeMeta, operationId: "downloadTripStopAttachment", params: fileParams,
      response: { 200: download, ...responses } },
  }, async (request, reply) => {
    const context = await access(request, reply);
    if (!context) return;
    const { prisma, userId } = context;
    const { id, slug } = request.params;
    const file = await prisma.tripStopAttachment.findFirst({ where: { id, userId, trip: { slug } }, select: { name: true, bytes: true } });
    if (!file) return reply.code(404).send(notFound);
    const encoded = encodeURIComponent(file.name).replace(/[!'()*]/g, (char) => "%" + char.charCodeAt(0).toString(16));
    return reply.type("application/octet-stream").header("x-content-type-options", "nosniff")
      .header("content-disposition", `attachment; filename="csatolmany"; filename*=UTF-8''${encoded}`).send(Buffer.from(file.bytes));
  });

  routes.delete("/api/trips/:slug/attachments/:id", {
    schema: { ...routeMeta, operationId: "deleteTripStopAttachment", params: fileParams,
      response: { 204: z.null(), ...responses } },
  }, async (request, reply) => {
    const context = await access(request, reply, true);
    if (!context) return;
    const { prisma, userId } = context;
    const { id, slug } = request.params;
    await prisma.tripStopAttachment.deleteMany({ where: { id, userId, trip: { slug } } });
    return reply.code(204).send(null);
  });
}

function attachmentScope(snapshot: unknown, { date, stopId, travelLeg }: z.infer<typeof target>) {
  if (travelLeg) return { travelLeg, stopDate: null, stopId: null };
  if (date && stopId && plan.parse(snapshot).days.find((day) => day.date === date)?.stops.some((stop) => stop.id === stopId)) {
    return { travelLeg: null, stopDate: date, stopId };
  }
}
