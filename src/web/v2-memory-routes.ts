import {
  listMemoryRevisions,
  patchMemoryDoc,
  PersonalMemoryStore,
  rollbackMemoryDoc,
  TopicWriteLockedError,
  type MemoryActor,
  type MemoryPatchOperation,
  type MemoryResource,
} from "../personal-agent/memory";
import {
  parseMemoryDocKey,
  RESOURCE_MAX_BYTES,
  type MemoryDocument,
} from "../personal-agent/memory-markdown";
import { tableExists } from "../shared/sqlite-helpers";
import {
  requireOperatorMutationAuth,
  verifyOperatorSession,
} from "./auth-middleware";
import type { V2ApiRouteContext } from "./v2-api-routes";

function jsonRes(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function readJsonObject(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const raw = await req.json();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    return raw as Record<string, unknown>;
  } catch {
    return null;
  }
}

function resolveMemoryActor(raw: unknown, fallback: string): MemoryActor {
  return raw === "agent" || raw === "owner" ? raw : fallback === "agent" ? "agent" : "owner";
}

function memoryRejectStatus(reason: string): number {
  if (reason === "not_found" || reason === "revision_not_found") return 404;
  if (reason === "too_large") return 413;
  return reason === "writes_disabled" ? 403 : 400;
}

function mapMemoryWriteResponse(
  work: () => ReturnType<typeof patchMemoryDoc> | ReturnType<typeof rollbackMemoryDoc>,
): Response {
  try {
    const result = work();
    if (result.ok) return jsonRes(result, 200);
    if (result.status === "conflict") return jsonRes({ ...result, error: "revision_conflict" }, 409);
    return jsonRes({ ...result, error: result.reason }, memoryRejectStatus(result.reason));
  } catch (err) {
    if (err instanceof TopicWriteLockedError) {
      return jsonRes({ ok: false, error: "topic_write_locked", code: err.code, topicId: err.topicId, message: err.message }, 403);
    }
    throw err;
  }
}

export async function handleMemoryPatch(req: Request, ctx: V2ApiRouteContext): Promise<Response> {
  const auth = requireOperatorMutationAuth(req, ctx.auth);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return jsonRes({ ok: false, error: "invalid_json_body" }, 400);

  const docKey = typeof body.docKey === "string" ? body.docKey.trim() : "";
  const expectedRevision = body.expectedRevision;
  if (!docKey || (typeof expectedRevision !== "number" && typeof expectedRevision !== "string")) {
    return jsonRes({ ok: false, error: "missing_docKey_or_expectedRevision" }, 400);
  }
  return mapMemoryWriteResponse(() =>
    patchMemoryDoc(ctx.db, {
      docKey,
      expectedRevision,
      operations: Array.isArray(body.operations) ? (body.operations as MemoryPatchOperation[]) : undefined,
      operation: body.operation && typeof body.operation === "object" ? (body.operation as MemoryPatchOperation) : undefined,
      actor: resolveMemoryActor(body.actor, auth.session.actor),
      summary: typeof body.summary === "string" ? body.summary : undefined,
      maxBytes: typeof body.maxBytes === "number" ? body.maxBytes : undefined,
      createIfMissing: typeof body.createIfMissing === "boolean" ? body.createIfMissing : undefined,
      title: typeof body.title === "string" ? body.title : undefined,
      nowIso: ctx.nowIso?.(),
    }),
  );
}

export function handleMemoryRevisions(req: Request, url: URL, ctx: V2ApiRouteContext): Response {
  const session = verifyOperatorSession(req, ctx.auth);
  if (!session.ok) return jsonRes({ ok: false, error: "unauthorized", reason: session.reason }, 401);
  const docKey = url.searchParams.get("docKey")?.trim() ?? "";
  if (!docKey) return jsonRes({ ok: false, error: "missing_docKey" }, 400);

  const rawLimit = url.searchParams.get("limit");
  const limit = rawLimit !== null ? Number(rawLimit) : undefined;
  if (limit !== undefined && (!Number.isFinite(limit) || limit < 1)) {
    return jsonRes({ ok: false, error: "invalid_limit" }, 400);
  }
  return jsonRes({ ok: true, docKey, revisions: listMemoryRevisions(ctx.db, docKey, limit) }, 200);
}

