import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import { getCurrentTimestamp } from '#base/clock';
import { hashBytes } from '#base/crypto';
import { isPlainObject } from '#base/guards';

export type ResponseModelEvidence = {
  requestedModel: string | null;
  requestedModelSource: 'assistant.model_requested_alias' | 'unknown';
  actualModel: string | null;
  actualModelSource: 'assistant.responseModel' | 'unknown';
  thinkingLevel: string | null;
  providerThinkingLevel: string | null;
};

export type AssistantMessageLike = {
  role?: string;
  model?: string | null;
  provider?: string | null;
  responseModel?: string | null;
  thinkingLevel?: string | null;
  providerThinkingLevel?: string | null;
  usage?: Record<string, unknown>;
  content?: unknown;
};

function measureField(value: unknown): {
  visible: boolean;
  bytes: number | null;
  sha256: string | null;
} {
  if (value === undefined) {
    return { visible: false, bytes: null, sha256: null };
  }
  const serialized = JSON.stringify(value);
  return {
    visible: true,
    bytes: Buffer.byteLength(serialized),
    sha256: hashBytes(serialized),
  };
}

export function describeProviderRequest(payload: unknown): Record<string, unknown> {
  const data = isPlainObject(payload) ? payload : {};
  const system = data.system ?? data.instructions ?? data.systemInstruction;
  const messages = data.messages ?? data.input ?? data.contents;
  return {
    system: measureField(system),
    tools: measureField(data.tools),
    messages: measureField(messages),
    prefix: measureField(Array.isArray(messages) ? messages.slice(0, 4) : undefined),
    prefixDefinition: 'first_four_visible_messages_or_input_items',
  };
}

export function extractResponseEvidence(
  message: AssistantMessageLike | null | undefined,
): ResponseModelEvidence {
  const actualModel =
    typeof message?.responseModel === 'string' && message.responseModel.trim()
      ? message.responseModel.trim()
      : null;
  const requestedModel =
    typeof message?.model === 'string' && message.model.trim() ? message.model.trim() : null;
  return {
    requestedModel,
    requestedModelSource: requestedModel ? 'assistant.model_requested_alias' : 'unknown',
    actualModel,
    actualModelSource: actualModel ? 'assistant.responseModel' : 'unknown',
    thinkingLevel: typeof message?.thinkingLevel === 'string' ? message.thinkingLevel : null,
    providerThinkingLevel:
      typeof message?.providerThinkingLevel === 'string' ? message.providerThinkingLevel : null,
  };
}

export type RequestMetadataProvider = () => Record<string, unknown>;

export class RequestObserver {
  file: string;
  getMetadata: RequestMetadataProvider;
  active: Record<string, unknown> | null = null;

  constructor(file: string, getMetadata: RequestMetadataProvider) {
    this.file = file;
    this.getMetadata = getMetadata;
  }

  append(row: Record<string, unknown>): void {
    mkdirSync(dirname(this.file), { recursive: true });
    appendFileSync(this.file, `${JSON.stringify({ ...this.getMetadata(), ...row })}\n`, {
      mode: 0o600,
    });
  }

  begin(
    payload: unknown,
    context: { model?: { provider?: string; id?: string } | null; thinking?: string | null },
  ): void {
    if (this.active) {
      this.end(null, 'superseded_without_message_end');
    }
    this.active = {
      ...this.getMetadata(),
      requestId: randomUUID(),
      startedAt: getCurrentTimestamp(),
      provider: context.model?.provider ?? null,
      model: context.model?.id ?? null,
      thinking: context.thinking ?? null,
      fingerprints: describeProviderRequest(payload),
    };
  }

  response(event: { status?: number; headers?: Record<string, unknown> }): void {
    if (!this.active) {
      return;
    }
    this.active.responseStatus = event.status ?? null;
    this.active.responseAt = getCurrentTimestamp();
  }

  end(message: AssistantMessageLike | null, fallbackReason?: string): void {
    if (!this.active) {
      return;
    }
    const evidence = extractResponseEvidence(message);
    this.append({
      event: 'provider_request',
      ...this.active,
      ...evidence,
      endedAt: getCurrentTimestamp(),
      ...(fallbackReason ? { endReason: fallbackReason } : {}),
    });
    this.active = null;
  }
}
