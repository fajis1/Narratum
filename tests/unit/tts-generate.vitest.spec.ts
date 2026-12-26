import { describe, expect, test, vi } from 'vitest';

import {
  buildOpenAiCompatibleSpeechParams,
  buildReplicateInput,
  buildTTSCacheKey,
  extractReplicateAudioUrl,
  fetchTTSBufferWithRetry,
  generateTTSBuffer,
  isRetryableOpenAiTtsError,
  resolveReplicateLanguageValue,
} from '../../src/lib/server/tts/generate';
import { REPLICATE_KOKORO_82M_VERSIONED_MODEL } from '../../src/lib/shared/tts-provider-catalog';

describe('replicate output URL extraction', () => {
  test('returns direct URL string output', () => {
    expect(extractReplicateAudioUrl('https://replicate.delivery/audio.mp3')).toBe(
      'https://replicate.delivery/audio.mp3'
    );
  });

  test('extracts URL from FileOutput-like objects', () => {
    const output = {
      url: () => new URL('https://replicate.delivery/file.wav'),
    };
    expect(extractReplicateAudioUrl(output)).toBe('https://replicate.delivery/file.wav');
  });

  test('extracts first URL from array outputs', () => {
    const output: unknown[] = [
      { value: 'not-a-url' },
      { toString: () => 'https://replicate.delivery/chunk-0.mp3' },
      'https://replicate.delivery/chunk-1.mp3',
    ];
    expect(extractReplicateAudioUrl(output)).toBe('https://replicate.delivery/chunk-0.mp3');
  });

  test('extracts nested URL from object outputs', () => {
    const output = {
      output: {
        audio: {
          url: 'https://replicate.delivery/nested.mp3',
        },
      },
    };
    expect(extractReplicateAudioUrl(output)).toBe('https://replicate.delivery/nested.mp3');
  });

  test('returns null for non-url outputs', () => {
    const output = { status: 'ok', value: 123 };
    expect(extractReplicateAudioUrl(output)).toBeNull();
  });

  test('allows replicate.delivery subdomains', () => {
    expect(extractReplicateAudioUrl('https://pbxt.replicate.delivery/out-0.wav')).toBe(
      'https://pbxt.replicate.delivery/out-0.wav'
    );
  });

  test('rejects URLs from non-replicate hosts (SSRF guard)', () => {
    expect(extractReplicateAudioUrl('http://169.254.169.254/latest/meta-data/')).toBeNull();
    expect(extractReplicateAudioUrl('https://evil.example.com/audio.mp3')).toBeNull();
    // a host that merely embeds the allowed host as a substring must not pass
    expect(extractReplicateAudioUrl('https://replicate.delivery.evil.com/x.mp3')).toBeNull();
    expect(extractReplicateAudioUrl({ url: () => new URL('http://localhost:6379/') })).toBeNull();
  });
});

describe('TTS upstream cache identity', () => {
  test('includes language in the upstream audio cache key', () => {
    const request = {
      text: '同じ文章です。',
      voice: 'jf_alpha',
      speed: 1,
      format: 'mp3',
      model: 'kokoro',
      provider: 'custom-openai',
      apiKey: 'test',
    };

    expect(buildTTSCacheKey({ ...request, language: 'ja' }))
      .not.toBe(buildTTSCacheKey({ ...request, language: 'en' }));
  });
});

describe('OpenAI-compatible Kokoro request options', () => {
  const request = {
    text: '[λόγος](/loʊɡɒs/)',
    voice: 'af_heart',
    speed: 1,
  };

  test('disables API normalization for self-hosted Kokoro', () => {
    expect(buildOpenAiCompatibleSpeechParams({
      ...request,
      model: 'kokoro',
      provider: 'custom-openai',
    })).toMatchObject({
      normalization_options: { normalize: false },
    });
  });

  test.each([
    ['hosted OpenAI', 'openai', 'kokoro'],
    ['DeepInfra Kokoro', 'deepinfra', 'hexgrad/Kokoro-82M'],
    ['non-Kokoro custom endpoint', 'custom-openai', 'kitten-tts'],
  ])('does not send the vendor option to %s', (_label, provider, model) => {
    expect(buildOpenAiCompatibleSpeechParams({
      ...request,
      model,
      provider,
    })).not.toHaveProperty('normalization_options');
  });

  test('keeps an unsupported-field fallback for custom Kokoro servers', async () => {
    const source = await import('node:fs/promises').then(({ readFile }) => (
      readFile('src/lib/server/tts/generate.ts', 'utf8')
    ));
    expect(source).toContain('openAiCompatibleNormalizationOptionsUnsupported');
    expect(source).toContain('withoutNormalization');
  });
});

