export class RedirectError extends Error {}

/** Calls a server, and never follows a redirect: it could take the prompt or the key to an address nobody chose. */
export async function requestServer(url: string, init: RequestInit): Promise<Response> {
  const res = await fetch(url, { ...init, redirect: "manual" });
  if (res.status >= 300 && res.status < 400) {
    const from = new URL(url).origin;
    const location = res.headers.get("location");
    const to = location && URL.canParse(location, url) ? new URL(location, url).origin : "another address";
    throw new RedirectError(`${from} redirects to ${to}. Nothing was sent there. If that's the right server, use its address.`);
  }
  return res;
}
