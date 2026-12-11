import { onShutdown, wireShutdownSignals } from '../core/shutdown';
import { profileFor } from '../core/config';
import { OllamaAdapter, quitLocalServer } from './ollama-adapter';
import type { PlatformConfig } from '../core/config';
import type { Logger } from '../core/logger';
import { AnthropicAdapter, GeminiAdapter, OpenAiCompatibleAdapter } from './adapters';
import { LlmClient, type ProviderAdapter } from './provider';

/**
 * Provider factory.
 *
 * Returns `null` for the `heuristic` provider. That is deliberate: the
 * heuristic path is not a fake model, it is a separate deterministic generation
 * engine, and pretending otherwise would hide which outputs came from a model
 * and which did not - a distinction that matters when a reviewer asks why a
 * test exists.
 */
export function createLlmClient(config: PlatformConfig, logger: Logger): LlmClient | null {
  if (config.llm.provider === 'heuristic') {
    logger.info('LLM provider: heuristic (deterministic, offline — no source leaves this process)');
    return null;
  }

  if (config.security.offlineOnly && config.llm.provider !== 'local') {
    throw new Error(
      `security.offlineOnly is enabled but provider "${config.llm.provider}" sends data externally. ` +
        'Use --provider heuristic or --provider local.',
    );
  }

  const adapter = createAdapter(config);
  logger.info(
    `LLM provider: ${adapter.name} (model ${adapter.model}${adapter.isLocal ? ', local' : ''}), ` +
      `budget ${config.llm.maxTotalTokens.toLocaleString()} tokens / $${config.llm.maxCostUsd}`,
  );

  const client = new LlmClient(adapter, config, logger);

  // A local model stays loaded after the platform stops unless something
  // tells it not to, so the release is registered the moment the client
  // exists rather than at the end of a happy path that an interrupt skips.
  if (adapter.isLocal) {
    wireShutdownSignals(logger);
    onShutdown(`local model ${adapter.model}`, async () => {
      await client.release();

      // Registered after the unload so the model is always released even if
      // quitting the service fails or is switched off.
      if (config.llm.quitLocalServerOnExit) {
        logger.debug('Quitting the local model server.');
        await quitLocalServer();
      }
    });
  }

  return client;
}

function createAdapter(config: PlatformConfig): ProviderAdapter {
  switch (config.llm.provider) {
    case 'anthropic':
      return new AnthropicAdapter(config.llm.model, config);
    case 'openai':
      return OpenAiCompatibleAdapter.forOpenAi(config.llm.model, config);
    case 'gemini':
      return new GeminiAdapter(config.llm.model, config);
    case 'groq':
      return OpenAiCompatibleAdapter.forGroq(config.llm.model, config);
    case 'local':
      // Ollama's native endpoint, because only it can set the context window
      // per request; the OpenAI-compatible shim cannot, which leaves a model
      // pinned to a 4,096-token default and silently clipping anything
      // larger. The adapter detects a server that does not speak the native
      // API and falls back to the shim for it.
      return new OllamaAdapter(config.llm.model, config, profileFor(config.llm.model).contextWindow);
    default:
      throw new Error(`Unsupported LLM provider: ${config.llm.provider}`);
  }
}

export { LlmClient, LlmBudgetExceededError, LlmSchemaError, extractJson, estimateTokens } from './provider';
export type { CompletionRequest, CompletionResult, ProviderAdapter } from './provider';
export * from './schemas';
export { OllamaAdapter, describeHardwareRisk, memoryCeiling, quitLocalServer } from './ollama-adapter';
