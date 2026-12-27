/**
 * DSH Host plugin entry for wgq-easytier (dsh-etdeck).
 *
 * Security & architecture invariants:
 * - Zero boot overhead: does NOT spawn child processes on DSH startup.
 * - Strictly decoupled auth: NEVER forwards DSH cookies/Authorization headers to
 *   the local etdeck backend or remote EasyTier Hub. All EasyTier logins are
 *   performed via independent EasyTier accounts.
 */
import http from 'node:http';
import { URL } from 'node:url';

export const name = 'dsh-etdeck';
export const inject = ['webServer'];

const API_PREFIX = '/api/etdeck';
const DEFAULT_TARGET = process.env.ETDECK_URL || 'http://127.0.0.1:18510';

function proxyToEtdeck(req, res, targetBase) {
  const rel = (req.url || '/').startsWith(API_PREFIX)
    ? req.url.slice(API_PREFIX.length) || '/'
    : (req.url || '/');
  const upstream = new URL(rel, targetBase);

  // Explicitly strip DSH auth/cookie headers so DSH login is NEVER reused.
  const headers = { ...req.headers };
  delete headers.cookie;
  delete headers.authorization;
  headers.host = upstream.host;

  const upReq = http.request(
    {
      hostname: upstream.hostname,
      port: upstream.port || 80,
      path: upstream.pathname + upstream.search,
      method: req.method,
      headers,
    },
    (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    },
  );
  upReq.on('error', (err) => {
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        ok: false,
        error: `本地 etdeck 服务未启动 (${targetBase})，请先运行 ./bin/etdeck serve (${err.message})`,
      }),
    );
  });
  req.pipe(upReq);
}

export function apply(ctx, config) {
  const targetBase = (config && config.targetUrl) || DEFAULT_TARGET;
  const webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : ctx.webServer;
  if (!webServer || typeof webServer.register !== 'function') return;

  ctx.effect(() => {
    const dispose = webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      auth: 'required',
      handler(req, res) {
        proxyToEtdeck(req, res, targetBase);
      },
    });
    return () => {
      if (typeof dispose === 'function') dispose();
    };
  }, 'dsh-etdeck: local proxy route');
}
