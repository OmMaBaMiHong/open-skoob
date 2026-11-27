import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { GeneralAgentError } from "@skoob/core/db";
import { identityOf, isAdminRequest, requireEntitlement, type RequestIdentity } from "./auth-context.js";
import {
  TemplateResourceBundleSchema,
  type TemplateResourceType,
} from "./template-resource-bundle.js";
import {
  getLatestTemplateResourceCandidate,
  getTemplateResourceDetails,
  listTemplateResources,
  listTemplateResourceCards,
  readTemplateResource,
  retryTemplateResource,
  reviewTemplateResource,
  saveTemplateResource,
  setTemplateResourceVisibility,
  type TemplateResourceGraph,
  type TemplateResource,
  type TemplateResourceVisibility,
} from "./template-resource-store.js";

const UploadSchema = z.object({
  bundle: TemplateResourceBundleSchema,
  originalText: z.string().max(1_600_000).optional(),
  draft: z.boolean().default(false),
  official: z.boolean().default(false),
  assetId: z.string().regex(/^\d+$/u).optional(),
}).strict();
const VisibilitySchema = z.object({ visibility: z.enum(["private", "public"]) }).strict();
const ReviewSchema = z.object({
  reviewStatus: z.enum(["approved", "rejected"]),
  reason: z.string().trim().max(2_000).optional(),
}).strict();

type IdentityResolver = (context: Parameters<typeof identityOf>[0]) => Promise<RequestIdentity>;
type AdminResolver = (context: Parameters<typeof isAdminRequest>[0]) => Promise<boolean>;

const errorBody = (code: string, message: string) => ({ error: { code, message } });
function apiResource(resource: TemplateResource): TemplateResource {
  const { graphId: _graphId, requiredEntitlement: _requiredEntitlement, ...publicFields } = resource as TemplateResource & {
    graphId?: string;
    requiredEntitlement?: string | null;
  };
  return publicFields;
}

function validType(value: string | undefined): value is TemplateResourceType {
  return value === "genre" || value === "agent" || value === "setting";
}

function parseVersion(value: string | undefined): number | undefined | null {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d*$/u.test(value)) return null;
  const version = Number(value);
  return Number.isSafeInteger(version) ? version : null;
}

function publicIdentity(identity: RequestIdentity): string {
  return identity.user?.displayName || identity.user?.username || identity.user?.email?.split("@")[0] || "Creator";
}

