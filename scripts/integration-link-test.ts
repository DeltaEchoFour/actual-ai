/* eslint-disable no-console */
// Integration check against the real @actual-app/api with a throwaway local budget
// (no server): import transactions the way a bank sync would, run the transfer linker,
// and confirm the result behaves like a native Actual transfer.
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as api from '@actual-app/api';
import ActualApiService from '../src/actual-api-service';
import TransferLinker from '../src/transfer/transfer-linker';
import { loadTransferRulesFile } from '../src/transfer/transfer-rules';

type Row = {
  id: string; account: string; amount: number; payee: string | null; transfer_id: string | null;
  imported_id: string | null; category: string | null; date: string; tombstone?: boolean;
};

function assert(condition: unknown, message: string) {
  if (!condition) throw new Error(`FAIL: ${message}`);
  console.log(`ok - ${message}`);
}

async function rows(accountId: string): Promise<Row[]> {
  const res = await api.aqlQuery(api.q('transactions').filter({ account: accountId })
    .select(['id', 'account', 'amount', 'payee', 'transfer_id', 'imported_id', 'category', 'date'])) as { data: Row[] };
  return res.data;
}

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'actual-int-'));
  await api.init({ dataDir });
  await api.runImport('linker-test', async () => {
    const group = await api.createCategoryGroup({ name: 'Transportation' });
    await api.createCategory({ name: 'Van Loan', group_id: group });
    await api.createCategory({ name: 'Bolt Loan', group_id: group });
    await api.createCategory({ name: 'Dining Out', group_id: group });
    const names: [string, boolean][] = [
      ['DCU Savings (1234)', false], ['DCU Checking 4', false], ['DCU Checking 5 (0005)', false],
      ['DCU Checking 9', false], ['DCU Visa (1059)', false], ['Van Loan (8146)', true],
      ['Bolt Loan (8148)', true], ['Partners Checking (2644)', false], ['Partners Savings', false],
      ['Partners Money Market', false], ['Partners Personal Loan', false], ['Partners Credit Card', false],
    ];
    // eslint-disable-next-line no-restricted-syntax
    for (const [name, offbudget] of names) {
      // eslint-disable-next-line no-await-in-loop
      await api.createAccount({ name, offbudget }, 0);
    }
  });
  const accounts = await api.getAccounts();
  const acct = (name: string) => accounts.find((a) => a.name === name)!.id;
  const today = new Date().toISOString().slice(0, 10);

  // Bank-sync style imports (importTransactions runs rules and dedupes like a sync).
  await api.importTransactions(acct('DCU Savings (1234)'), [
    { date: today, amount: -17000, imported_id: 'p-1', imported_payee: 'TRANSFER TO MBR ***1234 ACCT 4 ONE TIME TRANSFER TO FREE CHECKING - FREE CHECKING', payee_name: 'Transfer to Mbr' },
    { date: today, amount: -1234, imported_id: 'p-9', imported_payee: 'CHICK-FIL-A', payee_name: 'Chick-fil-A' },
  ]);
  await api.importTransactions(acct('DCU Checking 4'), [
    { date: today, amount: 17000, imported_id: 'p-2', imported_payee: 'TRANSFER FROM ACCT ***1234-001 - ONE TIME TRANSFER TO FREE CHECKING', payee_name: 'Transfer from Acct' },
    { date: today, amount: -53151, imported_id: 'p-3', imported_payee: 'TRANSFER - ***1234-146, AMOUNT:-531.51, LOAN PAYMENT TRANSFER ONE TIME VAN LOAN PAYMENT', payee_name: 'Transfer - Van' },
  ]);
  await api.importTransactions(acct('Van Loan (8146)'), [
    { date: today, amount: 53151, imported_id: 'p-4', imported_payee: 'LOAN PAYMENT-TRANSFER FROM: MEMBERSHIP#***1234 ACCOUNT#4 ONE TIME VAN LOAN PAYMENT', payee_name: 'Loan Payment' },
  ]);

  const service = new ActualApiService(api, fs, dataDir, '', '', '', '', '', false);
  const rulesFile = loadTransferRulesFile(path.join(__dirname, '..', 'tests', 'fixtures', 'transfer-rules.json'));

  const preview = await new TransferLinker(service, rulesFile, {
    lookbackDays: 30, maxLinksPerRun: 50, preview: true,
  }).run();
  assert(preview.wouldLink.length === 2, 'preview finds the share transfer and the Van payment');
  assert((await rows(acct('DCU Savings (1234)'))).every((r) => !r.transfer_id), 'preview changes nothing');

  const report = await new TransferLinker(service, rulesFile, {
    lookbackDays: 30, maxLinksPerRun: 50, preview: false,
  }).run();
  assert(report.linked.length === 2 && report.failed.length === 0, 'both pairs link with no failures');

  const savings = await rows(acct('DCU Savings (1234)'));
  const checking = await rows(acct('DCU Checking 4'));
  const van = await rows(acct('Van Loan (8146)'));
  assert(savings.length === 2 && checking.length === 2 && van.length === 1, 'no extra rows left behind (counterparts merged away)');

  const sOut = savings.find((r) => r.imported_id === 'p-1')!;
  const cIn = checking.find((r) => r.imported_id === 'p-2')!;
  assert(sOut.transfer_id === cIn.id && cIn.transfer_id === sOut.id, 'share transfer sides point at each other');
  assert(cIn.imported_id === 'p-2', 'inflow kept its bank imported id');
  const payees = await api.getPayees();
  assert(payees.find((p) => p.id === sOut.payee)?.transfer_acct === acct('DCU Checking 4'), 'outflow payee is the Checking 4 transfer payee');
  assert(!sOut.category && !cIn.category, 'on-budget to on-budget transfer has no category');

  const vOut = checking.find((r) => r.imported_id === 'p-3')!;
  const vIn = van.find((r) => r.imported_id === 'p-4')!;
  const categories = await api.getCategories();
  const vanCat = categories.find((c) => c.name === 'Van Loan')!.id;
  assert(vOut.transfer_id === vIn.id && vIn.transfer_id === vOut.id, 'Van payment sides point at each other');
  assert(vOut.category === vanCat, 'on-budget side of the Van payment keeps the Van Loan category');

  // Behaves like a native transfer: editing one side updates the other, deleting removes both.
  await api.updateTransaction(sOut.id, { amount: -17500 });
  const cInAfter = (await rows(acct('DCU Checking 4'))).find((r) => r.id === cIn.id)!;
  assert(cInAfter.amount === 17500, 'editing the amount on one side updates the other');

  // A second run finds nothing new and doesn't double-link.
  const again = await new TransferLinker(service, rulesFile, {
    lookbackDays: 30, maxLinksPerRun: 50, preview: false,
  }).run();
  assert(again.linked.length === 0 && again.failed.length === 0, 'second run is a no-op');

  // A re-import of the same bank rows (as the next sync would send) is deduped, not re-added.
  await api.importTransactions(acct('DCU Checking 4'), [
    { date: today, amount: 17000, imported_id: 'p-2', imported_payee: 'TRANSFER FROM ACCT ***1234-001', payee_name: 'Transfer from Acct' },
  ]);
  assert((await rows(acct('DCU Checking 4'))).length === 2, 'next bank sync does not re-add the linked inflow');
  const cInResync = (await rows(acct('DCU Checking 4'))).find((r) => r.id === cIn.id)!;
  const sOutResync = (await rows(acct('DCU Savings (1234)'))).find((r) => r.id === sOut.id)!;
  console.log('after resync inflow:', JSON.stringify(cInResync), 'outflow:', JSON.stringify(sOutResync));
  assert(cInResync.transfer_id === sOut.id && sOutResync.transfer_id === cIn.id, 'the link survives a re-sync of the same bank row');
  assert(payees.find((p) => p.id === cInResync.payee)?.transfer_acct === acct('DCU Savings (1234)'), 'inflow payee is still the transfer payee after re-sync');

  await api.deleteTransaction(sOut.id);
  const left = (await rows(acct('DCU Checking 4'))).filter((r) => r.id === cIn.id);
  assert(left.length === 0, 'deleting one side deletes the other');

  await api.shutdown();
  console.log('ALL INTEGRATION CHECKS PASSED');
}

main().catch(async (error) => {
  console.error(error);
  try { await api.shutdown(); } catch { /* ignore */ }
  process.exit(1);
});
