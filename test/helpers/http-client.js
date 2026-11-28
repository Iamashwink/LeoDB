/**
 * Minimal cookie-aware HTTP client over native fetch for integration tests.
 */
export function createHttpClient(baseUrl) {
  const cookies = new Map();

  async function request(path, options = {}) {
    const headers = new Headers(options.headers || {});
    if (cookies.size > 0 && !headers.has('cookie')) {
      const cookieHeader = Array.from(cookies.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
      headers.set('cookie', cookieHeader);
    }

    let body = options.body;
    if (body !== undefined && typeof body !== 'string') {
      headers.set('content-type', 'application/json');
      body = JSON.stringify(body);
    }

    const res = await fetch(`${baseUrl}${path}`, {
      ...options,
      headers,
      body,
    });

    const setCookies = res.headers.getSetCookie?.() || [];
    for (const rawCookie of setCookies) {
      const [nameValue, ...attrs] = rawCookie.split(';').map((s) => s.trim());
      const eqIdx = nameValue.indexOf('=');
      if (eqIdx === -1) continue;
      const name = nameValue.slice(0, eqIdx);
      const value = nameValue.slice(eqIdx + 1);
      const isClearing =
        value === '' ||
        attrs.some((a) => a.toLowerCase() === 'max-age=0');
      if (isClearing) {
        cookies.delete(name);
      } else {
        cookies.set(name, value);
      }
    }

    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }

    return { status: res.status, headers: res.headers, text, json };
  }

  return {
    request,
    clearCookies() {
      cookies.clear();
    },
  };
}
