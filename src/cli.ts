#!/usr/bin/env bun
import { CloudflareClient } from './cloudflare';
import { join } from 'path';
import { homedir } from 'os';
import { parseArgs } from 'util';
import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from 'fs';

const CONFIG_DIR = join(homedir(), '.config', 'cloudflare-cli');
const TOKEN_FILE = join(CONFIG_DIR, 'token');

function getToken(): string | null {
    if (process.env.CLOUDFLARE_API_TOKEN) {
        return process.env.CLOUDFLARE_API_TOKEN;
    }
    if (existsSync(TOKEN_FILE)) {
        return readFileSync(TOKEN_FILE, 'utf-8').trim();
    }
    return null;
}

function saveToken(token: string) {
    if (!existsSync(CONFIG_DIR)) {
        mkdirSync(CONFIG_DIR, { recursive: true });
    }
    writeFileSync(TOKEN_FILE, token, { mode: 0o600 });
    chmodSync(TOKEN_FILE, 0o600); // the mode above only applies to a new file
    console.log(`Token saved to ${TOKEN_FILE}`);
}

function getClient(): CloudflareClient {
    const token = getToken();
    if (!token) {
        console.error('Error: No Cloudflare API token found.');
        console.error('Set CLOUDFLARE_API_TOKEN env var or run: cloudflare-cli init --token <your-token>');
        process.exit(1);
    }
    return new CloudflareClient(token);
}

async function parseRecordsFile(file: string): Promise<any[]> {
    const ext = file.split('.').pop()?.toLowerCase();
    const content = await Bun.file(file).text();

    let records: any[];

    switch (ext) {
        case 'yaml':
        case 'yml':
            records = Bun.YAML.parse(content);
            break;
        case 'toml': {
            const parsed = Bun.TOML.parse(content);
            records = (parsed as any).records || Object.values(parsed);
            break;
        }
        case 'jsonl':
            records = content.trim().split('\n').map(line => JSON.parse(line));
            break;
        case 'json5':
            records = Bun.JSON5.parse(content);
            break;
        case 'json':
        default:
            records = JSON.parse(content);
    }

    if (!Array.isArray(records)) {
        throw new Error('Batch file must contain an array of records.');
    }

    return records;
}

// Cloudflare returns names in lower case with no trailing dot, so compare them that way
function normalizeName(name: string): string {
    return name.toLowerCase().replace(/\.$/, '');
}

function resolveProxied(type: string, ttl: number, requested?: boolean): boolean {
    if (!['A', 'AAAA', 'CNAME'].includes(type)) {
        console.log(`Auto-disabling proxy for ${type} record.`);
        return false;
    }
    // Proxied records force TTL to Auto (1)
    if (requested === undefined) {
        if (ttl > 1) console.log(`Auto-disabling proxy because custom TTL (${ttl}) was specified.`);
        return ttl <= 1;
    }
    if (requested && ttl > 1) {
        console.warn(`Warning: Proxied records cannot use custom TTL. Cloudflare will force TTL to Auto (1).`);
    }
    return requested;
}

async function upsertRecord(client: CloudflareClient, name: string, content: string, type: string, proxied: boolean, priority?: number, ttl: number = 1) {
    const domain = normalizeName(name);
    const zoneId = await client.getZoneId(domain);
    const existingRecords = await client.getDNSRecords(zoneId, domain, type);
    const allowMultiple = ['MX', 'TXT', 'NS', 'SRV'].includes(type);

    let targetRecord = existingRecords.find(r => r.name === domain && r.type === type);
    if (allowMultiple) {
        targetRecord = existingRecords.find(r => r.name === domain && r.type === type && r.content === content);
    }

    const recordData: any = { type, name: domain, content, ttl, proxied, priority };

    if (targetRecord) {
        if (allowMultiple && targetRecord.content === content && targetRecord.priority === priority && targetRecord.ttl === ttl && targetRecord.proxied === proxied) {
            console.log(`Record match found, skipping: ${domain} ${type}`);
            return;
        }
        console.log(`Updating existing record ${domain} (${type})...`);
        await client.updateDNSRecord(zoneId, targetRecord.id, recordData);
        console.log('Updated.');
    } else {
        console.log(`Creating new record ${domain} (${type})...`);
        await client.createDNSRecord(zoneId, recordData);
        console.log('Created.');
    }
}

