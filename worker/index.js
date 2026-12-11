import baseline from './baseline.json' with { type: 'json' };
import redirects from './redirects.json' with { type: 'json' };

// 2024-01-01T00:00:00Z — safe positive startAt timestamp for all Umami versions
const STATS_START_AT = 1704067200000;
const STATS_CACHE_SECONDS = 30;

let cachedToken = null;
let cachedTokenAt = 0;
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

function extractNumber(v) {
  if (typeof v === 'number') return v;
  if (v && typeof v === 'object' && typeof v.value === 'number') return v.value;
  return Number(v?.value ?? v) || 0;
}

function decodePath(rawPath) {
  if (!rawPath) return '';
  try {
    return decodeURI(rawPath);
  } catch {
    return rawPath;
  }
}

function getBaselinePageViews(decodedPath) {
  if (!decodedPath) return 0;
  if (baseline.pages[decodedPath] != null) return baseline.pages[decodedPath];
  const withSlash = decodedPath.endsWith('/') ? decodedPath : `${decodedPath}/`;
  if (baseline.pages[withSlash] != null) return baseline.pages[withSlash];
  return 0;
}

async function getUmamiToken(env, forceRefresh = false) {
  if (env.UMAMI_API_TOKEN) return env.UMAMI_API_TOKEN;
  if (!env.UMAMI_USERNAME || !env.UMAMI_PASSWORD) return null;

  if (!forceRefresh && cachedToken && Date.now() - cachedTokenAt < TOKEN_TTL_MS) {
    return cachedToken;
  }

  const base = env.UMAMI_URL.replace(/\/+$/, '');
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: env.UMAMI_USERNAME,
      password: env.UMAMI_PASSWORD,
    }),
  });
  if (!res.ok) {
    throw new Error(`Umami login failed: HTTP ${res.status}`);
  }
  const data = await res.json();
  cachedToken = data.token || null;
  cachedTokenAt = Date.now();
  return cachedToken;
}

async function fetchUmamiStats(env, path) {
  const base = env.UMAMI_URL.replace(/\/+$/, '');
  const params = new URLSearchParams({
    startAt: String(STATS_START_AT),
    endAt: String(Date.now()),
  });
  if (path) params.set('path', path);

  const url = `${base}/api/websites/${encodeURIComponent(env.UMAMI_WEBSITE_ID)}/stats?${params}`;

  const doFetch = async (forceRefresh) => {
    const token = await getUmamiToken(env, forceRefresh);
    if (!token) throw new Error('Umami credentials not configured');
    return fetch(url, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
    });
  };

  let res = await doFetch(false);
  if (res.status === 401 && !env.UMAMI_API_TOKEN) {
    res = await doFetch(true);
  }
  if (!res.ok) {
    throw new Error(`Umami stats failed: HTTP ${res.status}`);
  }
  const data = await res.json();
  return {
    pv: extractNumber(data.pageviews),
    uv: extractNumber(data.visitors),
  };
}

function jsonResponse(body, maxAge = STATS_CACHE_SECONDS) {
  return new Response(JSON.stringify(body), {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': `public, max-age=${maxAge}, s-maxage=${maxAge}`,
    },
  });
}

