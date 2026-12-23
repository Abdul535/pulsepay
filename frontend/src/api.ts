// Thin API client. The dashboard is an internal ops tool, so it uses the admin key and
// picks the tenant via X-Tenant-Id.
export const ADMIN_KEY = import.meta.env.VITE_ADMIN_KEY ?? 'admin_demo_key';
const BASE = '/api';

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown; tenant?: string; headers?: Record<string, string>; form?: FormData } = {}): Promise<T> {
  const headers: Record<string, string> = { 'x-api-key': ADMIN_KEY, ...(opts.headers ?? {}) };
  if (opts.tenant) headers['x-tenant-id'] = opts.tenant;
  let body: BodyInit | undefined;
  if (opts.form) body = opts.form;
  else if (opts.body !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(opts.body); }
  const res = await fetch(BASE + path, { method: opts.method ?? 'GET', headers, body });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(data?.error?.message ?? `HTTP ${res.status}`);
  return data;
}

export const fileUrl = (path: string) => `${BASE}${path}${path.includes('?') ? '&' : '?'}api_key=${encodeURIComponent(ADMIN_KEY)}`;

export const money = (cents: number | null | undefined) =>
  cents == null ? '-' : (cents / 100).toLocaleString(undefined, { style: 'currency', currency: 'USD' });
export const num = (n: number | null | undefined) => (n == null ? '-' : n.toLocaleString());
