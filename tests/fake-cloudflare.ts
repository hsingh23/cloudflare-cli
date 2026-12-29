// Preloaded into the CLI under test: replaces fetch with an in-memory Cloudflare and logs every request.
import { appendFileSync, readFileSync } from 'fs';

const state = JSON.parse(readFileSync(process.env.FAKE_STATE!, 'utf-8'));
const ok = (result: unknown) => Response.json({ success: true, result, result_info: { total_pages: 1 } });

globalThis.fetch = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const path = url.pathname.replace('/client/v4', '');
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    appendFileSync(process.env.FAKE_LOG!, JSON.stringify({ method, path, body }) + '\n');

    if (path === '/zones') return ok([{ id: 'zone1', name: 'example.com', status: 'active' }]);
    if (method === 'GET' && path.endsWith('/dns_records')) {
        // Cloudflare's name filter ignores case
        const name = url.searchParams.get('name')?.toLowerCase();
        const type = url.searchParams.get('type');
        return ok(state.records.filter((r: any) => r.name === name && (!type || r.type === type)));
    }
    if (method === 'POST' && path.endsWith('/rulesets') && state.rules) {
        return Response.json({ success: false, errors: [{ message: 'A similar configuration with rules already exists' }] });
    }
    if (path.endsWith('/entrypoint')) return ok({ id: 'ruleset1', rules: state.rules });
    return ok({});
}) as typeof fetch;
