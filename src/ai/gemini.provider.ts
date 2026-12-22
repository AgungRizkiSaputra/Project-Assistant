import { GoogleGenAI } from '@google/genai';
import {
  IAIProvider,
  AIChatMessage,
  AICompletionOptions,
  AICompletionResponse,
} from './provider.interface.js';
import { logger } from '../config/logger.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function isGeminiRateLimitError(error: any): boolean {
  const status = error?.status ?? error?.code;
  const msg = String(error?.message || error || '');
  return (
    status === 429 ||
    msg.includes('"code":429') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.toLowerCase().includes('exceeded your current quota') ||
    msg.toLowerCase().includes('rate limit')
  );
}

export function formatFriendlyGeminiError(error: any): string {
  const msg = String(error?.message || error || '');
  if (isGeminiRateLimitError(error)) {
    const retryMatch = msg.match(/retry in\s+([\d.]+)s/i) || msg.match(/"retryDelay"\s*:\s*"(\d+)s"/i);
    const waitSec = retryMatch ? Math.ceil(parseFloat(retryMatch[1])) : 60;
    return `Kuota permintaan AI per menit (Free Tier) sedang penuh. Silakan tunggu sekitar ${waitSec} detik lalu coba lagi.`;
  }
  return msg || 'Terjadi kesalahan saat menghubungi layanan AI.';
}

export class GeminiProvider implements IAIProvider {
  readonly name = 'gemini';
  private client: GoogleGenAI;
  private defaultModel: string;

  constructor(apiKey: string, defaultModel = 'gemini-3.1-flash-lite') {
    if (!apiKey) {
      throw new Error('GEMINI_API_KEY is required for GeminiProvider');
    }
    this.client = new GoogleGenAI({ apiKey });
    this.defaultModel = defaultModel;
  }

  async chat(
    messages: AIChatMessage[],
    options?: AICompletionOptions
  ): Promise<AICompletionResponse> {
    const primaryModel = options?.model || this.defaultModel;
    const fallbackModels = [
      primaryModel,
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
      'gemini-2.0-flash',
      'gemini-3.1-flash-lite',
    ].filter((m, idx, arr) => Boolean(m) && arr.indexOf(m) === idx);

    // Convert messages to Gemini format
    const systemInstruction = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n\n');

    const conversationHistory = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      }));

    let lastError: any = null;

    for (let i = 0; i < fallbackModels.length; i++) {
      const model = fallbackModels[i];
      try {
        const response = await this.client.models.generateContent({
          model,
          contents: conversationHistory,
          config: {
            systemInstruction: systemInstruction || undefined,
            temperature: options?.temperature ?? 0.7,
            maxOutputTokens: options?.maxTokens,
            responseMimeType: options?.responseMimeType,
          },
        });

        const text = response.text || '';
        const usageMetadata = response.usageMetadata;

        return {
          content: text,
          promptTokens: usageMetadata?.promptTokenCount || 0,
          completionTokens: usageMetadata?.candidatesTokenCount || 0,
          totalTokens: usageMetadata?.totalTokenCount || 0,
          model,
          provider: this.name,
        };
      } catch (error: any) {
        lastError = error;
        const rateLimited = isGeminiRateLimitError(error);
        logger.warn(
          { model, status: error?.status, rateLimited, message: error?.message },
          'Gemini model generation failed, trying fallback if available'
        );

        if (i < fallbackModels.length - 1) {
          await sleep(rateLimited ? 500 : 150);
        }
      }
    }

    logger.error({ lastError }, 'All Gemini fallback models exhausted');
    const friendlyMsg = formatFriendlyGeminiError(lastError);
    const wrappedError: any = new Error(friendlyMsg);
    wrappedError.status = isGeminiRateLimitError(lastError) ? 429 : (lastError?.status || 500);
    throw wrappedError;
  }

  async chatStructured<T>(
    messages: AIChatMessage[],
    schemaDescription: string,
    options?: AICompletionOptions
  ): Promise<{ data: T; usage: AICompletionResponse }> {
    const enrichedMessages: AIChatMessage[] = [
      ...messages,
      {
        role: 'user',
        content: `IMPORTANT: Respond ONLY with a valid JSON object matching this schema description:\n${schemaDescription}\nDo not wrap output in markdown code blocks (\`\`\`json). Output raw json string only.`,
      },
    ];

    const response = await this.chat(enrichedMessages, {
      ...options,
      temperature: options?.temperature ?? 0.2, // lower temperature for deterministic JSON
      responseMimeType: 'application/json',
    });

    try {
      // Clean possible markdown code fences if model accidentally added them
      let cleaned = response.content.trim();
      if (cleaned.startsWith('```json')) {
        cleaned = cleaned.replace(/^```json\s*/, '').replace(/\s*```$/, '');
      } else if (cleaned.startsWith('```')) {
        cleaned = cleaned.replace(/^```\s*/, '').replace(/\s*```$/, '');
      }

      try {
        const parsed = JSON.parse(cleaned) as T;
        return { data: parsed, usage: response };
      } catch {
        // Fallback: extract outermost JSON object block if extra text surrounded it
        const firstBrace = cleaned.indexOf('{');
        const lastBrace = cleaned.lastIndexOf('}');
        if (firstBrace !== -1 && lastBrace > firstBrace) {
          const extracted = cleaned.slice(firstBrace, lastBrace + 1);
          const parsed = JSON.parse(extracted) as T;
          return { data: parsed, usage: response };
        }
        throw new Error('Response does not contain a valid JSON object');
      }
    } catch (parseError) {
      logger.error({ rawContent: response.content, parseError }, 'Failed to parse structured JSON from Gemini');
      throw new Error(`Failed to parse AI JSON response: ${(parseError as Error).message}`);
    }
  }
}