const argv = process.argv.slice(2);
const command = argv[0];

const STRING = { type: 'string' } as const;
const ADD_FLAGS = { proxied: STRING, ttl: STRING, priority: STRING };

// Any other flag is an error: a misspelled --files would otherwise purge the whole zone
const COMMAND_FLAGS: Record<string, Record<string, { type: 'string' | 'boolean' }>> = {
    init: { token: STRING },
    add: ADD_FLAGS,
    'add-record': ADD_FLAGS,
    purge: { files: STRING, tags: STRING, hosts: STRING },
    redirect: { status: STRING, 'no-preserve-path': { type: 'boolean' } },
};

function parseNumber(flag: string, value: string): number {
    if (!/^\d+$/.test(value)) throw new Error(`--${flag} must be a whole number, not "${value}".`);
    return Number(value);
}

function parseList(flag: string, value: string | undefined): string[] | undefined {
    if (value === undefined) return undefined;
    const items = value.split(',').map(item => item.trim()).filter(Boolean);
    if (items.length === 0) throw new Error(`--${flag} needs at least one value.`);
    return items;
}

function parseHost(value: string): string {
    const host = normalizeName(value);
    if (!/^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/.test(host)) {
        throw new Error(`"${value}" is not a host name. Use one like www.example.com, with no https:// or path.`);
    }
    return host;
}

function showHelp() {
    console.log(`cloudflare-cli - Manage Cloudflare DNS records

Usage:
  cloudflare-cli <command> [options]

Commands:
  init                           Initialize zones cache
    --token <token>              Save API token locally

  add <domain> <target> [type]   Add or update a DNS record
    --proxied <true|false>       Enable/disable Cloudflare proxy
    --ttl <seconds>              TTL in seconds (default: 1 = auto)
                                 Note: Custom TTL auto-disables proxy
    --priority <number>          Priority for MX records

  list <domain> [type]           List DNS records for a domain

  delete <domain> <content> [type]  Delete a DNS record

  batch <file>                   Process batch records (JSON, YAML, TOML, JSONL, JSON5)

  purge <domain>                 Purge entire cache for a domain
    --files <url1,url2,...>      Purge specific URLs only
    --tags <tag1,tag2,...>       Purge by cache tags
    --hosts <host1,host2,...>    Purge by hosts

  redirect <from> <to>           Create redirect rule (e.g., apex to www)
    --status <301|302>           Status code (default: 301)
    --no-preserve-path           Don't preserve path in redirect

Options:
  -h, --help                     Show this help message
`);
}

