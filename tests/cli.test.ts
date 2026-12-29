import { expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const root = join(import.meta.dir, '..');

function setup(state: { records?: unknown[]; rules?: unknown[] } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'cloudflare-cli-'));
    const log = join(dir, 'requests.log');
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ records: [], ...state }));
    return {
        dir,
        run(...args: string[]) {
            const result = Bun.spawnSync(
                [process.execPath, '--preload', join(root, 'tests/fake-cloudflare.ts'), join(root, 'src/cli.ts'), ...args],
                {
                    cwd: dir,
                    env: { PATH: process.env.PATH, HOME: dir, CLOUDFLARE_API_TOKEN: 'test', FAKE_STATE: join(dir, 'state.json'), FAKE_LOG: log },
                },
            );
            return { code: result.exitCode, output: result.stdout.toString() + result.stderr.toString() };
        },
        writes() {
            if (!existsSync(log)) return [];
            return readFileSync(log, 'utf-8').trim().split('\n').map(line => JSON.parse(line)).filter(r => r.method !== 'GET');
        },
    };
}

test('purge never falls back to the whole zone when a flag is wrong', () => {
    const wrong = [['--file', 'https://example.com/a'], ['--files'], ['--files', ''], ['--tags', ','], ['--help']];
    for (const flags of wrong) {
        const cli = setup();
        cli.run('purge', 'example.com', ...flags);
        expect({ flags, writes: cli.writes() }).toEqual({ flags, writes: [] });
    }
});

test('purge sends exactly what was asked for', () => {
    const purge = (...flags: string[]) => {
        const cli = setup();
        expect(cli.run('purge', 'example.com', ...flags).code).toBe(0);
        return cli.writes().map(r => r.body);
    };
    expect(purge()).toEqual([{ purge_everything: true }]);
    expect(purge('--files', 'https://example.com/a,https://example.com/b')).toEqual([{ files: ['https://example.com/a', 'https://example.com/b'] }]);
    expect(purge('--files=https://example.com/a')).toEqual([{ files: ['https://example.com/a'] }]);
});

test('add works when flags come without a type', () => {
    const cli = setup();
    expect(cli.run('add', 'blog.example.com', 'host.example.net', '--proxied', 'false').code).toBe(0);
    expect(cli.writes()[0].body).toMatchObject({ type: 'CNAME', name: 'blog.example.com', content: 'host.example.net', proxied: false });
});

test('add refuses values it would otherwise misread', () => {
    for (const flags of [['--ttl', '1h'], ['--ttl', 'abc'], ['--priority', 'high'], ['--proxied', 'yes'], ['--proxy', 'false']]) {
        const cli = setup();
        expect(cli.run('add', 'example.com', '1.2.3.4', 'A', ...flags).code).toBe(1);
        expect(cli.writes()).toEqual([]);
    }
});

test('add updates a record whose name was typed in another case instead of adding a second one', () => {
    const cli = setup({ records: [{ id: 'r1', type: 'A', name: 'www.example.com', content: '1.1.1.1', proxied: true, ttl: 1 }] });
    cli.run('add', 'WWW.example.com', '2.2.2.2', 'A');
    expect(cli.writes()).toHaveLength(1);
    expect(cli.writes()[0]).toMatchObject({ method: 'PATCH', path: '/zones/zone1/dns_records/r1', body: { name: 'www.example.com', content: '2.2.2.2' } });
});

test('mail records coexist, repeat runs are skipped, and only the matching one changes', () => {
    const mx = (content: string, priority: number) => ({ id: content, type: 'MX', name: 'example.com', content, priority, proxied: false, ttl: 1 });
    const records = [mx('mx1.example.net', 10), mx('mx2.example.net', 20)];
    const add = (...args: string[]) => {
        const cli = setup({ records });
        cli.run('add', 'example.com', ...args);
        return cli.writes().map(r => [r.method, r.path.split('/').at(-1), r.body.content]);
    };
    expect(add('mx1.example.net', 'MX', '--priority', '10')).toEqual([]);
    expect(add('mx2.example.net', 'MX', '--priority', '5')).toEqual([['PATCH', 'mx2.example.net', 'mx2.example.net']]);
    expect(add('mx3.example.net', 'MX', '--priority', '30')).toEqual([['POST', 'dns_records', 'mx3.example.net']]);
});

test('batch follows the same proxy rules as add', () => {
    const cli = setup();
    writeFileSync(join(cli.dir, 'records.yaml'), [
        '- { name: a.example.com, type: A, content: 1.2.3.4 }',
        '- { name: b.example.com, type: A, content: 1.2.3.4, ttl: 3600 }',
        '- { name: c.example.com, type: A, content: 1.2.3.4, proxied: false }',
        '- { name: example.com, type: MX, content: mx1.example.net, priority: 10 }',
    ].join('\n'));
    cli.run('batch', 'records.yaml');
    expect(cli.writes().map(r => [r.body.name, r.body.proxied, r.body.ttl])).toEqual([
        ['a.example.com', true, 1],
        ['b.example.com', false, 3600],
        ['c.example.com', false, 1],
        ['example.com', false, 1],
    ]);
});

test('delete removes only records with that content and type', () => {
    const cli = setup({ records: [
        { id: 'keep', type: 'A', name: 'example.com', content: '1.1.1.1' },
        { id: 'drop', type: 'A', name: 'example.com', content: '2.2.2.2' },
        { id: 'text', type: 'TXT', name: 'example.com', content: '2.2.2.2' },
    ] });
    cli.run('delete', 'example.com', '2.2.2.2', 'A');
    expect(cli.writes().map(r => [r.method, r.path])).toEqual([['DELETE', '/zones/zone1/dns_records/drop']]);
});

test('redirect keeps path rules on the same host and replaces its own rule', () => {
    const path = { id: 'path', expression: '(http.host eq "example.com" and http.request.uri.path eq "/old")', description: 'old page' };
    const cli = setup({ rules: [path] });
    cli.run('redirect', 'example.com', 'www.example.com');
    const added = cli.writes().at(-1).body.rules;
    expect(added).toHaveLength(2);
    expect(added[0]).toEqual(path);

    const again = setup({ rules: [path, { ...added[1], id: 'own' }] });
    again.run('redirect', 'example.com', 'shop.example.com');
    const updated = again.writes().at(-1).body.rules;
    expect(updated.map((r: any) => r.id)).toEqual(['path', 'own']);
    expect(updated[1].action_parameters.from_value.target_url.expression).toBe('concat("https://shop.example.com", http.request.uri.path)');
});

test('redirect refuses addresses and loops', () => {
    for (const [from, to] of [['example.com', 'https://www.example.com'], ['example.com', 'www.example.com/home'], ['example.com', 'Example.com']]) {
        const cli = setup();
        expect(cli.run('redirect', from!, to!).code).toBe(1);
        expect(cli.writes()).toEqual([]);
    }
});

test('init tightens the permissions of an existing token file', () => {
    const cli = setup();
    const file = join(cli.dir, '.config/cloudflare-cli/token');
    mkdirSync(join(cli.dir, '.config/cloudflare-cli'), { recursive: true });
    writeFileSync(file, 'old');
    chmodSync(file, 0o644);
    expect(cli.run('init', '--token', 'new').code).toBe(0);
    expect(readFileSync(file, 'utf-8')).toBe('new');
    expect(statSync(file).mode & 0o777).toBe(0o600);
});