export async function handleMemoryRollback(req: Request, ctx: V2ApiRouteContext): Promise<Response> {
  const auth = requireOperatorMutationAuth(req, ctx.auth);
  if (!auth.ok) return auth.response;
  const body = await readJsonObject(req);
  if (!body) return jsonRes({ ok: false, error: "invalid_json_body" }, 400);

  const docKey = typeof body.docKey === "string" ? body.docKey.trim() : "";
  const toRevision = body.toRevision;
  if (!docKey || (typeof toRevision !== "number" && typeof toRevision !== "string")) {
    return jsonRes({ ok: false, error: "missing_docKey_or_toRevision" }, 400);
  }
  return mapMemoryWriteResponse(() =>
    rollbackMemoryDoc(ctx.db, {
      docKey,
      toRevision,
      expectedRevision:
        typeof body.expectedRevision === "number" || typeof body.expectedRevision === "string"
          ? body.expectedRevision
          : undefined,
      actor: resolveMemoryActor(body.actor, auth.session.actor),
      summary: typeof body.summary === "string" ? body.summary : undefined,
      nowIso: ctx.nowIso?.(),
    }),
  );
}

const VALID_MEMORY_RESOURCES: readonly MemoryResource[] = [
  "profile",
  "soul",
  "memory",
  "goals",
  "upcoming",
  "topics",
];
const VALID_MEMORY_RESOURCE_SET = new Set<string>(VALID_MEMORY_RESOURCES);

function isMemoryResource(value: string): value is MemoryResource {
  return VALID_MEMORY_RESOURCE_SET.has(value);
}

function defaultIdForMemoryResource(resource: MemoryResource): string {
  return resource === "profile" ? "owner" : "default";
}

function serializeMemoryDocSummary(doc: MemoryDocument) {
  return {
    resource: doc.resource,
    id: doc.id,
    docKey: `${doc.resource}/${doc.id}`,
    title: doc.title,
    summary: doc.summary,
    revision: doc.revision,
    bytes: doc.bytes,
    maxBytes: doc.maxBytes,
    agentWrites: doc.agentWrites,
    updatedAt: doc.updatedAt,
    ...(doc.verifiedAt ? { verifiedAt: doc.verifiedAt } : {}),
    ...(doc.verifiedBy ? { verifiedBy: doc.verifiedBy } : {}),
  };
}