async function main() {
    if (!command || argv.includes('-h') || argv.includes('--help')) {
        showHelp();
        return;
    }

    const { values, positionals: args } = parseArgs({
        args: argv.slice(1),
        options: COMMAND_FLAGS[command] ?? {},
        allowPositionals: true,
    });
    const flags = values as Record<string, string | undefined>;

    switch (command) {
        case 'init': {
            if (flags.token === '') throw new Error('--token needs a value.');
            if (flags.token) saveToken(flags.token);
            const client = getClient();
            const zones = await client.getAllZones();
            client.saveCache(zones);
            break;
        }
        case 'add':
        case 'add-record': {
            const domain = args[0];
            const target = args[1];
            const type = (args[2] || 'CNAME').toUpperCase();

            if (!domain || !target) {
                console.error('Usage: cloudflare-cli add <domain> <target> [type]');
                process.exit(1);
            }

            const ttl = flags.ttl === undefined ? 1 : parseNumber('ttl', flags.ttl);
            const priority = flags.priority === undefined ? undefined : parseNumber('priority', flags.priority);
            if (flags.proxied !== undefined && !['true', 'false'].includes(flags.proxied)) {
                throw new Error(`--proxied must be true or false, not "${flags.proxied}".`);
            }
            const isProxied = resolveProxied(type, ttl, flags.proxied === undefined ? undefined : flags.proxied === 'true');

            const client = getClient();
            console.log(`Processing ${domain} -> ${target} (${type}, proxied: ${isProxied}, ttl: ${ttl})...`);
            await upsertRecord(client, domain, target, type, isProxied, priority, ttl);
            break;
        }
        case 'batch': {
            const file = args[0];
            if (!file) {
                console.error('Usage: cloudflare-cli batch <file>');
                process.exit(1);
            }

            const client = getClient();
            const records = await parseRecordsFile(file);
            console.log(`Processing ${records.length} records from batch...`);

            for (const rec of records) {
                const type = (rec.type || 'CNAME').toUpperCase();
                console.log(`Batch Item: ${rec.name} (${type})`);
                const proxied = resolveProxied(type, rec.ttl ?? 1, rec.proxied);
                await upsertRecord(client, rec.name, rec.content, type, proxied, rec.priority, rec.ttl);
            }
            break;
        }
        case 'list': {
            if (!args[0]) {
                console.error('Usage: cloudflare-cli list <domain> [type]');
                process.exit(1);
            }
            const domain = normalizeName(args[0]);
            const type = args[1]?.toUpperCase();

            const client = getClient();
            const zoneId = await client.getZoneId(domain);
            const records = await client.getDNSRecords(zoneId, domain, type);

            if (records.length === 0) {
                console.log('No records found.');
            } else {
                console.log(`Found ${records.length} record(s):\n`);
                for (const r of records) {
                    console.log(`  ${r.type.padEnd(6)} ${r.name}`);
                    console.log(`         -> ${r.content}`);
                    if (r.priority !== undefined) console.log(`         priority: ${r.priority}`);
                    console.log(`         TTL: ${r.ttl}, proxied: ${r.proxied}, id: ${r.id}\n`);
                }
            }
            break;
        }
        case 'delete': {
            const content = args[1];
            const type = args[2]?.toUpperCase();
            if (!args[0] || !content) {
                console.error('Usage: cloudflare-cli delete <domain> <content> [type]');
                process.exit(1);
            }
            const domain = normalizeName(args[0]);

            const client = getClient();
            const zoneId = await client.getZoneId(domain);
            const records = await client.getDNSRecords(zoneId, domain, type);
            const toDelete = records.filter(r => r.content === content);

            if (toDelete.length === 0) {
                console.log(`No matching record found with content: ${content}`);
            } else {
                for (const r of toDelete) {
                    console.log(`Deleting ${r.type} ${r.name} -> ${r.content}...`);
                    await client.deleteDNSRecord(zoneId, r.id);
                    console.log('Deleted.');
                }
            }
            break;
        }
        case 'purge': {
            if (!args[0]) {
                console.error('Usage: cloudflare-cli purge <domain>');
                process.exit(1);
            }
            const domain = normalizeName(args[0]);
            const files = parseList('files', flags.files);
            const tags = parseList('tags', flags.tags);
            const hosts = parseList('hosts', flags.hosts);

            const client = getClient();
            const zoneId = await client.getZoneId(domain);

            let options: any = undefined;
            if (files || tags || hosts) {
                options = {};
                if (files) options.files = files;
                if (tags) options.tags = tags;
                if (hosts) options.hosts = hosts;
            }

            await client.purgeCache(zoneId, options);
            console.log('Cache purged successfully.');
            break;
        }
        case 'redirect': {
            if (!args[0] || !args[1]) {
                console.error('Usage: cloudflare-cli redirect <from-host> <to-host>');
                console.error('Example: cloudflare-cli redirect example.com www.example.com');
                process.exit(1);
            }

            const from = parseHost(args[0]);
            const to = parseHost(args[1]);
            if (from === to) throw new Error(`Redirecting ${from} to itself would loop.`);
            const statusCode = flags.status === undefined ? 301 : parseNumber('status', flags.status);
            const preservePath = !flags['no-preserve-path'];

            const client = getClient();
            const zoneId = await client.getZoneId(from);
            await client.createRedirectRule(zoneId, from, to, preservePath, statusCode);
            console.log(`Redirect rule created: ${from} -> ${to} (${statusCode})`);
            break;
        }
        default:
            console.error(`Unknown command: ${command}`);
            showHelp();
            process.exit(1);
    }
}

main().catch(err => {
    console.error(`Error: ${err.message}`);
    process.exit(1);
});
