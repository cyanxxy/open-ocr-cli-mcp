import type { AgentMemory, AgentMemoryUpdate } from './agentTypes';

type FieldData = AgentMemory['extractedFields'][string];

/** Semantic progress excludes timestamps and audit history, which always grow. */
export function agentProgressFingerprint(memory: Readonly<AgentMemory>): string {
  return JSON.stringify({
    documentAnalysis: memory.documentAnalysis,
    confidence: memory.confidence,
    fields: Object.entries(memory.extractedFields)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([name, field]) => [name, {
        value: field.value,
        confidence: field.confidence,
        isValid: field.isValid,
        location: field.location,
      }]),
  });
}

export function createInitialMemory(sessionId: string, fileName: string, pageCount = 1): AgentMemory {
  return {
    sessionId,
    documentName: fileName,
    currentIteration: 0,
    extractedFields: {},
    processingHistory: [],
    documentAnalysis: {
      pageCount: Number.isSafeInteger(pageCount) && pageCount > 0 ? pageCount : 1,
      documentType: 'unknown',
      complexity: 'medium',
      specialFeatures: [],
    },
    confidence: 0,
    lastUpdated: Date.now(),
  };
}

const validityRank = (field: Pick<FieldData, 'isValid'>): number => (field.isValid === false ? 0 : 1);

/** Deterministic merge ordering: validity > confidence > recency. */
export function shouldReplaceField(existing: FieldData, incoming: FieldData): boolean {
  const rankDiff = validityRank(incoming) - validityRank(existing);
  if (rankDiff !== 0) return rankDiff > 0;
  const confDiff = (incoming.confidence ?? 0) - (existing.confidence ?? 0);
  if (confDiff !== 0) return confDiff > 0;
  return (incoming.extractedAt ?? 0) >= (existing.extractedAt ?? 0);
}

export function mergeField(existing: FieldData, incoming: FieldData): FieldData {
  const replace = shouldReplaceField(existing, incoming);
  const merged = replace ? { ...existing, ...incoming } : { ...incoming, ...existing };
  if (merged.location == null) {
    merged.location = replace ? (incoming.location ?? existing.location) : (existing.location ?? incoming.location);
  }
  return merged;
}

export function applyMemoryUpdate(memory: AgentMemory, update?: AgentMemoryUpdate): void {
  if (!update) return;
  if (update.extractedFields) {
    for (const [fieldName, incoming] of Object.entries(update.extractedFields)) {
      const existing = Object.hasOwn(memory.extractedFields, fieldName) ? memory.extractedFields[fieldName] : undefined;
      Object.defineProperty(memory.extractedFields, fieldName, {
        value: existing ? mergeField(existing, incoming) : incoming,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  for (const [name, review] of Object.entries(update.fieldReviews ?? {})) {
    const field = Object.hasOwn(memory.extractedFields, name) ? memory.extractedFields[name] : undefined;
    if (field?.value === review.value) {
      memory.extractedFields[name] = { ...field, isValid: review.isValid, validationMessage: review.validationMessage };
    }
  }
  if (update.documentAnalysis) Object.assign(memory.documentAnalysis, update.documentAnalysis);
  if (typeof update.confidence === 'number') memory.confidence = update.confidence;
  if (typeof update.lastUpdated === 'number') memory.lastUpdated = update.lastUpdated;
  if (update.processingHistoryItem) memory.processingHistory.push(update.processingHistoryItem);
}
