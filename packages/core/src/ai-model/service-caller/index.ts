import type { AIUsageInfo } from '@/types';
import type { CodeGenerationChunk, StreamingCallback } from '@/types';

// Error class that preserves usage and rawResponse when AI call parsing fails
export class AIResponseParseError extends Error {
  usage?: AIUsageInfo;
  rawResponse: string;

  constructor(message: string, rawResponse: string, usage?: AIUsageInfo) {
    super(message);
    this.name = 'AIResponseParseError';
    this.rawResponse = rawResponse;
    this.usage = usage;
  }
}
import {
  type IModelConfig,
  MIDSCENE_LANGFUSE_DEBUG,
  MIDSCENE_LANGSMITH_DEBUG,
  type TModelFamily,
  globalConfigManager,
} from '@midscene/shared/env';

import { getDebug } from '@midscene/shared/logger';
import { assert, ifInBrowser } from '@midscene/shared/utils';
import OpenAI from 'openai';
import type { ChatCompletionMessageParam } from 'openai/resources/index';
import type { Stream } from 'openai/streaming';
import { type ModelRuntime, getModelRuntime } from '../models';
import type { AIArgs } from '../types';
import {
  callAIWithCodexAppServer,
  isCodexAppServerProvider,
} from './codex-app-server';
import type { JsonParserSource } from './json';
import {
  buildRequestAbortSignal,
  isHardTimeoutError,
  resolveEffectiveTimeoutMs,
} from './request-timeout';
export {
  extractJSONFromCodeBlock,
  normalJsonParser,
  safeParseJson,
} from './json';
export type { JsonParser } from './json';

function stringifyForDebug(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch (_error) {
    return String(value);
  }
}

