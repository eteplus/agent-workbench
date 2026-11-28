export function isNonEmptyText(value: unknown, limit = 12000): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= limit;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
