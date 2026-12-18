/**
 * Generates docs/postman_collection.json from docs/openapi.json.
 * Run: npx tsx scripts/build-postman.ts
 */
import fs from 'node:fs';
import path from 'node:path';

interface Param {
  name: string;
  in: string;
  required?: boolean;
  schema?: any;
}
interface Operation {
  tags?: string[];
  summary?: string;
  description?: string;
  parameters?: Param[];
  requestBody?: { content?: { 'application/json'?: { schema?: any; example?: any } } };
}
type Spec = { paths: Record<string, Record<string, Operation>> };

const spec = JSON.parse(fs.readFileSync(path.resolve('docs/openapi.json'), 'utf8')) as Spec;

function sampleFromSchema(schema: any, depth = 0): any {
  if (!schema || depth > 5) return undefined;
  if (schema.example !== undefined) return schema.example;
  if (schema.default !== undefined) return schema.default;
  if (schema.enum) return schema.enum[0];
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === 'object' || schema.properties) {
    const out: Record<string, any> = {};
    const required: string[] = schema.required ?? Object.keys(schema.properties ?? {});
    for (const key of required) {
      const val = sampleFromSchema(schema.properties?.[key], depth + 1);
      if (val !== undefined) out[key] = val;
    }
    return out;
  }
  if (type === 'array') return [sampleFromSchema(schema.items, depth + 1)].filter((v) => v !== undefined);
  if (type === 'string') {
    if (schema.format === 'uuid') return '00000000-0000-4000-8000-000000000000';
    if (schema.format === 'email') return 'ada@example.com';
    if (schema.format === 'date-time') return new Date().toISOString();
    return '<string>';
  }
  if (type === 'integer' || type === 'number') return 1000;
  if (type === 'boolean') return true;
  return undefined;
}

const folders = new Map<string, any[]>();

for (const [rawPath, ops] of Object.entries(spec.paths)) {
  for (const [method, op] of Object.entries(ops)) {
    if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue;
    const tag = op.tags?.[0] ?? 'Other';
    const queryParams = (op.parameters ?? []).filter((p) => p.in === 'query');
    let postmanPath = rawPath.replace(/\{([^}]+)\}/g, ':$1');
    if (queryParams.length > 0) {
      const qs = queryParams
        .filter((p) => p.required)
        .map((p) => `${p.name}=${sampleFromSchema(p.schema) ?? ''}`)
        .join('&');
      if (qs) postmanPath += `?${qs}`;
    }
    const headers: any[] = [];
    const bodySchema = op.requestBody?.content?.['application/json']?.schema;
    const bodyExample = op.requestBody?.content?.['application/json']?.example;
    const isProtected = method !== 'get' || rawPath.includes('/me');
    if (isProtected || rawPath.startsWith('/api/v1')) headers.push({ key: 'Authorization', value: 'Bearer {{accessToken}}' });
    if (rawPath.includes('/execute')) headers.push({ key: 'Idempotency-Key', value: '{{$guid}}' });
    if (rawPath.includes('/webhooks/hepaid')) headers.push({ key: 'HePaid-Signature', value: 't=...,v1=...' });
    if (rawPath.includes('/webhooks/dojah')) headers.push({ key: 'X-Dojah-Signature', value: '{{dojahWebhookSecret}}' });
    const raw = bodyExample ?? (bodySchema ? sampleFromSchema(bodySchema) : undefined);
    const request: any = {
      name: op.summary ?? `${method.toUpperCase()} ${rawPath}`,
      request: {
        method: method.toUpperCase(),
        header: headers,
        url: { raw: `{{baseUrl}}${postmanPath}`, host: ['{{baseUrl}}'], path: postmanPath.split('?')[0].split('/').filter(Boolean) },
        description: op.description,
      },
    };
    if (raw !== undefined) {
      request.request.header.push({ key: 'Content-Type', value: 'application/json' });
      request.request.body = { mode: 'raw', raw: JSON.stringify(raw, null, 2), options: { raw: { language: 'json' } } };
    }
    const list = folders.get(tag) ?? [];
    list.push(request);
    folders.set(tag, list);
  }
}

const collection = {
  info: {
    name: 'PaySplit API',
    description: 'Generated from docs/openapi.json. Set baseUrl and accessToken variables before running.',
    schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
  },
  variable: [
    { key: 'baseUrl', value: 'http://localhost:3000' },
    { key: 'accessToken', value: '' },
    { key: 'dojahWebhookSecret', value: '' },
  ],
  item: [...folders.entries()].map(([name, item]) => ({ name, item })),
};

fs.writeFileSync(path.resolve('docs/postman_collection.json'), JSON.stringify(collection, null, 2));
console.log(`Postman collection written with ${[...folders.values()].reduce((s, v) => s + v.length, 0)} requests`);
