import { Buffer } from 'node:buffer';
import path from 'node:path';

import Ajv2020, { type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

import {
  PORTABLE_SCHEMA_KEYWORDS,
  findSchemaCompatibilityIssues,
} from '@open-ocr/engine/gemini/schemaCompat';
import type { JsonValue } from '@open-ocr/engine/gemini/types';
import { isRecord } from '@open-ocr/engine/shared';
import { CliExitError } from './errors';
import { jsonSyntaxLocation, openRegularFile } from './fileBoundary';

const MAX_SCHEMA_BYTES = 1024 * 1024;
const MAX_LISTED_SCHEMA_ISSUES = 3;
const MAX_LISTED_OUTPUT_ERRORS = 5;
const SUPPORTED_KEYWORDS = new Set(PORTABLE_SCHEMA_KEYWORDS);

const validators = new WeakMap<Record<string, unknown>, ValidateFunction<unknown>>();

function childSchemas(node: Record<string, unknown>): unknown[] {
  const out: unknown[] = [];
  for (const key of ['$defs', 'properties'] as const) {
    if (isRecord(node[key])) out.push(...Object.values(node[key]));
  }
  for (const key of ['items', 'additionalProperties'] as const) {
    if (isRecord(node[key])) out.push(node[key]);
  }
  for (const key of ['prefixItems', 'anyOf', 'oneOf'] as const) {
    if (Array.isArray(node[key])) out.push(...(node[key] as unknown[]));
  }
  return out;
}

function assertSupportedSchemaNode(value: unknown, pointer: string, depth: number): void {
  if (!isRecord(value)) throw new Error(`${pointer} must be a JSON Schema object`);
  if (depth > 32) throw new Error('Schema nesting exceeds the supported depth of 32');
  for (const key of Object.keys(value)) {
    if (!SUPPORTED_KEYWORDS.has(key)) {
      throw new Error(`${pointer}: JSON Schema keyword "${key}" is not supported by the portable structured-output subset`);
    }
  }
  if ('$ref' in value) {
    if (typeof value.$ref !== 'string' || !value.$ref.startsWith('#')) {
      throw new Error(`${pointer}: "$ref" must reference this schema document using a # fragment`);
    }
    const sibling = Object.keys(value).find((k) => k !== '$ref' && !k.startsWith('$'));
    if (sibling) throw new Error(`${pointer}: "$ref" cannot be combined with "${sibling}"`);
  }
  for (const key of ['$defs', 'properties'] as const) {
    const children = value[key];
    if (children === undefined) continue;
    if (!isRecord(children)) throw new Error(`${pointer}/${key} must be an object`);
    for (const [name, child] of Object.entries(children)) {
      assertSupportedSchemaNode(child, `${pointer}/${key}/${name}`, depth + 1);
    }
  }
  for (const key of ['items', 'additionalProperties'] as const) {
    const child = value[key];
    if (child !== undefined && typeof child !== 'boolean') {
      assertSupportedSchemaNode(child, `${pointer}/${key}`, depth + 1);
    }
  }
  for (const key of ['prefixItems', 'anyOf', 'oneOf'] as const) {
    const children = value[key];
    if (children === undefined) continue;
    if (!Array.isArray(children)) throw new Error(`${pointer}/${key} must be an array`);
    children.forEach((child, idx) => assertSupportedSchemaNode(child, `${pointer}/${key}/${idx}`, depth + 1));
  }
}

const pointerToken = (token: string): string => decodeURIComponent(token).replace(/~1/gu, '/').replace(/~0/gu, '~');

function assertNoSameValueRefCycle(root: Record<string, unknown>): void {
  const anchors = new Map<string, unknown>();
  const walkAll = (value: unknown, depth: number, fn: (node: Record<string, unknown>) => void): void => {
    if (!isRecord(value) || depth > 64) return;
    fn(value);
    for (const child of childSchemas(value)) walkAll(child, depth + 1, fn);
  };
  walkAll(root, 0, (node) => { if (typeof node.$anchor === 'string') anchors.set(node.$anchor, node); });

  const resolve = (ref: string): unknown => {
    if (ref === '#') return root;
    if (!ref.startsWith('#/')) return anchors.get(ref.slice(1));
    let cur: unknown = root;
    for (const token of ref.slice(2).split('/')) {
      if (Array.isArray(cur)) cur = cur[Number(pointerToken(token))];
      else if (isRecord(cur)) cur = cur[pointerToken(token)];
      else return undefined;
    }
    return cur;
  };

  const done = new Set<unknown>();
  const visit = (node: unknown, onPath: Set<unknown>): void => {
    if (!isRecord(node) || done.has(node)) return;
    if (onPath.has(node)) {
      throw new Error('Invalid JSON Schema: a "$ref" leads back to a schema that already applies to the same value, so validation would never end');
    }
    onPath.add(node);
    if (typeof node.$ref === 'string') visit(resolve(node.$ref), onPath);
    for (const key of ['anyOf', 'oneOf'] as const) {
      if (Array.isArray(node[key])) for (const child of node[key] as unknown[]) visit(child, onPath);
    }
    onPath.delete(node);
    done.add(node);
  };
  walkAll(root, 0, (node) => visit(node, new Set()));
}

function compileSchema(schema: Record<string, unknown>): ValidateFunction<unknown> {
  const cached = validators.get(schema);
  if (cached) return cached;
  const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false, strictTuples: false, strictRequired: false });
  addFormats(ajv);
  ajv.addKeyword({ keyword: 'propertyOrdering', schemaType: 'array' });
  ajv.addKeyword('$anchor');
  const validate = ajv.compile(schema);
  validators.set(schema, validate);
  return validate;
}

