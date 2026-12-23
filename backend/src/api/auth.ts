import type { FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { db } from '../db';
import { tenants } from '../schema';
import { config } from '../config';

/**
 * API-key auth.
 *  - Tenant key (X-Api-Key: pk_acme_demo): acts as that tenant only.
 *  - Admin key (dashboard): may act as any tenant by sending X-Tenant-Id, and use /admin + /system.
 */
export type Principal = { tenantId: string | null; admin: boolean };
declare module 'fastify' { interface FastifyRequest { principal: Principal } }

// API key -> tenant, cached in memory for 60s so a request doesn't need a DB round-trip just to
// authenticate. Trade-off: a revoked key keeps working for up to 60s in each API process.
const keyCache = new Map<string, { tenantId: string; at: number }>();

async function tenantForKey(key: string): Promise<string | null> {
  const hit = keyCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.tenantId;
  const [t] = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.apiKey, key));
  if (!t) return null;
  keyCache.set(key, { tenantId: t.id, at: Date.now() });
  return t.id;
}

export class HttpError extends Error {
  constructor(public statusCode: number, public code: string, message: string) { super(message); }
}

export async function authenticate(req: FastifyRequest) {
  // ?api_key= exists only so the dashboard's error-report download can be a plain link (demo shortcut,
  // see README). Production would use a short-lived signed URL instead.
  const key = (req.headers['x-api-key'] as string) ?? (req.query as any)?.api_key;
  if (!key) throw new HttpError(401, 'unauthorized', 'missing X-Api-Key');
  if (key === config.adminApiKey) {
    // Admin acts as whichever tenant X-Tenant-Id names, or no tenant (admin-only routes).
    req.principal = { admin: true, tenantId: (req.headers['x-tenant-id'] as string) ?? null };
    return;
  }
  const tenantId = await tenantForKey(key);
  if (!tenantId) throw new HttpError(401, 'unauthorized', 'invalid API key');
  req.principal = { admin: false, tenantId };
}

/** For /tenants/:id/* routes: the caller must be that tenant (or admin). */
export function assertTenant(req: FastifyRequest, tenantId: string) {
  if (req.principal.admin) return;
  if (req.principal.tenantId !== tenantId) throw new HttpError(403, 'forbidden', 'cannot access another tenant');
}

export function requireAdmin(req: FastifyRequest) {
  if (!req.principal.admin) throw new HttpError(403, 'forbidden', 'admin key required');
}

/** For tenant-less routes like POST /transfers: which tenant is acting? */
export function actingTenant(req: FastifyRequest): string {
  const t = req.principal.tenantId;
  if (!t) throw new HttpError(400, 'tenant_required', 'admin calls must send X-Tenant-Id');
  return t;
}

/** Required on every money-moving POST, so a client can safely retry after a timeout. */
export function idempotencyKey(req: FastifyRequest): string {
  const k = req.headers['idempotency-key'];
  if (typeof k !== 'string' || !k || k.length > 255) {
    throw new HttpError(400, 'idempotency_key_required', 'Idempotency-Key header (1-255 chars) is required');
  }
  return k;
}