export async function createChatClient({
  modelConfig,
}: {
  modelConfig: IModelConfig;
}): Promise<{
  completion: OpenAI.Chat.Completions;
  modelName: string;
  modelDescription: string;
  modelFamily: TModelFamily | undefined;
}> {
  const {
    socksProxy,
    httpProxy,
    modelName,
    openaiBaseURL,
    openaiApiKey,
    openaiExtraConfig,
    modelDescription,
    modelFamily,
    createOpenAIClient,
    timeout,
  } = modelConfig;

  let proxyAgent: any = undefined;
  const warnClient = getDebug('ai:call', { console: true });
  const debugProxy = getDebug('ai:call:proxy');
  const warnProxy = getDebug('ai:call:proxy', { console: true });

  // Helper function to sanitize proxy URL for logging (remove credentials)
  // Uses URL API instead of regex to avoid ReDoS vulnerabilities
  const sanitizeProxyUrl = (url: string): string => {
    try {
      const parsed = new URL(url);
      if (parsed.username) {
        // Keep username for debugging, hide password for security
        parsed.password = '****';
        return parsed.href;
      }
      return url;
    } catch {
      // If URL parsing fails, return original URL (will be caught later)
      return url;
    }
  };

  if (httpProxy) {
    debugProxy('using http proxy', sanitizeProxyUrl(httpProxy));
    if (ifInBrowser) {
      warnProxy(
        'HTTP proxy is configured but not supported in browser environment',
      );
    } else {
      // Dynamic import with variable to avoid bundler static analysis
      const moduleName = 'undici';
      const { ProxyAgent } = await import(moduleName);
      proxyAgent = new ProxyAgent({
        uri: httpProxy,
        // Note: authentication is handled via the URI (e.g., http://user:pass@proxy.com:8080)
      });
    }
  } else if (socksProxy) {
    debugProxy('using socks proxy', sanitizeProxyUrl(socksProxy));
    if (ifInBrowser) {
      warnProxy(
        'SOCKS proxy is configured but not supported in browser environment',
      );
    } else {
      try {
        // Dynamic import with variable to avoid bundler static analysis
        const moduleName = 'fetch-socks';
        const { socksDispatcher } = await import(moduleName);
        // Parse SOCKS proxy URL (e.g., socks5://127.0.0.1:1080)
        const proxyUrl = new URL(socksProxy);

        // Validate hostname
        if (!proxyUrl.hostname) {
          throw new Error('SOCKS proxy URL must include a valid hostname');
        }

        // Validate and parse port
        const port = Number.parseInt(proxyUrl.port, 10);
        if (!proxyUrl.port || Number.isNaN(port)) {
          throw new Error('SOCKS proxy URL must include a valid port');
        }

        // Parse SOCKS version from protocol
        const protocol = proxyUrl.protocol.replace(':', '');
        const socksType =
          protocol === 'socks4' ? 4 : protocol === 'socks5' ? 5 : 5;

        proxyAgent = socksDispatcher({
          type: socksType,
          host: proxyUrl.hostname,
          port,
          ...(proxyUrl.username
            ? {
                userId: decodeURIComponent(proxyUrl.username),
                password: decodeURIComponent(proxyUrl.password || ''),
              }
            : {}),
        });
        debugProxy('socks proxy configured successfully', {
          type: socksType,
          host: proxyUrl.hostname,
          port: port,
        });
      } catch (error) {
        warnProxy('Failed to configure SOCKS proxy:', error);
        throw new Error(
          `Invalid SOCKS proxy URL: ${socksProxy}. Expected format: socks4://host:port, socks5://host:port, or with authentication: socks5://user:pass@host:port`,
        );
      }
    }
  }

  const effectiveTimeoutMs = resolveEffectiveTimeoutMs({ timeout });
  const openAIOptions = {
    baseURL: openaiBaseURL,
    apiKey: openaiApiKey,
    // Use fetchOptions.dispatcher for fetch-based SDK instead of httpAgent
    // Note: Type assertion needed due to undici version mismatch between dependencies
    ...(proxyAgent ? { fetchOptions: { dispatcher: proxyAgent as any } } : {}),
    ...openaiExtraConfig,
    // Midscene already handles retries in callAI(), so disable SDK-level retries
    // to avoid duplicate attempts and duplicated backoff latency.
    maxRetries: 0,
    // When disabled (timeoutMs === null) fall through to the SDK default so
    // only the caller-provided abortSignal can cancel the request.
    ...(effectiveTimeoutMs !== null ? { timeout: effectiveTimeoutMs } : {}),
    dangerouslyAllowBrowser: true,
  };

  const baseOpenAI = new OpenAI(openAIOptions);

  let openai: OpenAI = baseOpenAI;

  // LangSmith wrapper
  if (
    openai &&
    globalConfigManager.getEnvConfigInBoolean(MIDSCENE_LANGSMITH_DEBUG)
  ) {
    if (ifInBrowser) {
      throw new Error('langsmith is not supported in browser');
    }
    warnClient('DEBUGGING MODE: langsmith wrapper enabled');
    // Use variable to prevent static analysis by bundlers
    const langsmithModule = 'langsmith/wrappers';
    const { wrapOpenAI } = await import(langsmithModule);
    openai = wrapOpenAI(openai);
  }

  // Langfuse wrapper
  if (
    openai &&
    globalConfigManager.getEnvConfigInBoolean(MIDSCENE_LANGFUSE_DEBUG)
  ) {
    if (ifInBrowser) {
      throw new Error('langfuse is not supported in browser');
    }
    warnClient('DEBUGGING MODE: langfuse wrapper enabled');
    // Use variable to prevent static analysis by bundlers
    const langfuseModule = '@langfuse/openai';
    const { observeOpenAI } = await import(langfuseModule);
    openai = observeOpenAI(openai);
  }

  if (createOpenAIClient) {
    const wrappedClient = await createOpenAIClient(baseOpenAI, openAIOptions);

    if (wrappedClient) {
      openai = wrappedClient as OpenAI;
    }
  }

  return {
    completion: openai.chat.completions,
    modelName,
    modelDescription,
    modelFamily,
  };
}