export function validateCustomSchema(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('Custom schema must be a JSON object');
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    throw new Error(`Custom schema must be JSON-serializable: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_SCHEMA_BYTES) throw new Error('Schema exceeds the 1 MB safety limit');
  const schema = JSON.parse(serialized) as Record<string, unknown>;
  assertSupportedSchemaNode(schema, '#', 0);
  assertNoSameValueRefCycle(schema);
  delete schema.$schema;
  try {
    compileSchema(schema);
  } catch (error) {
    throw new Error(`Invalid JSON Schema: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  return schema;
}

function unreadableSchemaError(error: unknown, schemaPath: string): CliExitError | undefined {
  const code = (error as NodeJS.ErrnoException).code;
  const msg = code === 'ENOENT' ? `Schema file not found: ${schemaPath}`
    : code === 'EISDIR' || code === 'ENOTREG' ? `Schema path is not a file: ${schemaPath}`
    : code === 'EACCES' || code === 'EPERM' ? `Schema file is not readable: ${schemaPath}`
    : undefined;
  return msg ? new CliExitError(msg, 2, { cause: error, code: 'SCHEMA_INVALID', category: 'schema', retryable: false, hint: 'Point --schema at a readable JSON Schema file.' }) : undefined;
}

export function customSchemaCompatibilityWarning(schema: Record<string, unknown>, subject = '--schema'): string | undefined {
  const issues = findSchemaCompatibilityIssues(schema);
  if (issues.length === 0) return undefined;
  const listed = issues.slice(0, MAX_LISTED_SCHEMA_ISSUES).map((i) => `${i.path || 'schema'} (${i.keyword}): ${i.reason}`).join('; ');
  const more = issues.length > MAX_LISTED_SCHEMA_ISSUES ? `, and ${issues.length - MAX_LISTED_SCHEMA_ISSUES} more` : '';
  return `${subject} may be rejected by the provider: ${listed}${more}`;
}

export async function loadCustomSchema(schemaPath: string, cwd: string): Promise<Record<string, unknown>> {
  let handle;
  try {
    handle = await openRegularFile(path.resolve(cwd, schemaPath), schemaPath);
  } catch (error) {
    throw unreadableSchemaError(error, schemaPath) ?? error;
  }
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile()) throw new Error(`Schema path is not a file: ${schemaPath}`);
    if (metadata.size > MAX_SCHEMA_BYTES) throw new Error('Schema exceeds the 1 MB safety limit');
    let parsed: unknown;
    try {
      parsed = JSON.parse(await handle.readFile('utf8')) as unknown;
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error(`Invalid JSON in schema ${schemaPath}${jsonSyntaxLocation(error)}`, { cause: error });
      throw unreadableSchemaError(error, schemaPath) ?? error;
    }
    return validateCustomSchema(parsed);
  } finally {
    await handle.close();
  }
}

function describeOutputError(error: ErrorObject): string {
  const p = error.instancePath || '/';
  const params = error.params as Record<string, unknown>;
  if (error.keyword === 'additionalProperties' && typeof params.additionalProperty === 'string') {
    return `${p} has unexpected property "${params.additionalProperty}"`;
  }
  if (error.keyword === 'required' && typeof params.missingProperty === 'string') {
    return `${p} is missing required property "${params.missingProperty}"`;
  }
  if (error.keyword === 'enum' && Array.isArray(params.allowedValues)) {
    return `${p} must be one of ${params.allowedValues.map((e) => JSON.stringify(e)).join(', ')}`;
  }
  return `${p} ${error.message ?? `fails "${error.keyword}"`}`;
}

export function assertCustomSchemaOutput(schema: Record<string, unknown>, value: unknown): asserts value is JsonValue {
  const validate = compileSchema(schema);
  if (validate(value)) return;
  const details = (validate.errors ?? []).slice(0, MAX_LISTED_OUTPUT_ERRORS).map(describeOutputError);
  const more = (validate.errors?.length ?? 0) > MAX_LISTED_OUTPUT_ERRORS
    ? `; and ${(validate.errors?.length ?? 0) - MAX_LISTED_OUTPUT_ERRORS} more`
    : '';
  throw new CliExitError(
    `Model output did not conform to the requested JSON Schema: ${details.join('; ')}${more}`,
    1,
    {
      code: 'OUTPUT_INVALID',
      category: 'output',
      retryable: true,
      hint: 'The model returned JSON that the schema rejects at the path named above; retry (--retries), '
        + 'describe that field in an --instruction, or use a more capable model. The schema itself is valid.',
    },
  );
}
