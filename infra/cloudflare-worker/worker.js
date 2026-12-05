const DEFAULT_UPSTREAM_ORIGIN = 'https://vidyut-api-f4fwgqave3epbgan.indiasouthcentral-01.azurewebsites.net';
const DEFAULT_ALLOWED_HEADERS = 'Authorization, X-Device-Key, X-Campus-Domain, X-Vidyut-App-Platform, X-Idempotency-Key, Content-Type';
const CACHEABLE_PUBLIC_PATHS = new Set(['/api/hostels', '/api/tenant', '/api/notices', '/api/mess']);
const EDGE_CACHE_TTL_SECONDS = 300;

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
  headers.set('Access-Control-Expose-Headers', 'Content-Disposition, Content-Type, X-Vidyut-Cache');
  headers.set('Access-Control-Max-Age', '86400');
  return headers;
}

function resolveCampusDomainHeader(request) {
  return (request.headers.get('X-Campus-Domain') || 'svnitcampus.in')
    .trim()
    .toLowerCase()
    .replace(/\.+$/, '') || 'svnitcampus.in';
}

function buildEdgeCacheKey(incomingUrl, campusDomain) {
  const cacheUrl = new URL(incomingUrl.toString());
  cacheUrl.searchParams.set('__vidyut_campus_domain', campusDomain);
  return new Request(cacheUrl.toString(), { method: 'GET' });
}

function isEdgeCacheableRequest(request, incomingUrl) {
  if (request.method !== 'GET') return false;
  if (!CACHEABLE_PUBLIC_PATHS.has(incomingUrl.pathname)) return false;
  if (request.headers.has('Authorization') || request.headers.has('X-Device-Key')) return false;
  return true;
}

function buildUpstreamHeaders(request, upstreamUrl, campusDomain) {
  const headers = new Headers();
  for (const [key, value] of request.headers.entries()) {
    const lower = key.toLowerCase();
    if (lower === 'host' || lower === 'connection' || lower === 'content-length') {
      continue;
    }
    headers.set(key, value);
  }
  headers.set('Host', upstreamUrl.host);
  headers.set('X-Campus-Domain', campusDomain);
  const clientIp = request.headers.get('CF-Connecting-IP');
  if (clientIp) {
    const existing = headers.get('X-Forwarded-For');
    headers.set('X-Forwarded-For', existing ? `${existing}, ${clientIp}` : clientIp);
  }
  return headers;
}

export default {
  async fetch(request, env, ctx) {
    const corsHeaders = buildCorsHeaders(request);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const upstreamOrigin = (env?.UPSTREAM_ORIGIN || DEFAULT_UPSTREAM_ORIGIN).replace(/\/+$/, '');
    const incomingUrl = new URL(request.url);
    const campusDomain = resolveCampusDomainHeader(request);
    const cacheable = isEdgeCacheableRequest(request, incomingUrl);
    const edgeCache = typeof caches !== 'undefined' ? caches.default : null;
    const cacheKey = cacheable ? buildEdgeCacheKey(incomingUrl, campusDomain) : null;

    if (cacheable && edgeCache && cacheKey) {
      const cachedResponse = await edgeCache.match(cacheKey);
      if (cachedResponse) {
        const hitHeaders = new Headers(cachedResponse.headers);
        for (const [key, value] of corsHeaders.entries()) {
          hitHeaders.set(key, value);
        }
        hitHeaders.set('X-Vidyut-Proxy', 'cloudflare-worker');
        hitHeaders.set('X-Vidyut-Cache', 'HIT');
        return new Response(cachedResponse.body, {
          status: cachedResponse.status,
          statusText: cachedResponse.statusText,
          headers: hitHeaders,
        });
      }
    }

    const upstreamUrl = new URL(`${incomingUrl.pathname}${incomingUrl.search}`, upstreamOrigin);
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    const upstreamRequest = new Request(upstreamUrl.toString(), {
      method: request.method,
      headers: buildUpstreamHeaders(request, upstreamUrl, campusDomain),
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
      responseHeaders.set('X-Vidyut-Cache', 'MISS');

      if (cacheable && edgeCache && cacheKey && upstreamResponse.status === 200) {
        responseHeaders.set('Cache-Control', `public, s-maxage=${EDGE_CACHE_TTL_SECONDS}`);
        const clientResponse = new Response(upstreamResponse.body, {
          status: upstreamResponse.status,
          statusText: upstreamResponse.statusText,
          headers: responseHeaders,
        });
        const cacheCopy = clientResponse.clone();
        const putPromise = edgeCache.put(cacheKey, cacheCopy).catch(() => {});
        if (ctx?.waitUntil) {
          ctx.waitUntil(putPromise);
        } else {
          await putPromise;
        }
        return clientResponse;
      }

      return new Response(upstreamResponse.body, {
        status: upstreamResponse.status,
        statusText: upstreamResponse.statusText,
        headers: responseHeaders,
      });
    } catch (error) {
      const errorHeaders = new Headers(corsHeaders);
      errorHeaders.set('Content-Type', 'application/json');
      errorHeaders.set('X-Vidyut-Cache', 'MISS');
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
    const ping = fetch(warmUrl, {
      method: 'GET',
      headers: {
        'X-Campus-Domain': 'svnitcampus.in',
        'User-Agent': 'vidyut-keep-warm-cron/1.0',
      },
    })
      .then(async (response) => {
        await response.body?.cancel?.();
      })
      .catch(() => {});

    if (ctx?.waitUntil) {
      ctx.waitUntil(ping);
    } else {
      await ping;
    }
  },
};