export async function callAI(
  messages: ChatCompletionMessageParam[],
  modelRuntime: ModelRuntime,
  options?: {
    stream?: boolean;
    onChunk?: StreamingCallback;
    abortSignal?: AbortSignal;
    requiresOriginalImageDetail?: boolean;
  },
): Promise<{
  content: string;
  reasoning_content?: string;
  usage?: AIUsageInfo;
  isStreamed: boolean;
}> {
  const { config: modelConfig, adapter } = modelRuntime;

  if (isCodexAppServerProvider(modelConfig.openaiBaseURL)) {
    return callAIWithCodexAppServer(messages, modelConfig, {
      stream: options?.stream,
      onChunk: options?.onChunk,
      reasoningEnabled: modelConfig.reasoningEnabled,
      abortSignal: options?.abortSignal,
    });
  }

  const { completion, modelName, modelDescription, modelFamily } =
    await createChatClient({
      modelConfig,
    });
  const effectiveTimeoutMs = resolveEffectiveTimeoutMs(modelConfig);

  const extraBody = modelConfig.extraBody;

  const debugCall = getDebug('ai:call');
  const warnCall = getDebug('ai:call', { console: true });
  const debugProfileStats = getDebug('ai:profile:stats');
  const debugProfileDetail = getDebug('ai:profile:detail');

  const startTime = Date.now();

  const isStreaming = options?.stream && options?.onChunk;
  const chatCompletionInput = {
    intent: modelConfig.intent,
    userConfig: {
      temperature: modelConfig.temperature,
      reasoningEnabled: modelConfig.reasoningEnabled,
      reasoningEffort: modelConfig.reasoningEffort,
      reasoningBudget: modelConfig.reasoningBudget,
    },
    requiresOriginalImageDetail: options?.requiresOriginalImageDetail,
  };
  const { config: adapterChatCompletionParams } =
    adapter.chatCompletion.buildChatCompletionParams(chatCompletionInput);
  debugCall(
    `adapter chat completion params: ${stringifyForDebug({
      config: adapterChatCompletionParams,
    })}`,
  );
  let content: string | undefined;
  let accumulated = '';
  let accumulatedReasoning = '';
  let usage: OpenAI.CompletionUsage | undefined;
  let timeCost: number | undefined;
  let requestId: string | null | undefined;

  const hasUsableText = (value: string | null | undefined): value is string =>
    typeof value === 'string' && value.trim().length > 0;

  const buildUsageInfo = (
    usageData?: OpenAI.CompletionUsage,
    requestId?: string | null,
  ) => {
    if (!usageData) return undefined;

    const cachedInputTokens = (
      usageData as { prompt_tokens_details?: { cached_tokens?: number } }
    )?.prompt_tokens_details?.cached_tokens;

    return {
      ...usageData,
      prompt_tokens: usageData.prompt_tokens ?? 0,
      completion_tokens: usageData.completion_tokens ?? 0,
      total_tokens: usageData.total_tokens ?? 0,
      cached_input: cachedInputTokens ?? 0,
      time_cost: timeCost ?? 0,
      model_name: modelName,
      model_description: modelDescription,
      slot: modelConfig.slot,
      // Agent task layers fill semantic intent after the raw model call.
      intent: undefined,
      request_id: requestId ?? undefined,
    } satisfies AIUsageInfo;
  };

  const requestConfig = {
    ...adapterChatCompletionParams,
    ...(extraBody ?? {}),
  };
  const temperature = requestConfig.temperature;

  const imageDetail =
    adapter.chatCompletion.resolveImageDetail(chatCompletionInput);

  // Some adapters request original image detail to preserve screenshot
  // resolution for localization-sensitive tasks.
  const messagesWithImageDetail: ChatCompletionMessageParam[] = (() => {
    if (!imageDetail) {
      return messages;
    }

    return messages.map((msg) => {
      if (!Array.isArray(msg.content)) {
        return msg;
      }

      const content = msg.content.map((part) => {
        if (part && part.type === 'image_url' && part.image_url?.url) {
          return {
            ...part,
            image_url: {
              ...part.image_url,
              detail: imageDetail,
            },
          };
        }
        return part;
      });

      return {
        ...msg,
        content,
      } as ChatCompletionMessageParam;
    });
  })();

  try {
    debugCall(
      `sending ${isStreaming ? 'streaming ' : ''}request to ${modelName}`,
    );

    if (isStreaming) {
      const { signal: streamSignal, cleanup: cleanupStreamSignal } =
        buildRequestAbortSignal(effectiveTimeoutMs, options?.abortSignal);
      try {
        const stream = (await completion.create(
          {
            model: modelName,
            messages: messagesWithImageDetail,
            ...requestConfig,
            stream: true,
          },
          {
            stream: true,
            signal: streamSignal,
          },
        )) as Stream<OpenAI.Chat.Completions.ChatCompletionChunk> & {
          _request_id?: string | null;
        };

        requestId = stream._request_id;

        for await (const chunk of stream) {
          const content = chunk.choices?.[0]?.delta?.content || '';
          const reasoning_content =
            (chunk.choices?.[0]?.delta as any)?.reasoning_content || '';

          // Check for usage info in any chunk (OpenAI provides usage in separate chunks)
          if (chunk.usage) {
            usage = chunk.usage;
          }

          if (content || reasoning_content) {
            accumulated += content;
            accumulatedReasoning += reasoning_content;
            const chunkData: CodeGenerationChunk = {
              content,
              reasoning_content,
              accumulated,
              isComplete: false,
              usage: undefined,
            };
            options.onChunk!(chunkData);
          }

          // Check if stream is complete
          if (chunk.choices?.[0]?.finish_reason) {
            timeCost = Date.now() - startTime;

            // If usage is not available from the stream, provide a basic usage info
            if (!usage) {
              // Estimate token counts based on content length (rough approximation)
              const estimatedTokens = Math.max(
                1,
                Math.floor(accumulated.length / 4),
              );
              usage = {
                prompt_tokens: estimatedTokens,
                completion_tokens: estimatedTokens,
                total_tokens: estimatedTokens * 2,
              };
            }

            // Send final chunk
            const finalChunk: CodeGenerationChunk = {
              content: '',
              accumulated,
              reasoning_content: '',
              isComplete: true,
              usage: buildUsageInfo(usage, requestId),
            };
            options.onChunk!(finalChunk);
            break;
          }
        }
      } finally {
        cleanupStreamSignal();
      }
      content = accumulated;
      debugProfileStats(
        `streaming model, ${modelName}, mode, ${modelFamily || 'default'}, cost-ms, ${timeCost}, temperature, ${temperature ?? ''}`,
      );
    } else {
      // Non-streaming with retry logic
      const retryCount = modelConfig.retryCount ?? 1;
      const retryInterval = modelConfig.retryInterval ?? 2000;
      const maxAttempts = retryCount + 1; // retryCount=1 means 2 total attempts (1 initial + 1 retry)

      let lastError: Error | undefined;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const { signal: attemptSignal, cleanup: cleanupAttemptSignal } =
          buildRequestAbortSignal(effectiveTimeoutMs, options?.abortSignal);
        try {
          const result = await completion.create(
            {
              model: modelName,
              messages: messagesWithImageDetail,
              ...requestConfig,
              stream: false,
            } as any,
            { signal: attemptSignal },
          );

          timeCost = Date.now() - startTime;

          debugProfileStats(
            `model, ${modelName}, mode, ${modelFamily || 'default'}, prompt-tokens, ${result.usage?.prompt_tokens || ''}, completion-tokens, ${result.usage?.completion_tokens || ''}, total-tokens, ${result.usage?.total_tokens || ''}, cost-ms, ${timeCost}, requestId, ${result._request_id || ''}, temperature, ${temperature ?? ''}`,
          );

          debugProfileDetail(
            `model usage detail: ${JSON.stringify(result.usage)}`,
          );

          if (!result.choices) {
            throw new Error(
              `invalid response from LLM service: ${JSON.stringify(result)}`,
            );
          }

          content = result.choices[0].message.content!;
          accumulatedReasoning =
            (result.choices[0].message as any)?.reasoning_content || '';
          usage = result.usage;
          requestId = result._request_id;

          if (!hasUsableText(content) && hasUsableText(accumulatedReasoning)) {
            warnCall('empty content from AI model, using reasoning content');
            content = accumulatedReasoning;
          }

          if (!hasUsableText(content)) {
            throw new AIResponseParseError(
              'empty content from AI model',
              JSON.stringify(result),
              buildUsageInfo(usage, requestId),
            );
          }

          break; // Success, exit retry loop
        } catch (error) {
          lastError = error as Error;
          const wasHardTimeout = isHardTimeoutError(lastError);
          if (wasHardTimeout) {
            warnCall(
              `AI call hit hard timeout (${effectiveTimeoutMs}ms, attempt ${attempt}/${maxAttempts}, model ${modelName}, slot ${modelConfig.slot})`,
            );
          }
          // Do not retry if the request was aborted by the caller
          if (options?.abortSignal?.aborted) {
            break;
          }
          if (attempt < maxAttempts) {
            warnCall(
              `AI call failed (attempt ${attempt}/${maxAttempts}), retrying in ${retryInterval}ms... Error: ${lastError.message}`,
            );
            await new Promise((resolve) => setTimeout(resolve, retryInterval));
          }
        } finally {
          cleanupAttemptSignal();
        }
      }

      if (!content) {
        throw lastError;
      }
    }

    debugCall(`response reasoning content: ${accumulatedReasoning}`);
    debugCall(`response content: ${content}`);

    // Ensure we always have usage info for streaming responses
    if (isStreaming && !usage) {
      // Estimate token counts based on content length (rough approximation)
      const estimatedTokens = Math.max(
        1,
        Math.floor((content || '').length / 4),
      );
      usage = {
        prompt_tokens: estimatedTokens,
        completion_tokens: estimatedTokens,
        total_tokens: estimatedTokens * 2,
      } as OpenAI.CompletionUsage;
    }

    return {
      content: content || '',
      reasoning_content: accumulatedReasoning || undefined,
      usage: buildUsageInfo(usage, requestId),
      isStreamed: !!isStreaming,
    };
  } catch (e: any) {
    warnCall('call AI error', e);

    if (e instanceof AIResponseParseError) {
      throw e;
    }

    const newError = new Error(
      `failed to call ${isStreaming ? 'streaming ' : ''}AI model service (${modelName}): ${e.message}\nTrouble shooting: https://midscenejs.com/model-provider.html`,
      {
        cause: e,
      },
    );
    throw newError;
  }
}

