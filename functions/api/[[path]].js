const DEFAULT_UPSTREAM_ORIGIN = 'https://vidyut-api-f4fwgqave3epbgan.indiasouthcentral-01.azurewebsites.net';

export async function onRequest(context) {
  const { request, env } = context;

  if (request.method === 'OPTIONS') {
    const requestedHeaders = request.headers.get('Access-Control-Request-Headers');
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': request.headers.get('Origin') || '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': requestedHeaders || 'Authorization, X-Device-Key, X-Campus-Domain, X-Vidyut-App-Platform, Content-Type',
        'Access-Control-Max-Age': '86400',
      },
    });
  }

  const upstreamOrigin = (env?.API_UPSTREAM_ORIGIN || DEFAULT_UPSTREAM_ORIGIN).replace(/\/+$/, '');
  const incomingUrl = new URL(request.url);
  const upstreamUrl = new URL(`${incomingUrl.pathname}${incomingUrl.search}`, upstreamOrigin);

  const headers = new Headers();
  for (const [key, value] of request.headers.entries()) {
    const lower = key.toLowerCase();
    if (lower === 'host' || lower === 'connection' || lower === 'content-length') {
      continue;
    }
    headers.set(key, value);
  }
  headers.set('Host', upstreamUrl.host);
  if (!headers.get('X-Campus-Domain')) {
    headers.set('X-Campus-Domain', 'svnitcampus.in');
  }
  const clientIp = request.headers.get('CF-Connecting-IP');
  if (clientIp) {
    const existing = headers.get('X-Forwarded-For');
    headers.set('X-Forwarded-For', existing ? `${existing}, ${clientIp}` : clientIp);
  }

  const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
  try {
    const upstreamResponse = await fetch(upstreamUrl.toString(), {
      method: request.method,
      headers,
      body: hasBody ? request.body : undefined,
      redirect: 'manual',
    });
    const responseHeaders = new Headers(upstreamResponse.headers);
    responseHeaders.set('X-Vidyut-Proxy', 'cloudflare-pages-function');
    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  } catch (error) {
    return new Response(
      JSON.stringify({
        detail: 'Same-origin API proxy could not reach upstream.',
        error: error?.message || 'Upstream fetch failed',
      }),
      {
        status: 502,
        headers: { 'Content-Type': 'application/json' },
      },
    );
  }
}
