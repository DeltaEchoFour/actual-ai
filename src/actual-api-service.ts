import {
  APIAccountEntity,
  APICategoryEntity,
  APICategoryGroupEntity,
  APIPayeeEntity,
} from '@actual-app/core/src/server/api-models';
import { TransactionEntity, RuleEntity } from '@actual-app/core/src/types/models';
import { ActualApiServiceI, TransferLinkRequest, TransferLinkResult } from './types';
import DataDirLock from './utils/data-dir-lock';
import suppressConsoleLogsAsync from './utils';
import { formatError } from './utils/error-utils';

class ActualApiService implements ActualApiServiceI {
  private actualApiClient: typeof import('@actual-app/api');

  private readonly dataDir: string;

  private readonly serverURL: string;

  private readonly password: string;

  private readonly sessionToken: string;

  private readonly budgetId: string;

  private readonly e2ePassword: string;

  private readonly isDryRun: boolean;

  private readonly dataDirLock: DataDirLock;

  constructor(
    actualApiClient: typeof import('@actual-app/api'),
    fs: typeof import('fs'),
    dataDir: string,
    serverURL: string,
    password: string,
    sessionToken: string,
    budgetId: string,
    e2ePassword: string,
    isDryRun: boolean,
  ) {
    this.actualApiClient = actualApiClient;
    this.dataDir = dataDir;
    this.serverURL = serverURL;
    this.password = password;
    this.sessionToken = sessionToken;
    this.budgetId = budgetId;
    this.e2ePassword = e2ePassword;
    this.isDryRun = isDryRun;
    this.dataDirLock = new DataDirLock(fs, dataDir);
  }

  public async initializeApi() {
    this.dataDirLock.acquire();

    try {
      // A session token lets OpenID-only servers work: they have no password to log in with.
      // It takes precedence over the password when both are set.
      if (this.sessionToken) {
        await this.actualApiClient.init({
          dataDir: this.dataDir,
          serverURL: this.serverURL,
          sessionToken: this.sessionToken,
        });
      } else {
        await this.actualApiClient.init({
          dataDir: this.dataDir,
          serverURL: this.serverURL,
          password: this.password,
        });
      }
    } catch (error: unknown) {
      // Never leave the lock behind: the next scheduled run would otherwise find a lock
      // owned by this still-running process and refuse to start forever.
      this.dataDirLock.release();
      throw error;
    }

    try {
      if (this.e2ePassword) {
        await this.actualApiClient.downloadBudget(this.budgetId, {
          password: this.e2ePassword,
        });
      } else {
        await this.actualApiClient.downloadBudget(this.budgetId);
      }
      console.log('Budget downloaded');
    } catch (error: unknown) {
      let errorMessage = 'Failed to download budget';
      if (error instanceof Error) {
        errorMessage += `: ${error.message}`;
        if ('status' in error && typeof error.status === 'number') {
          errorMessage += ` (HTTP ${error.status})`;
        }
      }
      console.error(errorMessage);
      console.error('Full error details:', error);

      await this.actualApiClient.shutdown();
      this.dataDirLock.release();

      throw new Error(`Budget download failed. Verify that:
1. Budget ID "${this.budgetId}" is correct
2. Server URL "${this.serverURL}" is reachable
3. Password or session token is valid
4. E2E password (if used) is valid`);
    }
  }

