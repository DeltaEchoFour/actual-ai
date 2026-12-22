import './src/utils/http-dispatcher';
/* eslint-disable no-console */
// Runs only the transfer linker against your budget.
//   npm run link-transfers            preview: lists what would be linked, changes nothing
//   npm run link-transfers -- --apply link them (ignores dryRun; this is an explicit ask)
// Optional: --days N to look further back than TRANSFER_LOOKBACK_DAYS.
import * as actualApiClient from '@actual-app/api';
import fs from 'fs';
import ActualApiService from './src/actual-api-service';
import {
  budgetId, dataDir, e2ePassword, password, serverURL, sessionToken,
  transferLookbackDays, transferMaxLinksPerRun, transferRulesFile,
} from './src/config';
import TransferLinker from './src/transfer/transfer-linker';
import { loadTransferRulesFile } from './src/transfer/transfer-rules';

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const daysIndex = args.indexOf('--days');
  const lookbackDays = daysIndex >= 0 ? Number(args[daysIndex + 1]) : transferLookbackDays;
  if (!Number.isInteger(lookbackDays) || lookbackDays <= 0) {
    throw new Error('--days needs a whole number of days');
  }

  const service = new ActualApiService(
    actualApiClient,
    fs,
    dataDir,
    serverURL,
    password,
    sessionToken,
    budgetId,
    e2ePassword,
    false,
  );
  await service.initializeApi();
  try {
    const report = await new TransferLinker(service, loadTransferRulesFile(transferRulesFile), {
      lookbackDays,
      maxLinksPerRun: apply ? transferMaxLinksPerRun : Number.MAX_SAFE_INTEGER,
      preview: !apply,
    }).run();
    console.log(apply
      ? `Done: ${report.linked.length} linked, ${report.failed.length} failed, ${report.skipped} left for later or for you.`
      : `Preview: ${report.wouldLink.length} would be linked, ${report.skipped} left for later or for you. Add --apply to link.`);
    if (report.failed.length > 0) process.exitCode = 1;
  } finally {
    await service.shutdownApi();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