export function handleMemoryDoc(req: Request, url: URL, ctx: V2ApiRouteContext): Response {
  const session = verifyOperatorSession(req, ctx.auth);
  if (!session.ok) return jsonRes({ ok: false, error: "unauthorized", reason: session.reason }, 401);

  const rawDocKey = url.searchParams.get("docKey")?.trim() ?? "";
  const rawResource = url.searchParams.get("resource")?.trim() ?? "";

  if (rawResource && !isMemoryResource(rawResource)) {
    return jsonRes(
      {
        ok: false,
        error: "invalid_memory_resource",
        resource: rawResource,
        allowedResources: VALID_MEMORY_RESOURCES,
      },
      400,
    );
  }

  if (!tableExists(ctx.db, "personal_memory_docs")) {
    const fallbackResource: MemoryResource = rawResource && isMemoryResource(rawResource) ? rawResource : "profile";
    const fallbackDocKey = rawDocKey || `${fallbackResource}/${defaultIdForMemoryResource(fallbackResource)}`;
    const emptyResources = Object.fromEntries(VALID_MEMORY_RESOURCES.map((r) => [r, []]));
    return jsonRes(
      {
        ok: true,
        resource: fallbackResource,
        docKey: fallbackDocKey,
        revision: 1,
        content: "",
        maxBytes: RESOURCE_MAX_BYTES[fallbackResource],
        bytes: 0,
        revisions: [],
        ...(rawResource ? { documents: [] } : { resources: emptyResources, documents: [] }),
      },
      200,
    );
  }

  const store = new PersonalMemoryStore(ctx.db);
  store.ensureCoreDocuments();

  const resources = {} as Record<MemoryResource, ReturnType<typeof serializeMemoryDocSummary>[]>;
  const allDocuments: ReturnType<typeof serializeMemoryDocSummary>[] = [];
  for (const resName of VALID_MEMORY_RESOURCES) {
    const list = store.list(resName).map(serializeMemoryDocSummary);
    resources[resName] = list;
    allDocuments.push(...list);
  }

  if (rawResource && isMemoryResource(rawResource)) {
    const resourceDocs = store.list(rawResource);
    let targetId: string | null = null;
    if (rawDocKey) {
      const parsed = parseMemoryDocKey(rawDocKey);
      if (parsed && parsed.resource === rawResource) {
        targetId = parsed.id;
      } else if (rawDocKey.startsWith(`${rawResource}/`)) {
        targetId = rawDocKey.slice(rawResource.length + 1);
      } else {
        targetId = rawDocKey;
      }
    }
    const doc =
      (targetId ? store.get(rawResource, targetId) : null)
      ?? store.get(rawResource, defaultIdForMemoryResource(rawResource))
      ?? resourceDocs[0]
      ?? null;
    const canonicalDocKey = doc
      ? `${doc.resource}/${doc.id}`
      : `${rawResource}/${targetId || defaultIdForMemoryResource(rawResource)}`;
    const revisions = listMemoryRevisions(ctx.db, canonicalDocKey, 20);
    return jsonRes(
      {
        ok: true,
        resource: rawResource,
        docKey: canonicalDocKey,
        revision: doc?.revision ?? 1,
        content: doc?.text ?? "",
        maxBytes: doc?.maxBytes ?? RESOURCE_MAX_BYTES[rawResource],
        bytes: doc ? doc.bytes : 0,
        ...(doc?.verifiedAt ? { verifiedAt: doc.verifiedAt } : {}),
        ...(doc?.verifiedBy ? { verifiedBy: doc.verifiedBy } : {}),
        revisions,
        resources,
        documents: resourceDocs.map(serializeMemoryDocSummary),
      },
      200,
    );
  }

  // Aggregate all 6 legal memory resources when ?resource is omitted
  const documents = allDocuments;

  const parsedDocKey = rawDocKey ? parseMemoryDocKey(rawDocKey) : { resource: "profile" as const, id: "owner" };
  if (rawDocKey && !parsedDocKey) {
    return jsonRes(
      {
        ok: false,
        error: "invalid_memory_doc_key",
        docKey: rawDocKey,
        allowedResources: VALID_MEMORY_RESOURCES,
      },
      400,
    );
  }
  const selectedResource: MemoryResource = parsedDocKey?.resource ?? "profile";
  const selectedId = parsedDocKey?.id ?? "owner";
  const doc = store.get(selectedResource, selectedId) ?? store.get("profile", "owner");
  const canonicalDocKey = doc ? `${doc.resource}/${doc.id}` : `${selectedResource}/${selectedId}`;
  const revisions = listMemoryRevisions(ctx.db, canonicalDocKey, 20);
  return jsonRes(
    {
      ok: true,
      resource: doc?.resource ?? selectedResource,
      docKey: canonicalDocKey,
      revision: doc?.revision ?? 1,
      content: doc?.text ?? "",
      maxBytes: doc?.maxBytes ?? RESOURCE_MAX_BYTES[selectedResource],
      bytes: doc ? doc.bytes : 0,
      revisions,
      resources,
      documents,
    },
    200,
  );
}