describe('Replicate language schema values', () => {
  test('uses language codes or advertised display names without a model table', () => {
    expect(resolveReplicateLanguageValue('ja-JP', [])).toBe('ja-JP');
    expect(resolveReplicateLanguageValue('ja-JP', ['en', 'ja', 'zh'])).toBe('ja');
    expect(resolveReplicateLanguageValue('ja-JP', ['English', 'Japanese'])).toBe('Japanese');
    expect(resolveReplicateLanguageValue('ja-JP', ['English', 'French'])).toBeNull();
  });

  test('includes language_code for the built-in Replicate Kokoro model', async () => {
    await expect(buildReplicateInput({
      text: 'Hello world',
      voice: 'af_sarah',
      speed: 1,
      format: 'mp3',
      model: REPLICATE_KOKORO_82M_VERSIONED_MODEL,
      language: 'en',
      provider: 'replicate',
      apiKey: 'r8_token',
      testNamespace: null,
    })).resolves.toEqual({
      text: 'Hello world',
      voice: 'af_sarah',
      language_code: 'a',
    });

    await expect(buildReplicateInput({
      text: 'Hello world',
      voice: 'bf_emma',
      speed: 1,
      format: 'mp3',
      model: REPLICATE_KOKORO_82M_VERSIONED_MODEL,
      language: 'en',
      provider: 'replicate',
      apiKey: 'r8_token',
      testNamespace: null,
    })).resolves.toEqual({
      text: 'Hello world',
      voice: 'bf_emma',
      language_code: 'b',
    });

    await expect(buildReplicateInput({
      text: 'Hello world',
      voice: 'af_sarah',
      speed: 1,
      format: 'mp3',
      model: REPLICATE_KOKORO_82M_VERSIONED_MODEL,
      provider: 'replicate',
      apiKey: 'r8_token',
      testNamespace: null,
    })).resolves.toEqual({
      text: 'Hello world',
      voice: 'af_sarah',
      language_code: 'a',
    });
  });
});

describe('speech-sdk request resolution', () => {
  test('rejects unknown provider prefixes before any network call', async () => {
    await expect(generateTTSBuffer({
      text: 'hello',
      voice: 'alloy',
      speed: 1,
      model: 'doesnotexist/some-model',
      provider: 'speech-sdk',
      apiKey: 'unused',
    })).rejects.toThrow('Unknown Speech SDK provider prefix');
  });

  test('rejects models missing the provider/model form', async () => {
    for (const model of ['openai', 'openai/', '/gpt-4o-mini-tts']) {
      await expect(generateTTSBuffer({
        text: 'hello',
        voice: 'alloy',
        speed: 1,
        model,
        provider: 'speech-sdk',
        apiKey: 'unused',
      })).rejects.toThrow('Expected "provider/model"');
    }
  });
});

describe('OpenAI-compatible TTS transient error retries', () => {
  const params = {
    model: 'kokoro',
    voice: 'af_heart',
    input: 'Hello world',
    speed: 1,
  };

  test('classifies transient HTTP and socket errors as retryable', () => {
    for (const status of [408, 429, 503]) {
      expect(isRetryableOpenAiTtsError(Object.assign(new Error('transient'), { status }))).toBe(true);
    }
    expect(isRetryableOpenAiTtsError(Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }))).toBe(true);
    expect(isRetryableOpenAiTtsError(Object.assign(new Error('reset'), { code: 'ECONNRESET' }))).toBe(true);
    expect(isRetryableOpenAiTtsError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))).toBe(true);
    expect(isRetryableOpenAiTtsError(new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET' } }))).toBe(true);

    for (const status of [400, 401, 403, 404]) {
      expect(isRetryableOpenAiTtsError(Object.assign(new Error('config error'), { status }))).toBe(false);
    }
    expect(isRetryableOpenAiTtsError(new Error('Unexpected encoder error'))).toBe(false);
  });

  test('retries when speech.create fails with UND_ERR_SOCKET and succeeds on retry', async () => {
    const audioBytes = new TextEncoder().encode('mp3-data').buffer;
    const create = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }))
      .mockResolvedValueOnce({ arrayBuffer: async () => audioBytes });
    const openai = { audio: { speech: { create } } } as unknown as Parameters<typeof fetchTTSBufferWithRetry>[0];

    const result = await fetchTTSBufferWithRetry(openai, params, new AbortController().signal, 2);
    expect(create).toHaveBeenCalledTimes(2);
    expect(result.toString('utf8')).toBe('mp3-data');
  });

  test('retries when response.arrayBuffer fails mid-stream with UND_ERR_SOCKET', async () => {
    const audioBytes = new TextEncoder().encode('recovered-mp3').buffer;
    const create = vi.fn()
      .mockResolvedValueOnce({
        arrayBuffer: async () => {
          throw new TypeError('terminated', {
            cause: Object.assign(new Error('other side closed'), { name: 'SocketError', code: 'UND_ERR_SOCKET' }),
          });
        },
      })
      .mockResolvedValueOnce({ arrayBuffer: async () => audioBytes });
    const openai = { audio: { speech: { create } } } as unknown as Parameters<typeof fetchTTSBufferWithRetry>[0];

    const result = await fetchTTSBufferWithRetry(openai, params, new AbortController().signal, 2);
    expect(create).toHaveBeenCalledTimes(2);
    expect(result.toString('utf8')).toBe('recovered-mp3');
  });

  test('does not retry HTTP 400 or unknown non-transient errors', async () => {
    const badRequest = Object.assign(new Error('Bad Request'), { status: 400 });
    const createBad = vi.fn().mockRejectedValue(badRequest);
    const openaiBad = { audio: { speech: { create: createBad } } } as unknown as Parameters<typeof fetchTTSBufferWithRetry>[0];
    await expect(fetchTTSBufferWithRetry(openaiBad, params, new AbortController().signal, 2)).rejects.toBe(badRequest);
    expect(createBad).toHaveBeenCalledTimes(1);

    const unknownError = new Error('Unexpected encoder error');
    const createUnknown = vi.fn().mockRejectedValue(unknownError);
    const openaiUnknown = { audio: { speech: { create: createUnknown } } } as unknown as Parameters<typeof fetchTTSBufferWithRetry>[0];
    await expect(fetchTTSBufferWithRetry(openaiUnknown, params, new AbortController().signal, 2)).rejects.toBe(unknownError);
    expect(createUnknown).toHaveBeenCalledTimes(1);
  });
});
