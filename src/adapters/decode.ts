import { gunzipSync } from 'node:zlib';

export function maybeGunzip(body: Buffer, headers: Record<string, string>): Buffer {
  const enc = (headers['content-encoding'] ?? '').toLowerCase();
  if (enc.includes('gzip') || (body.length > 2 && body[0] === 0x1f && body[1] === 0x8b)) {
    try { return gunzipSync(body); } catch { return body; }
  }
  return body;
}

/** 표준 base64와 URL-safe base64(패딩 없음 포함) 모두 시도 */
export function tryDecodeBase64(s: string): string | null {
  const t = s.trim();
  if (!/^[A-Za-z0-9+/=_-]+$/.test(t) || t.length < 4) return null;
  const norm = t.replace(/-/g, '+').replace(/_/g, '/');
  const padded = norm + '='.repeat((4 - (norm.length % 4)) % 4);
  try {
    const out = Buffer.from(padded, 'base64').toString('utf8');
    return out.includes('{') || out.includes('[') ? out : null;
  } catch { return null; }
}

export function bodyText(body: Buffer | null, headers: Record<string, string>): string {
  if (!body) return '';
  return maybeGunzip(body, headers).toString('utf8');
}

/** JSONPath-lite: $.a.b[0].c 수준만 지원 (의존성 0) */
export function jsonPathLite(obj: unknown, path: string): unknown {
  if (!path.startsWith('$')) return undefined;
  const parts = path.slice(1).match(/\.([A-Za-z0-9_$]+)|\[(\d+)\]/g) ?? [];
  let cur: any = obj;
  for (const p of parts) {
    if (cur == null) return undefined;
    cur = p.startsWith('.') ? cur[p.slice(1)] : cur[Number(p.slice(1, -1))];
  }
  return cur;
}
