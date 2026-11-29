export type LlmBackend = 'custom' | 'pi' | 'off' | 'unresolved';

export interface LlmRequest {
  prompt: string;
  systemPrompt?: string;
  /** Overrides llm.maxTokens for this call. */
  maxTokens?: number;
  /** Overrides llm.temperature; null means "send no temperature". */
  temperature?: number | null;
}

export interface LlmUsage {
  input: number;
  output: number;
  total?: number;
  costUsd?: number;
}

export interface LlmResponse {
  text: string;
  provider: string;
  model: string;
  finishReason?: string;
  usage?: LlmUsage;
}

export interface LlmStatus {
  backend: LlmBackend;
  provider: string | null;
  model: string | null;
  authenticated: boolean;
  /** Human readable source, e.g. "OAuth", "ANTHROPIC_API_KEY", an endpoint URL. */
  detail: string;
}

export interface LlmClient {
  readonly backend: LlmBackend;
  complete(request: LlmRequest, options?: { signal?: AbortSignal }): Promise<LlmResponse>;
  /** Resolves auth without sending a prompt; may refresh OAuth when needed. */
  status(options?: { signal?: AbortSignal }): Promise<LlmStatus>;
}