export function createTemplateResourceRoutes(options: {
  graph: () => Promise<TemplateResourceGraph>;
  identity?: IdentityResolver;
  isAdmin?: AdminResolver;
}) {
  const app = new Hono();
  const identity = options.identity ?? identityOf;
  const isAdmin = options.isAdmin ?? isAdminRequest;
  app.use("/api/v1/template-resources/*", bodyLimit({ maxSize: 1_600_000 }));

  app.get("/api/v1/template-resources", async (c) => {
    const type = c.req.query("type");
    if (!validType(type)) return c.json(errorBody("INVALID_TYPE", "Choose genre, agent, or setting."), 400);
    const scope = c.req.query("scope") ?? "public";
    if (scope !== "public" && scope !== "mine" && scope !== "admin") {
      return c.json(errorBody("INVALID_SCOPE", "Choose public, mine, or admin."), 400);
    }
    const caller = await identity(c);
    if (scope === "mine" && !caller.userId) return c.json(errorBody("LOGIN_REQUIRED", "Please log in to view your templates."), 401);
    if (scope === "admin" && !await isAdmin(c)) return c.json(errorBody("ADMIN_REQUIRED", "This list is available to platform administrators."), 403);
    const list = c.req.query("summary") === "1" ? listTemplateResourceCards : listTemplateResources;
    const items = await list({ type, scope, userId: caller.userId });
    return c.json({ items });
  });

  app.post("/api/v1/template-resources", async (c) => {
    const parsed = UploadSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(errorBody("INVALID_TEMPLATE_BUNDLE", parsed.error.issues[0]?.message ?? "Invalid template bundle."), 400);
    const caller = await identity(c);
    const requestedOfficial = parsed.data.official;
    const admin = requestedOfficial ? await isAdmin(c) : false;
    if (requestedOfficial && !admin) return c.json(errorBody("ADMIN_REQUIRED", "Only a verified platform administrator can create official resources."), 403);
    if (!requestedOfficial && !caller.userId) return c.json(errorBody("LOGIN_REQUIRED", "Please log in to upload a template."), 401);
    const result = await saveTemplateResource(parsed.data.bundle, {
      ownerId: caller.userId ?? "platform",
      creatorName: requestedOfficial ? "Skoob Platform" : publicIdentity(caller),
      official: requestedOfficial && admin,
      draft: parsed.data.draft,
      assetId: parsed.data.assetId,
      originalText: parsed.data.originalText,
      graph: options.graph,
    });
    if (!result.ok) {
      return c.json({ ...errorBody(result.code, result.message), ...(result.resource ? { resource: apiResource(result.resource) } : {}) }, result.status);
    }
    return c.json({ resource: apiResource(result.resource) }, result.duplicate ? 200 : 201);
  });

  app.get("/api/v1/template-resources/:id/export", async (c) => {
    const caller = await identity(c);
    const admin = await isAdmin(c);
    const version = parseVersion(c.req.query("version"));
    if (version === null) return c.json(errorBody("INVALID_VERSION", "Version must be a positive integer."), 400);
    const resource = await getTemplateResourceDetails(c.req.param("id"), caller.userId, { admin, ...(version ? { version } : {}) });
    if (!resource || resource.state !== "ready") return c.json(errorBody("RESOURCE_NOT_FOUND", "The template does not exist or is not accessible."), 404);
    c.header("Cache-Control", "private, no-store");
    c.header("Content-Disposition", 'attachment; filename="template-resource.json"');
    return c.json(resource.bundle);
  });

  app.get("/api/v1/template-resources/:id", async (c) => {
    const caller = await identity(c);
    const admin = await isAdmin(c);
    const version = parseVersion(c.req.query("version"));
    if (version === null) return c.json(errorBody("INVALID_VERSION", "Version must be a positive integer."), 400);
    const resource = await getTemplateResourceDetails(c.req.param("id"), caller.userId, { admin, ...(version ? { version } : {}) });
    if (!resource) return c.json(errorBody("RESOURCE_NOT_FOUND", "The template does not exist or is not accessible."), 404);
    c.header("Cache-Control", "private, no-store");
    return c.json({ resource: apiResource(resource) });
  });

  app.post("/api/v1/template-resources/:id/retry", async (c) => {
    const caller = await identity(c);
    const admin = await isAdmin(c);
    const candidate = await getLatestTemplateResourceCandidate(c.req.param("id"));
    if (!candidate || (!admin && caller.userId !== candidate.ownerId)) {
      return c.json(errorBody("RESOURCE_NOT_FOUND", "The template does not exist or is not accessible."), 404);
    }
    if (!caller.userId && !admin) return c.json(errorBody("LOGIN_REQUIRED", "Please log in to retry this template."), 401);
    const result = await retryTemplateResource(c.req.param("id"), candidate.ownerId, options.graph, caller.userId ? publicIdentity(caller) : "Skoob Platform");
    if (!result.ok) return c.json({ ...errorBody(result.code, result.message), ...(result.resource ? { resource: apiResource(result.resource) } : {}) }, result.status);
    return c.json({ resource: apiResource(result.resource) });
  });

  app.put("/api/v1/template-resources/:id/visibility", async (c) => {
    const parsed = VisibilitySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(errorBody("INVALID_VISIBILITY", "Choose private or public."), 400);
    const caller = await identity(c);
    const admin = await isAdmin(c);
    const resource = await getTemplateResourceDetails(c.req.param("id"), caller.userId, { admin });
    if (!resource || (!admin && caller.userId !== resource.ownerId)) {
      return c.json(errorBody("RESOURCE_NOT_FOUND", "The template does not exist or is not accessible."), 404);
    }
    let updated;
    try { updated = await setTemplateResourceVisibility(c.req.param("id"), parsed.data.visibility as TemplateResourceVisibility); }
    catch (error) {
      if (error instanceof GeneralAgentError) return c.json(errorBody(error.code, error.message), 422);
      throw error;
    }
    if (!updated) return c.json(errorBody("RESOURCE_NOT_FOUND", "The template does not exist or is not accessible."), 404);
    return c.json({ resource: apiResource(updated) });
  });

  app.put("/api/v1/template-resources/:id/review", async (c) => {
    if (!await isAdmin(c)) return c.json(errorBody("ADMIN_REQUIRED", "Only a platform administrator can review templates."), 403);
    const parsed = ReviewSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(errorBody("INVALID_REVIEW", parsed.error.issues[0]?.message ?? "Choose approved or rejected."), 400);
    let resource;
    try { resource = await reviewTemplateResource(c.req.param("id"), parsed.data.reviewStatus, parsed.data.reason); }
    catch (error) {
      if (error instanceof GeneralAgentError) return c.json(errorBody(error.code, error.message), 422);
      throw error;
    }
    if (!resource) return c.json(errorBody("RESOURCE_NOT_READY_FOR_REVIEW", "Only a resource with a promoted ready version can be reviewed."), 409);
    return c.json({ resource: apiResource(resource) });
  });

  app.post("/api/v1/template-resources/:id/fork", async (c) => {
    const caller = await identity(c);
    if (!caller.userId) return c.json(errorBody("LOGIN_REQUIRED", "Please log in to fork a template."), 401);
    const source = await getTemplateResourceDetails(c.req.param("id"), caller.userId);
    if (!source || source.state !== "ready") return c.json(errorBody("RESOURCE_NOT_FOUND", "The template does not exist or is not accessible."), 404);
    if (source.ownerId === caller.userId) return c.json(errorBody("ALREADY_OWNED", "This template already belongs to you."), 409);
    const bundle = TemplateResourceBundleSchema.parse({
      ...source.bundle,
      sourceId: `fork:${source.slug}:${source.version}`,
    });
    const result = await saveTemplateResource(bundle, {
      ownerId: caller.userId,
      creatorName: publicIdentity(caller),
      draft: false,
      graph: options.graph,
    });
    if (!result.ok) return c.json({ ...errorBody(result.code, result.message), ...(result.resource ? { resource: apiResource(result.resource) } : {}) }, result.status);
    return c.json({ resource: apiResource(result.resource) }, result.duplicate ? 200 : 201);
  });

  app.post("/api/v1/template-resources/:id/use", async (c) => {
    const caller = await identity(c);
    if (!caller.userId) return c.json(errorBody("LOGIN_REQUIRED", "Please log in to use a template."), 401);
    const body = z.object({ version: z.number().int().positive() }).strict().safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json(errorBody("INVALID_VERSION", "Provide the positive version number to use."), 400);
    const resource = await readTemplateResource(c.req.param("id"), caller.userId, body.data.version);
    if (!resource) return c.json(errorBody("RESOURCE_NOT_FOUND", "The template does not exist or is not accessible."), 404);
    if (resource.requiredEntitlement && resource.ownerId !== caller.userId) {
      const denial = await requireEntitlement(c, resource.requiredEntitlement);
      if (denial) return denial;
    }
    c.header("Cache-Control", "private, no-store");
    return c.json({
      reference: {
        id: `template-resource:${resource.assetId}:${body.data.version}`,
        assetId: resource.assetId,
        version: body.data.version,
        type: resource.type,
        name: resource.name,
      },
      content: resource.bundle.content,
      bundle: resource.bundle,
    });
  });

  return app;
}
