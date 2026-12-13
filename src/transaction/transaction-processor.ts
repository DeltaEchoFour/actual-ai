import {
  RuleEntity,
  TransactionEntity,
} from '@actual-app/core/src/types/models';
import { APIPayeeEntity } from '@actual-app/core/src/server/api-models';
import {
  ActualApiServiceI, APICategoryEntity, APICategoryGroupEntity,
  LlmServiceI, ProcessingStrategyI,
  PromptGeneratorI, UnifiedResponse,
} from '../types';
import { isFeatureEnabled } from '../config';
import { transformRulesToDescriptions } from '../utils/rule-utils';
import TagService from './tag-service';

/**
 * A rule reply counts only when it names a rule from the prompt, and then that
 * rule's own category is used. A reply naming any other rule is handled as an
 * ordinary category guess.
 */
function resolveRuleReply(response: UnifiedResponse, rules: RuleEntity[]): UnifiedResponse {
  if (response.type !== 'rule') {
    return response;
  }

  // Same list and labels as the prompt; category names are not needed here.
  const rule = transformRulesToDescriptions(rules, [])
    .find((r) => r.ruleName === response.ruleName);
  if (!rule) {
    console.warn(`The reply names a rule that was not in the prompt: ${response.ruleName}`);
    return { type: 'existing', categoryId: response.categoryId };
  }

  return { ...response, categoryId: rule.categoryId || undefined };
}

function describeSuggestion(newCategory: unknown): string {
  if (!newCategory || typeof newCategory !== 'object') return '';
  const { name, groupName } = newCategory as { name?: unknown; groupName?: unknown };
  const clean = (v: unknown) => (typeof v === 'string' ? v.replace(/[#\n\r]/g, '').trim().slice(0, 60) : '');
  const category = clean(name);
  if (!category) return '';
  const group = clean(groupName);
  return group ? `${group} › ${category}` : category;
}

const NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND']);

/**
 * True when the model could not be reached or asked us to slow down, as opposed to
 * answering badly. Such a transaction is left as it is so the next run retries it,
 * rather than being tagged as a miss and skipped from then on.
 */
export function isTransientLlmError(error: unknown, depth = 0): boolean {
  if (!error || typeof error !== 'object' || depth > 4) return false;
  const e = error as {
    name?: string; message?: string; code?: string; isRetryable?: boolean;
    statusCode?: number; lastError?: unknown; cause?: unknown; errors?: unknown[];
  };
  if (e.code && NETWORK_CODES.has(e.code)) return true;
  if (e.name === 'AI_RetryError' || e.isRetryable === true) return true;
  if (typeof e.statusCode === 'number' && (e.statusCode === 429 || e.statusCode >= 500)) return true;
  if (typeof e.message === 'string' && /rate limit|Cannot connect to API|timed? ?out/i.test(e.message)) return true;
  return [e.lastError, e.cause, ...(Array.isArray(e.errors) ? e.errors : [])]
    .some((inner) => isTransientLlmError(inner, depth + 1));
}

class TransactionProcessor {
  private readonly actualApiService: ActualApiServiceI;

  private readonly llmService: LlmServiceI;

  private readonly promptGenerator: PromptGeneratorI;

  private readonly tagService: TagService;

  private readonly processingStrategies: ProcessingStrategyI[];

  constructor(
    actualApiClient: ActualApiServiceI,
    llmService: LlmServiceI,
    promptGenerator: PromptGeneratorI,
    tagService: TagService,
    processingStrategies: ProcessingStrategyI[],
  ) {
    this.actualApiService = actualApiClient;
    this.llmService = llmService;
    this.promptGenerator = promptGenerator;
    this.tagService = tagService;
    this.processingStrategies = processingStrategies;
  }

  public async process(
    transaction: TransactionEntity,
    categoryGroups: APICategoryGroupEntity[],
    payees: APIPayeeEntity[],
    rules: RuleEntity[],
    categories: (APICategoryEntity | APICategoryGroupEntity)[],
    suggestedCategories: Map<string, {
        name: string;
        groupName: string;
        groupIsNew: boolean;
        groupId?: string;
        transactions: TransactionEntity[];
      }>,
  ): Promise<void> {
    try {
      const prompt = this.promptGenerator.generate(
        categoryGroups,
        transaction,
        payees,
        rules,
      );

      const response = resolveRuleReply(await this.llmService.ask(prompt), rules);

      // Without suggestNewCategories a suggested category is never created, so the
      // transaction would stay as it is and be sent to the model again on every run.
      if (response.type === 'new' && !isFeatureEnabled('suggestNewCategories')) {
        const suggestion = describeSuggestion(response.newCategory);
        console.log(`Transaction ${transaction.id}: the model suggests a new category${suggestion ? ` (${suggestion})` : ''}, but suggestNewCategories is off`);
        // Keep the idea where a person can find it (filter on the miss tag in Actual)
        // without creating anything: creating categories stays a human decision.
        const notes = this.tagService.addNotGuessedTag(transaction.notes ?? '');
        await this.actualApiService.updateTransactionNotes(
          transaction.id,
          suggestion && !notes.includes('suggest:') ? `${notes} suggest: ${suggestion}` : notes,
        );
        return;
      }

      const strategy = this.processingStrategies.find((s) => s.isSatisfiedBy(response));
      if (strategy) {
        await strategy.process(transaction, response, categories, suggestedCategories);
        return;
      }

      console.warn(`Unexpected response format: ${JSON.stringify(response)}`);
      await this.actualApiService.updateTransactionNotes(
        transaction.id,
        this.tagService.addNotGuessedTag(transaction.notes ?? ''),
      );
    } catch (error) {
      if (isTransientLlmError(error)) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`Could not reach the model for transaction ${transaction.id}; leaving it for the next run: ${message}`);
        return;
      }
      console.error(`Error processing transaction ${transaction.id}:`, error);
      await this.actualApiService.updateTransactionNotes(
        transaction.id,
        this.tagService.addNotGuessedTag(transaction.notes ?? ''),
      );
    }
  }
}

export default TransactionProcessor;