async function handleStats(request, env, ctx) {
  const url = new URL(request.url);
  const rawPath = url.searchParams.get('path') || '';
  const decodedPath = decodePath(rawPath);

  const cache = caches.default;
  const cacheKey = new Request(url.toString(), { method: 'GET' });
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  const baseSitePv = baseline.site?.pv || 0;
  const baseSiteUv = baseline.site?.uv || 0;
  const basePagePv = decodedPath ? getBaselinePageViews(decodedPath) : null;

  const configured = Boolean(
    env.UMAMI_URL &&
      env.UMAMI_WEBSITE_ID &&
      (env.UMAMI_API_TOKEN || (env.UMAMI_USERNAME && env.UMAMI_PASSWORD))
  );

  if (!configured) {
    return jsonResponse(
      {
        site: { pv: baseSitePv, uv: baseSiteUv },
        ...(decodedPath ? { page: { pv: basePagePv } } : {}),
        source: 'baseline',
      },
      30
    );
  }

  try {
    const tasks = [fetchUmamiStats(env, '')];
    if (decodedPath) tasks.push(fetchUmamiStats(env, decodedPath));
    const [siteStats, pageStats] = await Promise.all(tasks);

    const payload = {
      site: {
        pv: baseSitePv + siteStats.pv,
        uv: baseSiteUv + siteStats.uv,
      },
      ...(decodedPath ? { page: { pv: basePagePv + (pageStats?.pv || 0) } } : {}),
      source: 'umami',
    };

    const response = jsonResponse(payload, STATS_CACHE_SECONDS);
    ctx.waitUntil(cache.put(cacheKey, response.clone()));
    return response;
  } catch {
    // Graceful fallback to baseline if Umami is temporarily unavailable
    return jsonResponse(
      {
        site: { pv: baseSitePv, uv: baseSiteUv },
        ...(decodedPath ? { page: { pv: basePagePv } } : {}),
        source: 'baseline-fallback',
      },
      30
    );
  }
}

function handleLoader(env) {
  if (!env.UMAMI_URL || !env.UMAMI_WEBSITE_ID) {
    return new Response('/* umami not configured */\n', {
      headers: {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'public, max-age=60',
      },
    });
  }

  const id = JSON.stringify(env.UMAMI_WEBSITE_ID);
  const body = `(function(){var s=document.createElement('script');s.defer=true;s.src='/u/script.js';s.setAttribute('data-website-id',${id});s.setAttribute('data-host-url','/u');document.head.appendChild(s);})();\n`;
  return new Response(body, {
    headers: {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'public, max-age=300, s-maxage=300',
    },
  });
}

async function handleScriptProxy(env) {
  if (!env.UMAMI_URL) {
    return new Response('/* umami not configured */\n', {
      status: 404,
      headers: { 'Content-Type': 'application/javascript; charset=utf-8' },
    });
  }
  const base = env.UMAMI_URL.replace(/\/+$/, '');
  const upstream = await fetch(`${base}/script.js`, {
    cf: { cacheEverything: true, cacheTtl: 86400 },
  });
  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'public, max-age=86400, s-maxage=86400',
    },
  });
}

async function handleSendProxy(request, env) {
  if (!env.UMAMI_URL) {
    return new Response(null, { status: 204 });
  }
  const base = env.UMAMI_URL.replace(/\/+$/, '');
  const headers = new Headers();
  const contentType = request.headers.get('Content-Type');
  if (contentType) headers.set('Content-Type', contentType);
  const ua = request.headers.get('User-Agent');
  if (ua) headers.set('User-Agent', ua);
  const lang = request.headers.get('Accept-Language');
  if (lang) headers.set('Accept-Language', lang);

  // Forward real visitor IP so Umami deduplicates visitors & resolves geo accurately
  const clientIp = request.headers.get('CF-Connecting-IP');
  if (clientIp) {
    headers.set('X-Forwarded-For', clientIp);
    headers.set('X-Real-IP', clientIp);
  }

  const upstream = await fetch(`${base}/api/send`, {
    method: 'POST',
    headers,
    body: request.body,
  });

  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      'Content-Type': upstream.headers.get('Content-Type') || 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === '/api/stats' && request.method === 'GET') {
      return handleStats(request, env, ctx);
    }
    if (pathname === '/u/loader.js' && request.method === 'GET') {
      return handleLoader(env);
    }
    if (pathname === '/u/script.js' && request.method === 'GET') {
      return handleScriptProxy(env);
    }
    if (pathname === '/u/api/send' && request.method === 'POST') {
      return handleSendProxy(request, env);
    }

    if (request.method === 'GET' || request.method === 'HEAD') {
      const decoded = decodePath(pathname);
      const target =
        redirects[decoded] ||
        redirects[decoded.endsWith('/') ? decoded : `${decoded}/`];
      if (target) {
        return Response.redirect(new URL(target, url.origin).toString(), 301);
      }
    }

    return env.ASSETS.fetch(request);
  },
};
