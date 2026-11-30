import { Office, type Env } from './office';

export { Office };

function authorized(req: Request, url: URL, env: Env): boolean {
  const pass = env.OFFICE_PASSCODE;
  if (!pass) return true;
  const given = req.headers.get('x-office-key') ?? url.searchParams.get('key') ?? '';
  if (given === pass) return true;
  // Outside agents may use their own token for the status endpoint.
  if (env.AGENT_TOKEN && url.pathname.startsWith('/api/agents/')) {
    return req.headers.get('authorization') === `Bearer ${env.AGENT_TOKEN}`;
  }
  return false;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);

    if (url.pathname === '/api/config') {
      return Response.json({ locked: !!env.OFFICE_PASSCODE, demo: !env.ANTHROPIC_API_KEY });
    }
    if (!authorized(req, url, env)) return Response.json({ error: '口令不对' }, { status: 401 });

    const office = env.OFFICE.get(env.OFFICE.idFromName('hq'));
    return office.fetch(req);
  },
} satisfies ExportedHandler<Env>;