  /**
   * Sends every local change to the server before the budget is closed.
   *
   * The API runs one sync at a time, and a sync requested while another is running only joins
   * it. The running one collected its changes before our last edits, so on a slow disk (where it
   * is still saving its state) those edits were never sent, and nothing was logged. The first
   * call here waits out a running sync; the second is then certain to include every edit.
   */
  private async syncPendingChanges(): Promise<void> {
    const attempts = 3;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await this.actualApiClient.sync();
        // eslint-disable-next-line no-await-in-loop
        await this.actualApiClient.sync();
        console.log('Final sync complete');
        return;
      } catch (error: unknown) {
        console.error(`Final sync failed (attempt ${attempt}/${attempts}):`, formatError(error));
      }
    }
    console.error('Changes from this run may not have reached the Actual server');
  }

  public async shutdownApi() {
    try {
      if (!this.isDryRun) {
        await this.syncPendingChanges();
      }
      await this.actualApiClient.shutdown();
    } finally {
      this.dataDirLock.release();
    }
  }

  public async getCategoryGroups(): Promise<APICategoryGroupEntity[]> {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return this.actualApiClient.getCategoryGroups();
  }

  public async getCategories(): Promise<(APICategoryEntity | APICategoryGroupEntity)[]> {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return this.actualApiClient.getCategories();
  }

  public async getPayees(): Promise<APIPayeeEntity[]> {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return this.actualApiClient.getPayees();
  }

  public async getAccounts(): Promise<APIAccountEntity[]> {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return this.actualApiClient.getAccounts();
  }

  public async getTransactions(): Promise<TransactionEntity[]> {
    let transactions: TransactionEntity[] = [];
    const accounts = await this.getAccounts();
    // eslint-disable-next-line no-restricted-syntax
    for (const account of accounts) {
      transactions = transactions.concat(
        // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
        await this.actualApiClient.getTransactions(account.id, '1990-01-01', '2030-01-01'),
      );
    }
    return transactions;
  }

  public async getRules(): Promise<RuleEntity[]> {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return this.actualApiClient.getRules();
  }

  public async getPayeeRules(payeeId: string): Promise<RuleEntity[]> {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return this.actualApiClient.getPayeeRules(payeeId);
  }

  public async updateTransactionNotes(id: string, notes: string): Promise<void> {
    if (this.isDryRun) {
      console.log(`DRY RUN: Would update transaction notes of ${id} to: ${notes}`);
      return;
    }
    await this.actualApiClient.updateTransaction(id, { notes });
  }

  public async updateTransactionNotesAndCategory(
    id: string,
    notes: string,
    categoryId: string,
  ): Promise<void> {
    if (this.isDryRun) {
      console.log(`DRY RUN: Would update transaction notes ${id} to: ${notes} and category to ${categoryId}`);
      return;
    }
    await this.actualApiClient.updateTransaction(id, { notes, category: categoryId });
  }

  /**
   * Links two existing transactions as one transfer. Setting the outflow's payee to the
   * destination account's transfer payee makes Actual create a counterpart there; that
   * counterpart is then merged into the real imported inflow, which keeps the bank's
   * imported id and inherits the link. Each step is read back, so a half-done link is
   * reported instead of silently left behind.
   */
  public async linkTransferPair(link: TransferLinkRequest): Promise<TransferLinkResult> {
    if (this.isDryRun) {
      console.log(`DRY RUN: Would link ${link.outflowId} -> ${link.inflowId} as a transfer`);
      return { linked: false, dryRun: true };
    }

    const outflowFields: Record<string, unknown> = { payee: link.transferPayeeId };
    if (link.outflowCategoryId) outflowFields.category = link.outflowCategoryId;
    await this.actualApiClient.updateTransaction(link.outflowId, outflowFields);

    const outflowAfter = await this.getTransactionById(link.outflowId);
    const counterpartId = outflowAfter?.transfer_id;
    if (!counterpartId) {
      throw new Error(`Linking ${link.outflowId}: Actual created no counterpart`);
    }

    if (counterpartId !== link.inflowId) {
      const keptId = await this.actualApiClient.mergeTransactions([counterpartId, link.inflowId]);
      if (keptId !== link.inflowId) {
        throw new Error(
          `Linking ${link.outflowId}: merge kept ${String(keptId)} instead of the imported ${link.inflowId}`,
        );
      }
    }

    if (link.inflowCategoryId) {
      await this.actualApiClient.updateTransaction(link.inflowId, {
        category: link.inflowCategoryId,
      });
    }

    const [outflow, inflow] = await Promise.all([
      this.getTransactionById(link.outflowId),
      this.getTransactionById(link.inflowId),
    ]);
    if (outflow?.transfer_id !== link.inflowId || inflow?.transfer_id !== link.outflowId) {
      throw new Error(
        `Linking ${link.outflowId} <-> ${link.inflowId}: the two sides don't point at each other `
        + `(outflow -> ${String(outflow?.transfer_id)}, inflow -> ${String(inflow?.transfer_id)})`,
      );
    }
    return { linked: true, dryRun: false };
  }

  private async getTransactionById(id: string): Promise<TransactionEntity | undefined> {
    const { q, aqlQuery } = this.actualApiClient;
    const result = await aqlQuery(
      q('transactions').filter({ id }).select(['id', 'transfer_id', 'category', 'account', 'amount']),
    ) as { data?: TransactionEntity[] };
    return result?.data?.[0];
  }

  public async runBankSync(): Promise<void> {
    if (this.isDryRun) {
      console.log('DRY RUN: Would run bank sync');
      return;
    }
    await suppressConsoleLogsAsync(async () => {
      await this.actualApiClient.runBankSync();
    });
  }

  public async createCategory(name: string, groupId: string): Promise<string> {
    if (this.isDryRun) {
      console.log(`DRY RUN: Would create category name: ${name} groupId: ${groupId}`);
      return 'dry run';
    }
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const result = await this.actualApiClient.createCategory({
      name,
      group_id: groupId,
    });

    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return result;
  }

  public async createCategoryGroup(name: string): Promise<string> {
    if (this.isDryRun) {
      console.log(`DRY RUN: Would create category group: ${name}`);
      return 'dry run';
    }
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return this.actualApiClient.createCategoryGroup({
      name,
    });
  }

  public async updateCategoryGroup(id: string, name: string): Promise<void> {
    if (this.isDryRun) {
      console.log(`DRY RUN: Would update category group name: ${name} groupId: ${id}`);
      return;
    }
    await this.actualApiClient.updateCategoryGroup(id, { name });
  }
}

export default ActualApiService;
