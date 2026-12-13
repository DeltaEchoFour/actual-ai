import { TransactionEntity } from '@actual-app/core/src/types/models';
import TransactionProcessor, { isTransientLlmError } from '../src/transaction/transaction-processor';
import TagService from '../src/transaction/tag-service';
import {
  ActualApiServiceI, LlmServiceI, PromptGeneratorI, UnifiedResponse,
} from '../src/types';

function unreachable() {
  const cause = Object.assign(new Error('connect EHOSTUNREACH 192.168.4.45:8080'), { code: 'EHOSTUNREACH' });
  const apiError = Object.assign(new Error('Cannot connect to API: connect EHOSTUNREACH'), {
    name: 'AI_APICallError', isRetryable: true, cause,
  });
  return Object.assign(new Error('Failed after 3 attempts.'), {
    name: 'AI_RetryError', reason: 'maxRetriesExceeded', lastError: apiError, errors: [apiError],
  });
}

describe('isTransientLlmError', () => {
  it('treats an unreachable or overloaded model as transient', () => {
    expect(isTransientLlmError(unreachable())).toBe(true);
    expect(isTransientLlmError(Object.assign(new Error('Bad Gateway'), { statusCode: 502 }))).toBe(true);
    expect(isTransientLlmError(new Error('Rate limit reached'))).toBe(true);
  });

  it('treats a bad answer as final', () => {
    expect(isTransientLlmError(new Error('Could not find category in LLM response: not json'))).toBe(false);
    expect(isTransientLlmError(undefined)).toBe(false);
  });
});

describe('TransactionProcessor when the model fails', () => {
  const transaction = { id: 't1', notes: 'EVGO 310-954-2900 CA' } as unknown as TransactionEntity;

  function setup(error: Error) {
    const updateTransactionNotes = jest.fn().mockResolvedValue(undefined);
    const api = { updateTransactionNotes } as unknown as ActualApiServiceI;
    const llm: LlmServiceI = {
      ask: jest.fn((): Promise<UnifiedResponse> => Promise.reject(error)),
    } as unknown as LlmServiceI;
    const prompts = { generate: () => 'prompt' } as unknown as PromptGeneratorI;
    const sut = new TransactionProcessor(api, llm, prompts, new TagService('#actual-ai-miss', '#actual-ai'), []);
    return { sut, updateTransactionNotes };
  }

  it('leaves the transaction untouched so the next run retries it', async () => {
    const { sut, updateTransactionNotes } = setup(unreachable());
    await sut.process(transaction, [], [], [], [], new Map());
    expect(updateTransactionNotes).not.toHaveBeenCalled();
  });

  it('still tags a transaction the model answered badly', async () => {
    const { sut, updateTransactionNotes } = setup(new Error('Could not find category in LLM response: not json'));
    await sut.process(transaction, [], [], [], [], new Map());
    expect(updateTransactionNotes).toHaveBeenCalledWith('t1', expect.stringContaining('#actual-ai-miss'));
  });
});