export async function callAIWithObjectResponse<T>(
  messages: ChatCompletionMessageParam[],
  // Keep IModelConfig compatibility for midscene-example/connectivity-test/tests/connectivity.test.ts; internal workflow callers should pass ModelRuntime instead.
  model: IModelConfig | ModelRuntime,
  options?: {
    abortSignal?: AbortSignal;
    jsonParserSource?: JsonParserSource;
    /**
     * Multi-sample options. When any of these is set, the underlying
     * completion call uses the requested `n`, `temperature`, and `logprobs`,
     * and `samples?` is populated in the return value.
     *
     * Defaults are preserved when all three are undefined (i.e. zero impact
     * on the existing single-shot flow).
     */
    n?: number;
    temperature?: number;
    logprobs?: boolean;
    topLogprobs?: number;
  },
): Promise<{
  // TODO: `content` is a misleading name here because this is already the parsed object response. Consider renaming it to `object` or `data`.
  content: T;
  contentString: string;
  usage?: AIUsageInfo;
  reasoning_content?: string;
  /**
   * Per-sample parsed objects, present only when `n > 1` or `logprobs` was
   * requested. The first sample is also returned as `content`. `avgLogprob`
   * is the mean per-token log probability of the completion when the
   * backend reported logprobs.
   */
  samples?: Array<{
    content: T;
    contentString: string;
    avgLogprob?: number;
  }>;
}> {
  const modelRuntime = resolveCompatibleModelRuntime(model);
  const { config: modelConfig, adapter } = modelRuntime;
  const wantSamples =
    (options?.n !== undefined && options.n > 1) || options?.logprobs === true;

  if (!wantSamples) {
    const response = await callAI(messages, modelRuntime, {
      abortSignal: options?.abortSignal,
    });
    assert(response, 'empty response');
    const jsonContent = adapter.jsonParser(response.content, {
      source: options?.jsonParserSource ?? 'generic-object',
    });
    if (typeof jsonContent !== 'object') {
      throw new AIResponseParseError(
        `failed to parse json response from model (${modelConfig.modelName}): ${response.content}`,
        response.content,
        response.usage,
      );
    }
    return {
      content: jsonContent as T,
      contentString: response.content,
      usage: response.usage,
      reasoning_content: response.reasoning_content,
    };
  }

  // Multi-sample path: ask the backend for n completions + (optionally) logprobs.
  const samples = await callAISamples(messages, modelRuntime, {
    n: options?.n ?? 1,
    temperature: options?.temperature,
    logprobs: options?.logprobs,
    topLogprobs: options?.topLogprobs,
    abortSignal: options?.abortSignal,
  });

  const parsedSamples: Array<{
    content: T;
    contentString: string;
    avgLogprob?: number;
  }> = [];
  for (const sample of samples.rawSamples) {
    const parsed = adapter.jsonParser(sample.content, {
      source: options?.jsonParserSource ?? 'generic-object',
    });
    if (typeof parsed !== 'object' || parsed === null) {
      // Skip unparseable samples rather than failing the whole batch.
      // UI-Zoomer explicitly throws when ALL samples fail to parse.
      continue;
    }
    parsedSamples.push({
      content: parsed as T,
      contentString: sample.content,
      avgLogprob: sample.avgLogprob,
    });
  }

  if (parsedSamples.length === 0) {
    throw new AIResponseParseError(
      `failed to parse any sample from multi-sample model response (${modelConfig.modelName})`,
      samples.rawSamples.map((s) => s.content).join('\n---\n'),
      samples.usage,
    );
  }

  return {
    content: parsedSamples[0].content,
    contentString: parsedSamples[0].contentString,
    usage: samples.usage,
    reasoning_content: samples.reasoning_content,
    samples: parsedSamples,
  };
}

