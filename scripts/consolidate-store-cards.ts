// Fold Amazon Store Card records 3, 4 and 20 into card 1 (see lib/storeCardConsolidate.ts). Dry run unless --apply.
//   node --experimental-strip-types --import ./lib/books/testsupport/alias-register.mjs scripts/consolidate-store-cards.ts --dry-run
//   node --experimental-strip-types --import ./lib/books/testsupport/alias-register.mjs scripts/consolidate-store-cards.ts --apply
import { prisma } from '../lib/db.ts';
import { consolidateStoreCards, formatReport, type Db } from '../lib/storeCardConsolidate.ts';

const apply = process.argv.includes('--apply');
if (apply && process.argv.includes('--dry-run')) { console.error('pick one of --dry-run and --apply'); process.exit(2); }
const report = await consolidateStoreCards(prisma as unknown as Db, { apply });
console.log(formatReport(report));
await prisma.$disconnect();
process.exit(report.aborted ? 1 : 0);
