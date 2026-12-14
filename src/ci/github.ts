import { findStickyComment, IssueComment } from './pr-comment';

export interface UpsertResult {
  status: 'created' | 'updated' | 'skipped';
  reason?: string;
  commentId?: number;
}

export interface UpsertOptions {
  token?: string;
  /** "owner/repo" */
  repository?: string;
  prNumber?: number;
  body: string;
  apiUrl?: string;
  fetchFn?: typeof fetch;
}

/**
 * sticky PR 코멘트 upsert.
 * 토큰·저장소·PR 번호가 없거나(포크 PR 등) 권한이 거부되면(401/403/404)
 * 실패로 만들지 않고 skipped로 돌려준다 — 외부 기여 PR이 코멘트 때문에 빨개지면 안 된다(명세 §6.4-6).
 */
export async function upsertPrComment(opts: UpsertOptions): Promise<UpsertResult> {
  const { token, repository, prNumber, body } = opts;
  if (!token) return { status: 'skipped', reason: '토큰 없음 (포크 PR이거나 GITHUB_TOKEN 미전달)' };
  if (!repository || !prNumber) return { status: 'skipped', reason: '저장소/PR 번호를 알 수 없음 (PR 이벤트가 아님)' };
  const api = (opts.apiUrl ?? 'https://api.github.com').replace(/\/$/, '');
  const doFetch = opts.fetchFn ?? fetch;
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'content-type': 'application/json',
    'x-github-api-version': '2022-11-28',
  };
  try {
    let existing: IssueComment | null = null;
    for (let page = 1; page <= 5 && !existing; page++) {
      const res = await doFetch(`${api}/repos/${repository}/issues/${prNumber}/comments?per_page=100&page=${page}`, { headers });
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        return { status: 'skipped', reason: `코멘트 조회 권한 없음 (HTTP ${res.status})` };
      }
      if (!res.ok) return { status: 'skipped', reason: `코멘트 조회 실패 (HTTP ${res.status})` };
      const comments = (await res.json()) as IssueComment[];
      existing = findStickyComment(comments);
      if (comments.length < 100) break;
    }
    const url = existing
      ? `${api}/repos/${repository}/issues/comments/${existing.id}`
      : `${api}/repos/${repository}/issues/${prNumber}/comments`;
    const res = await doFetch(url, { method: existing ? 'PATCH' : 'POST', headers, body: JSON.stringify({ body }) });
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      return { status: 'skipped', reason: `코멘트 쓰기 권한 없음 (HTTP ${res.status}, 포크 PR 가능성)` };
    }
    if (!res.ok) return { status: 'skipped', reason: `코멘트 쓰기 실패 (HTTP ${res.status})` };
    const created = (await res.json().catch(() => ({}))) as { id?: number };
    return { status: existing ? 'updated' : 'created', commentId: created.id ?? existing?.id };
  } catch (e) {
    return { status: 'skipped', reason: `네트워크 오류: ${(e as Error).message}` };
  }
}

/** GitHub Actions 환경변수에서 PR 번호 찾기. 못 찾으면 undefined. */
export function prNumberFromEnv(env: NodeJS.ProcessEnv, readFile: (p: string) => string): number | undefined {
  if (env.EVENTPROOF_PR_NUMBER) {
    const n = Number(env.EVENTPROOF_PR_NUMBER);
    if (Number.isInteger(n) && n > 0) return n;
  }
  const ref = /^refs\/pull\/(\d+)\//.exec(env.GITHUB_REF ?? '');
  if (ref) return Number(ref[1]);
  if (env.GITHUB_EVENT_PATH) {
    try {
      const payload = JSON.parse(readFile(env.GITHUB_EVENT_PATH)) as { pull_request?: { number?: number }; number?: number };
      return payload.pull_request?.number ?? payload.number;
    } catch { /* 이벤트 파일이 없거나 형식이 다르면 PR이 아닌 것으로 본다 */ }
  }
  return undefined;
}