/**
 * Internal helper for multi-sample / logprob-bearing completion calls.
 * Bypasses the streaming-aware `callAI` because the multi-sample path is
 * always non-streaming and needs raw `choices[]` access.
 */
async function callAISamples(
  messages: ChatCompletionMessageParam[],
  modelRuntime: ModelRuntime,
  options: {
    n: number;
    temperature?: number;
    logprobs?: boolean;
    topLogprobs?: number;
    abortSignal?: AbortSignal;
  },
): Promise<{
  rawSamples: Array<{ content: string; avgLogprob?: number }>;
  usage?: AIUsageInfo;
  reasoning_content?: string;
}> {
  const { config: modelConfig, adapter } = modelRuntime;

  if (isCodexAppServerProvider(modelConfig.openaiBaseURL)) {
    throw new Error(
      'multi-sample sampling is not supported with the codex-app-server provider',
    );
  }

  const { completion, modelName, modelDescription, modelFamily } =
    await createChatClient({ modelConfig });
  const effectiveTimeoutMs = resolveEffectiveTimeoutMs(modelConfig);
  const extraBody = modelConfig.extraBody;

  const chatCompletionInput = {
    intent: modelConfig.intent,
    userConfig: {
      temperature: options.temperature ?? modelConfig.temperature,
      reasoningEnabled: modelConfig.reasoningEnabled,
      reasoningEffort: modelConfig.reasoningEffort,
      reasoningBudget: modelConfig.reasoningBudget,
    },
    requiresOriginalImageDetail: false,
  };
  const { config: adapterChatCompletionParams } =
    adapter.chatCompletion.buildChatCompletionParams(chatCompletionInput);
  const requestConfig = {
    ...adapterChatCompletionParams,
    ...(extraBody ?? {}),
    ...(options.temperature !== undefined
      ? { temperature: options.temperature }
      : {}),
    n: options.n,
    ...(options.logprobs
      ? {
          logprobs: true,
          top_logprobs: options.topLogprobs ?? 5,
        }
      : {}),
  };

  const retryCount = modelConfig.retryCount ?? 1;
  const retryInterval = modelConfig.retryInterval ?? 2000;
  const maxAttempts = retryCount + 1;

  let lastError: Error | undefined;
  let finalResult: any;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const { signal: attemptSignal, cleanup } = buildRequestAbortSignal(
      effectiveTimeoutMs,
      options.abortSignal,
    );
    try {
      finalResult = await completion.create(
        {
          model: modelName,
          messages,
          ...requestConfig,
          stream: false,
        } as any,
        { signal: attemptSignal },
      );
      break;
    } catch (error) {
      lastError = error as Error;
      if (options.abortSignal?.aborted) break;
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, retryInterval));
      }
    } finally {
      cleanup();
    }
  }

  if (!finalResult) {
    throw (
      lastError ??
      new Error(
        `failed to call ${modelName} for multi-sample: no result after ${maxAttempts} attempts`,
      )
    );
  }

  const choices = finalResult.choices;
  assert(
    Array.isArray(choices) && choices.length > 0,
    `multi-sample response had no choices: ${JSON.stringify(finalResult)}`,
  );

  const rawSamples: Array<{ content: string; avgLogprob?: number }> = [];
  let reasoning_content: string | undefined;
  for (const choice of choices) {
    const content = choice?.message?.content ?? '';
    const reasoningFromChoice =
      (choice?.message as any)?.reasoning_content || '';
    if (reasoningFromChoice && !reasoning_content) {
      reasoning_content = reasoningFromChoice;
    }
    let avgLogprob: number | undefined;
    const tokenLogprobs = choice?.logprobs?.content;
    if (Array.isArray(tokenLogprobs) && tokenLogprobs.length > 0) {
      let sum = 0;
      let n = 0;
      for (const t of tokenLogprobs) {
        if (typeof t?.logprob === 'number') {
          sum += t.logprob;
          n += 1;
        }
      }
      if (n > 0) avgLogprob = sum / n;
    }
    rawSamples.push({ content, avgLogprob });
  }

  const cachedInputTokens = (
    finalResult.usage as
      | { prompt_tokens_details?: { cached_tokens?: number } }
      | undefined
  )?.prompt_tokens_details?.cached_tokens;
  const usage: AIUsageInfo | undefined = finalResult.usage
    ? {
        ...finalResult.usage,
        prompt_tokens: finalResult.usage.prompt_tokens ?? 0,
        completion_tokens: finalResult.usage.completion_tokens ?? 0,
        total_tokens: finalResult.usage.total_tokens ?? 0,
        cached_input: cachedInputTokens ?? 0,
        time_cost: 0,
        model_name: modelName,
        model_description: modelDescription,
        slot: modelConfig.slot,
        intent: undefined,
        request_id: finalResult._request_id ?? undefined,
      }
    : undefined;

  return { rawSamples, usage, reasoning_content };
}

function resolveCompatibleModelRuntime(
  model: IModelConfig | ModelRuntime,
): ModelRuntime {
  if ('config' in model && 'adapter' in model) {
    return model;
  }

  return getModelRuntime(model);
}

export async function callAIWithStringResponse(
  msgs: AIArgs,
  modelRuntime: ModelRuntime,
  options?: {
    abortSignal?: AbortSignal;
  },
): Promise<{ content: string; usage?: AIUsageInfo }> {
  const { content, usage } = await callAI(msgs, modelRuntime, {
    abortSignal: options?.abortSignal,
  });
  return { content, usage };
}
