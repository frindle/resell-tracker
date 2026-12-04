// Read-only check of the Amazon Store Card family (see lib/storeCardCheck.ts). Counts, ids and cents only.
//   node --experimental-strip-types --import ./lib/books/testsupport/alias-register.mjs scripts/check-store-cards.ts [--baseline 12,34,56]
import { prisma } from '../lib/db.ts';
import { checkStoreCards, formatCheck, type CheckDb } from '../lib/storeCardCheck.ts';

const i = process.argv.indexOf('--baseline');
const baseline = i >= 0 ? (process.argv[i + 1] ?? '').split(',').map(x => parseInt(x)).filter(Number.isInteger) : [];
console.log(formatCheck(await checkStoreCards(prisma as unknown as CheckDb, baseline)));
await prisma.$disconnect();
