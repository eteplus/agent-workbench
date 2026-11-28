export type TextToolResult = {
  content: { type: 'text'; text: string }[];
  details?: Record<string, unknown>;
  structuredContent?: undefined;
  isError?: boolean;
};

export function createTextResult(value: unknown, isError?: boolean): TextToolResult {
  return {
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    ...(isError !== undefined ? { isError } : {}),
  };
}

// Pi 1.6.0 直接校验普通 JSON Schema 且不向扩展暴露 @earendil-works/pi-schema，
// 用 const 泛型返回字面量 schema 即可让 execute 参数自动推导，无需额外引入 TypeBox。
export function createToolSchema<
  const S extends { properties: Record<string, object>; required?: readonly string[] },
>(shape: S) {
  return { type: 'object' as const, additionalProperties: false as const, ...shape };
}
