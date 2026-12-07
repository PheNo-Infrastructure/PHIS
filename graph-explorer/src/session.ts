// Who a request is made as. By default that is the person whose PHIS login cookie came with it; only PHIS_AUTH=service
// (local development, tests, CI) makes the server use one shared account instead.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

export const serviceMode = () => process.env.PHIS_AUTH === "service";

export type Session = { token: string; account: string; email: string; name: string; expires: number; rights: boolean };

const context = new AsyncLocalStorage<Session>();
export const runAs = <T>(s: Session, fn: () => T): T => context.run(s, fn);
export const currentSession = () => context.getStore();
// For anything kept between requests that holds PHIS data: one account must never be served another's.
export const accountKey = (key: string) => `${currentSession()?.account ?? ""}\n${key}`;

export function cookieToken(header: string | undefined): string | null {
  for (const part of (header ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === "opensilex-token") return part.slice(at + 1).trim() || null;
  }
  return null;
}

// A positive answer is kept briefly so a page's burst of requests costs PHIS one check. Signing out removes the cookie,
// so this delays nothing in a browser.
const OK_MS = 10_000;
const checked = new Map<string, number>(); // SHA-256 of the token -> when PHIS last accepted it
export const forgetChecks = () => checked.clear();

// The session for a token PHIS accepts, else null; throws when PHIS can't say. The token's claims are only read here and
// only trusted after PHIS has accepted it. A forged or expired token answers 200 "anonymous", a signed-out user 403.
export async function checkToken(token: string, apiHost: string): Promise<Session | null> {
  let session: Session;
  try {
    const c = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    if (!c.sub || !(c.exp > Date.now() / 1000)) return null;
    session = { token, account: String(c.sub), email: String(c.email ?? ""), name: String(c.name ?? c.email ?? ""), expires: Number(c.exp), rights: c.is_admin === true || (Array.isArray(c.credentials_list) && c.credentials_list.length > 0) };
  } catch {
    return null;
  }
  const key = createHash("sha256").update(token).digest("hex");
  if (Date.now() - (checked.get(key) ?? 0) < OK_MS) return session;
  const res = await fetch(`${apiHost}/vuejs/user_config`, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 401 || res.status === 403) return null;
  if (!res.ok) throw new Error(`Can't reach PHIS to check the sign-in (${res.status}).`);
  if (((await res.json()) as { result?: { userIsAnonymous?: boolean } }).result?.userIsAnonymous !== false) return null;
  for (const [k, at] of checked) if (Date.now() - at >= OK_MS) checked.delete(k);
  checked.set(key, Date.now());
  return session;
}
