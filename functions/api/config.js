// A Google OAuth kliens-azonosító (nem titok) a Pages-projekt GOOGLE_CLIENT_ID környezeti változójából.
export function onRequestGet({ env }) {
  return Response.json(
    { clientId: env.GOOGLE_CLIENT_ID || null },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
