const express = require('express');
const cheerio = require('cheerio');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.urlencoded({ extended: true }));
app.use(express.json());

function unwrapDuckDuckGo(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.hostname.endsWith('duckduckgo.com') && u.pathname.startsWith('/l/') && u.searchParams.has('uddg')) {
      return decodeURIComponent(u.searchParams.get('uddg'));
    }
  } catch {}
  return rawUrl;
}

function resolveAndWrap(rawUrl, baseUrl) {
  if (!rawUrl) return rawUrl;
  const trimmed = rawUrl.trim();

  if (
    trimmed.startsWith('#') ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('javascript:') ||
    trimmed.startsWith('mailto:') ||
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('/proxy?')
  ) {
    return trimmed;
  }

  try {
    const resolved = new URL(trimmed, baseUrl).href;
    const unwrapped = unwrapDuckDuckGo(resolved);
    return `/proxy?url=${encodeURIComponent(unwrapped)}`;
  } catch {
    return trimmed;
  }
}

app.all('/proxy', async (req, res) => {
  let targetUrl = req.query.url;
  if (!targetUrl) return res.status(400).send('Missing URL parameter.');

  targetUrl = unwrapDuckDuckGo(targetUrl);
  if (!/^https?:\/\//i.test(targetUrl)) {
    targetUrl = 'https://' + targetUrl;
  }

  try {
    const parsedTarget = new URL(targetUrl);

    const fetchOptions = {
      method: req.method,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': req.headers['accept'] || 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      redirect: 'follow',
    };

    if (req.method !== 'GET' && req.method !== 'HEAD' && req.body) {
      if (typeof req.body === 'string') {
        fetchOptions.body = req.body;
      } else if (Object.keys(req.body).length > 0) {
        fetchOptions.body = new URLSearchParams(req.body).toString();
        fetchOptions.headers['Content-Type'] = 'application/x-www-form-urlencoded';
      }
    }

    const upstreamResponse = await fetch(parsedTarget.href, fetchOptions);
    const finalUrl = unwrapDuckDuckGo(upstreamResponse.url || parsedTarget.href);
    const contentType = upstreamResponse.headers.get('content-type') || '';

    res.status(upstreamResponse.status);

    if (contentType.includes('text/html')) {
      const html = await upstreamResponse.text();
      const $ = cheerio.load(html);

      const attrMap = {
        a: 'href',
        link: 'href',
        img: 'src',
        iframe: 'src',
        source: 'src',
        video: 'src',
        audio: 'src',
        form: 'action',
      };

      Object.entries(attrMap).forEach(([tag, attr]) => {
        $(tag).each((_, el) => {
          const val = $(el).attr(attr);
          if (val) {
            $(el).attr(attr, resolveAndWrap(val, finalUrl));
          }
        });
      });

      $('[srcset]').each((_, el) => {
        const srcset = $(el).attr('srcset');
        if (srcset) {
          const rewritten = srcset
            .split(',')
            .map((part) => {
              const bits = part.trim().split(/\s+/);
              if (bits[0]) bits[0] = resolveAndWrap(bits[0], finalUrl);
              return bits.join(' ');
            })
            .join(', ');
          $(el).attr('srcset', rewritten);
        }
      });

      $('head').prepend(`
        <script>
          (function() {
            const baseHref = ${JSON.stringify(finalUrl)};
            window.__PROXY_BASE__ = baseHref;

            function wrapDynamicUrl(raw) {
              if (!raw || typeof raw !== 'string') return raw;
              const t = raw.trim();
              if (
                !t ||
                t.startsWith('#') ||
                t.startsWith('data:') ||
                t.startsWith('javascript:') ||
                t.startsWith('blob:') ||
                t.startsWith('/proxy?')
              ) {
                return raw;
              }
              try {
                let abs = new URL(t, baseHref).href;
                const u = new URL(abs);
                if (u.hostname.endsWith('duckduckgo.com') && u.pathname.startsWith('/l/') && u.searchParams.has('uddg')) {
                  abs = decodeURIComponent(u.searchParams.get('uddg'));
                }
                return '/proxy?url=' + encodeURIComponent(abs);
              } catch {
                return raw;
              }
            }

            const origFetch = window.fetch;
            window.fetch = function(input, init) {
              try {
                if (typeof input === 'string' || input instanceof URL) {
                  return origFetch.call(this, wrapDynamicUrl(String(input)), init);
                }
                if (input && typeof input.url === 'string') {
                  const proxiedReq = new Request(wrapDynamicUrl(input.url), input);
                  return origFetch.call(this, proxiedReq, init);
                }
              } catch {}
              return origFetch.call(this, input, init);
            };

            const origXhrOpen = XMLHttpRequest.prototype.open;
            XMLHttpRequest.prototype.open = function(method, url, ...rest) {
              return origXhrOpen.call(this, method, wrapDynamicUrl(String(url)), ...rest);
            };

            document.addEventListener('click', (e) => {
              const link = e.target.closest('a[href]');
              if (link && link.href) {
                const href = link.getAttribute('href');
                if (href && !href.startsWith('#') && !href.startsWith('javascript:')) {
                  const proxied = wrapDynamicUrl(href);
                  if (proxied.startsWith('/proxy?')) {
                    e.preventDefault();
                    window.location.href = proxied;
                  }
                }
              }
            }, true);

            const origPushState = history.pushState;
            history.pushState = function(state, title, url) {
              if (typeof url === 'string') {
                return origPushState.call(this, state, title, wrapDynamicUrl(url));
              }
              return origPushState.call(this, state, title, url);
            };

            const origReplaceState = history.replaceState;
            history.replaceState = function(state, title, url) {
              if (typeof url === 'string') {
                return origReplaceState.call(this, state, title, wrapDynamicUrl(url));
              }
              return origReplaceState.call(this, state, title, url);
            };

            window.addEventListener('DOMContentLoaded', () => {
              window.parent.postMessage({ type: 'proxy-url-update', url: baseHref }, '*');
            });
          })();
        </script>
      `);

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.send($.html());
    }

    if (contentType.includes('text/css')) {
      let css = await upstreamResponse.text();
      css = css.replace(/url\(['"]?(.*?)['"]?\)/gi, (match, assetUrl) => {
        if (!assetUrl || assetUrl.startsWith('data:')) return match;
        return `url("${resolveAndWrap(assetUrl, finalUrl)}")`;
      });
      res.setHeader('Content-Type', 'text/css; charset=utf-8');
      return res.send(css);
    }

    if (contentType) {
      res.setHeader('Content-Type', contentType);
    }
    const arrayBuffer = await upstreamResponse.arrayBuffer();
    return res.send(Buffer.from(arrayBuffer));
  } catch (err) {
    console.error('Proxy Error:', err.message);
    return res.status(502).send(`
      <div style="font-family:sans-serif;padding:2rem;color:#f3d982;background:#050506;height:100vh;">
        <h2>Failed to load page</h2>
        <p>${err.message}</p>
      </div>
    `);
  }
});

app.listen(PORT, () => {
  console.log(`Custom Proxy running on http://localhost:${PORT}`);
});