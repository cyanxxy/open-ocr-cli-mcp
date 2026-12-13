/** Static compatibility checks for JSON Schemas sent as `responseJsonSchema`. */

import { isRecord } from '../shared';

/** Portable structured-output keyword subset shared by the engine and CLI validator. */
export const PORTABLE_SCHEMA_KEYWORDS: readonly string[] = [
  '$schema', '$id', '$defs', '$ref', '$anchor',
  'type', 'format', 'title', 'description', 'enum',
  'items', 'prefixItems', 'minItems', 'maxItems',
  'minimum', 'maximum', 'anyOf', 'oneOf',
  'properties', 'additionalProperties', 'required', 'propertyOrdering',
];

export const KNOWN_SCHEMA_KEYWORDS: ReadonlySet<string> = new Set([
  ...PORTABLE_SCHEMA_KEYWORDS,
  'nullable',
]);

const CHILD_SCHEMA_MAP_KEYWORDS: ReadonlySet<string> = new Set([
  'properties', '$defs', 'definitions', 'patternProperties', 'dependentSchemas',
]);

const NON_SCHEMA_VALUE_KEYWORDS: ReadonlySet<string> = new Set([
  'required', 'enum', 'const', 'default', 'examples', 'propertyOrdering', 'dependentRequired',
]);

export const MAX_ARRAY_GRAMMAR_COST = 200;

export type SchemaCompatibilityConfidence = 'confident' | 'advisory';

export interface SchemaCompatibilityIssue {
  path: string;
  keyword: string;
  reason: string;
  confidence: SchemaCompatibilityConfidence;
}

function schemaComplexity(schema: unknown): number {
  if (!isRecord(schema)) return 1;
  if (isRecord(schema.properties)) {
    return Math.max(1, Object.values(schema.properties).reduce<number>((sum, child) => sum + schemaComplexity(child), 0));
  }
  if (Array.isArray(schema.anyOf)) {
    return Math.max(1, ...schema.anyOf.map((child) => schemaComplexity(child)));
  }
  return schema.items !== undefined ? schemaComplexity(schema.items) : 1;
}

export function findSchemaCompatibilityIssues(schema: unknown, path = ''): SchemaCompatibilityIssue[] {
  if (Array.isArray(schema)) {
    return schema.flatMap((entry, index) => findSchemaCompatibilityIssues(entry, `${path}[${index}]`));
  }
  if (!isRecord(schema)) return [];

  const issues: SchemaCompatibilityIssue[] = [];
  const at = (key: string): string => (path ? `${path}.${key}` : key);

  for (const keyword of Object.keys(schema)) {
    if (!KNOWN_SCHEMA_KEYWORDS.has(keyword)) {
      issues.push({
        path: path || '(root)',
        keyword,
        reason: `"${keyword}" is outside the documented structured-output subset and has not been verified `
          + 'against the live API; the provider commonly ignores properties it does not support and rejects '
          + 'on grammar complexity instead, so treat this as a hint rather than a cause',
        confidence: 'advisory',
      });
    }
  }

  if (typeof schema.maxItems === 'number') {
    const itemComplexity = schemaComplexity(schema.items);
    const cost = schema.maxItems * itemComplexity;
    if (cost > MAX_ARRAY_GRAMMAR_COST) {
      issues.push({
        path: path || '(root)',
        keyword: 'maxItems',
        reason: `maxItems=${schema.maxItems} over items of complexity ${itemComplexity} compiles to a grammar cost `
          + `of ${cost}, above the largest cost (${MAX_ARRAY_GRAMMAR_COST}) observed to compile in live probes; `
          + 'cap the collection after parsing instead',
        confidence: 'confident',
      });
    }
  }

  for (const [key, value] of Object.entries(schema)) {
    if (NON_SCHEMA_VALUE_KEYWORDS.has(key)) continue;
    if (CHILD_SCHEMA_MAP_KEYWORDS.has(key) && isRecord(value)) {
      for (const [child, childSchema] of Object.entries(value)) {
        issues.push(...findSchemaCompatibilityIssues(childSchema, `${at(key)}.${child}`));
      }
    } else if (isRecord(value) || Array.isArray(value)) {
      issues.push(...findSchemaCompatibilityIssues(value, at(key)));
    }
  }
  return issues;
}
