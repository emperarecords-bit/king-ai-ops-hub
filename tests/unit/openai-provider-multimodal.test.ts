import { beforeEach, describe, expect, it, vi } from 'vitest';

const createMock = vi.fn();

vi.mock('openai', () => {
  class MockAPIError extends Error {
    status?: number;
    constructor(status?: number, message = 'API error') {
      super(message);
      this.status = status;
    }
  }
  class MockOpenAI {
    chat = {
      completions: {
        create: createMock,
      },
    };
  }
  return {
    default: MockOpenAI,
    APIError: MockAPIError,
  };
});

import { OpenAIProvider } from '@/providers/openai';
import type { AgentRequest } from '@/types/provider';

function baseRequest(turns: AgentRequest['turns']): AgentRequest {
  return {
    model: 'gpt-4o',
    system: 'You are a helpful reviewer.',
    turns,
    temperature: 0.2,
    maxOutputTokens: 256,
    timeoutMs: 10_000,
  };
}

describe('OpenAIProvider â€” multimodal TurnDocument and TurnImage mapping', () => {
  beforeEach(() => {
    createMock.mockReset();
    createMock.mockResolvedValue({
      id: 'chatcmpl-test',
      model: 'gpt-4o',
      choices: [{ message: { content: 'Reviewed.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
  });

  it('maps TurnDocument into a Chat Completions file content part with filename and base64 data URL', async () => {
    const provider = new OpenAIProvider('test-key');
    await provider.execute(
      baseRequest([
        {
          role: 'user',
          content: 'Check the electrical schedule.',
          documents: [
            {
              filename: 'sheet-E1.pdf',
              mediaType: 'application/pdf',
              dataBase64: 'JVBERi0xLjQ=',
            },
          ],
        },
      ]),
    );

    expect(createMock).toHaveBeenCalledTimes(1);
    const payload = createMock.mock.calls[0]![0];
    expect(payload.messages).toEqual([
      { role: 'system', content: 'You are a helpful reviewer.' },
      {
        role: 'user',
        content: [
          {
            type: 'file',
            file: {
              filename: 'sheet-E1.pdf',
              file_data: 'data:application/pdf;base64,JVBERi0xLjQ=',
            },
          },
          { type: 'text', text: 'Check the electrical schedule.' },
        ],
      },
    ]);
  });

  it('falls back to document.pdf when TurnDocument.filename is omitted', async () => {
    const provider = new OpenAIProvider('test-key');
    await provider.execute(
      baseRequest([
        {
          role: 'user',
          content: 'Review this PDF.',
          documents: [
            {
              mediaType: 'application/pdf',
              dataBase64: 'JVBERi0xLjQ=',
            },
          ],
        },
      ]),
    );

    const payload = createMock.mock.calls[0]![0];
    expect(payload.messages[1].content[0]).toEqual({
      type: 'file',
      file: {
        filename: 'document.pdf',
        file_data: 'data:application/pdf;base64,JVBERi0xLjQ=',
      },
    });
  });

  it('maps TurnImage into an image_url content part and preserves documents before images before text', async () => {
    const provider = new OpenAIProvider('test-key');
    await provider.execute(
      baseRequest([
        {
          role: 'user',
          content: 'Compare the blueprint and site photo.',
          documents: [
            {
              filename: 'floorplan.pdf',
              mediaType: 'application/pdf',
              dataBase64: 'UEZG',
            },
          ],
          images: [
            {
              mediaType: 'image/png',
              dataBase64: 'iVBORw0KGgo=',
            },
          ],
        },
      ]),
    );

    const payload = createMock.mock.calls[0]![0];
    expect(payload.messages[1]).toEqual({
      role: 'user',
      content: [
        {
          type: 'file',
          file: {
            filename: 'floorplan.pdf',
            file_data: 'data:application/pdf;base64,UEZG',
          },
        },
        {
          type: 'image_url',
          image_url: {
            url: 'data:image/png;base64,iVBORw0KGgo=',
          },
        },
        { type: 'text', text: 'Compare the blueprint and site photo.' },
      ],
    });
  });

  it('keeps plain-text and assistant turns as string content', async () => {
    const provider = new OpenAIProvider('test-key');
    await provider.execute(
      baseRequest([
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi there' },
      ]),
    );

    const payload = createMock.mock.calls[0]![0];
    expect(payload.messages).toEqual([
      { role: 'system', content: 'You are a helpful reviewer.' },
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi there' },
    ]);
  });

  it('maps TurnDocument and TurnImage identically in stream()', async () => {
    createMock.mockResolvedValueOnce(
      (async function* () {
        yield { choices: [{ delta: { content: 'Looks good.' }, finish_reason: null }] };
        yield {
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
        };
      })(),
    );

    const provider = new OpenAIProvider('test-key');
    const events = [];
    for await (const ev of provider.stream(
      baseRequest([
        {
          role: 'user',
          content: 'Stream review.',
          documents: [{ filename: 'plan.pdf', mediaType: 'application/pdf', dataBase64: 'QUJD' }],
          images: [{ mediaType: 'image/jpeg', dataBase64: '/9j/4AAQ' }],
        },
      ]),
    )) {
      events.push(ev);
    }

    expect(createMock).toHaveBeenCalledTimes(1);
    const payload = createMock.mock.calls[0]![0];
    expect(payload.stream).toBe(true);
    expect(payload.messages[1]).toEqual({
      role: 'user',
      content: [
        {
          type: 'file',
          file: {
            filename: 'plan.pdf',
            file_data: 'data:application/pdf;base64,QUJD',
          },
        },
        {
          type: 'image_url',
          image_url: {
            url: 'data:image/jpeg;base64,/9j/4AAQ',
          },
        },
        { type: 'text', text: 'Stream review.' },
      ],
    });
    expect(events.length).toBeGreaterThan(0);
  });
});
