// The sender page's only network access: POST /api/v1/ops/secret_* with the session cookie. `X-Brain-Client` and the
// browser's same Origin pass the server's CSRF check, as in the app's client (web/src/api/client.ts).
export type ApiResult<T> = { ok: true; result: T } | { ok: false; status: number; code: string };
export type Call = <T>(op: string, input: object) => Promise<ApiResult<T>>;

export const call: Call = async <T>(op: string, input: object): Promise<ApiResult<T>> => {
  let res: Response;
  try {
    res = await fetch(`/api/v1/ops/${op}`, {
      method: 'POST',
      headers: { 'X-Brain-Client': 'brain-web', 'Content-Type': 'application/json', Accept: 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store',
      body: JSON.stringify(input),
    });
  } catch {
    return { ok: false, status: 0, code: 'network' };
  }
  try {
    const env = (await res.json()) as { ok?: boolean; result?: T; error?: { code?: string } };
    if (env.ok === true) return { ok: true, result: env.result as T };
    return { ok: false, status: res.status, code: env.error?.code ?? 'internal' };
  } catch {
    return { ok: false, status: res.status, code: 'internal' };
  }
};
