// Egykattintásos leiratkozás (RFC 8058): a böngésző CORS miatt nem tudja közvetlenül elküldeni,
// ezért a kapu mögötti függvény küldi el a POST-ot a levél List-Unsubscribe címére.
const BLOCKED_HOST = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.|\[|.*\.local$|.*\.internal$)/i;

export async function onRequestPost({ request }) {
  let url;
  try {
    ({ url } = await request.json());
    url = new URL(url);
  } catch {
    return Response.json({ ok: false, error: 'Hibás kérés' }, { status: 400 });
  }
  if (url.protocol !== 'https:' || BLOCKED_HOST.test(url.hostname) || /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname)) {
    return Response.json({ ok: false, error: 'Csak nyilvános https cím engedélyezett' }, { status: 400 });
  }
  try {
    const res = await fetch(url.toString(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'gclean-unsubscribe/1.0' },
      body: 'List-Unsubscribe=One-Click',
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
    });
    return Response.json({ ok: res.ok, status: res.status });
  } catch (e) {
    return Response.json({ ok: false, error: String(e && e.message || e) }, { status: 502 });
  }
}
