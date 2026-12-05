const DEFAULT_UPSTREAM_ORIGIN = 'https://vidyut-api-f4fwgqave3epbgan.indiasouthcentral-01.azurewebsites.net';
const DEFAULT_ALLOWED_HEADERS = 'Authorization, X-Device-Key, X-Campus-Domain, X-Vidyut-App-Platform, Content-Type';

function buildCorsHeaders(request) {
  const origin = request.headers.get('Origin');
  const requestedHeaders = request.headers.get('Access-Control-Request-Headers');
  const headers = new Headers();
  headers.set('Access-Control-Allow-Origin', origin || '*');
  if (origin) {
    headers.set('Vary', 'Origin');
  }
  headers.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
  headers.set('Access-Control-Allow-Headers', requestedHeaders || DEFAULT_ALLOWED_HEADERS);
  headers.set('Access-Control-Expose-Headers', 'Content-Disposition, Content-Type');
  headers.set('Access-Control-Max-Age', '86400');
  return headers;
}

function buildUpstreamHeaders(request, upstreamUrl) {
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
  return headers;
}

export default {
  async fetch(request, env) {
    const corsHeaders = buildCorsHeaders(request);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const upstreamOrigin = (env?.UPSTREAM_ORIGIN || DEFAULT_UPSTREAM_ORIGIN).replace(/\/+$/, '');
    const incomingUrl = new URL(request.url);
    const upstreamUrl = new URL(`${incomingUrl.pathname}${incomingUrl.search}`, upstreamOrigin);

    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    const upstreamRequest = new Request(upstreamUrl.toString(), {
      method: request.method,
      headers: buildUpstreamHeaders(request, upstreamUrl),
      body: hasBody ? request.body : undefined,
      redirect: 'manual',
    });

    try {
      const upstreamResponse = await fetch(upstreamRequest);
      const responseHeaders = new Headers(upstreamResponse.headers);
      for (const [key, value] of corsHeaders.entries()) {
        responseHeaders.set(key, value);
      }
      responseHeaders.set('X-Vidyut-Proxy', 'cloudflare-worker');
      return new Response(upstreamResponse.body, {
        status: upstreamResponse.status,
        statusText: upstreamResponse.statusText,
        headers: responseHeaders,
      });
    } catch (error) {
      const errorHeaders = new Headers(corsHeaders);
      errorHeaders.set('Content-Type', 'application/json');
      return new Response(
        JSON.stringify({
          detail: 'Upstream API is unreachable from Cloudflare Worker proxy.',
          error: error?.message || 'Upstream fetch failed',
        }),
        { status: 502, headers: errorHeaders },
      );
    }
  },

  async scheduled(event, env, ctx) {
    const upstreamOrigin = (env?.UPSTREAM_ORIGIN || DEFAULT_UPSTREAM_ORIGIN).replace(/\/+$/, '');
    const warmUrl = `${upstreamOrigin}/api/hostels`;
    ctx.waitUntil(
      fetch(warmUrl, {
        method: 'GET',
        headers: {
          'X-Campus-Domain': 'svnitcampus.in',
          'User-Agent': 'vidyut-keep-warm-cron/1.0',
        },
      })
        .then(async (response) => {
          await response.body?.cancel?.();
        })
        .catch(() => {}),
    );
  },
};
