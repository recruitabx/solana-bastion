// Prints a compact coverage summary from vitest's json-summary output and fails if any metric
// is below the 90% threshold. Used by CI and by `npm run coverage:check` locally.
import { readFileSync } from 'node:fs';

const THRESHOLD = 90;
const path = new URL('../coverage/coverage-summary.json', import.meta.url);

let summary;
try {
  summary = JSON.parse(readFileSync(path, 'utf8'));
} catch {
  console.error('No coverage summary found. Run `npm test` first.');
  process.exit(1);
}

const total = summary.total;
const metrics = ['lines', 'statements', 'functions', 'branches'];
let failed = false;

console.log('\nCoverage summary');
console.log('----------------');
for (const metric of metrics) {
  const pct = total[metric].pct;
  const mark = pct >= THRESHOLD ? 'PASS' : 'FAIL';
  if (pct < THRESHOLD) failed = true;
  console.log(`${metric.padEnd(12)} ${pct.toFixed(2).padStart(6)}%  [${mark}]`);
}
console.log('----------------');
console.log(failed ? `Below ${THRESHOLD}% threshold.` : `All metrics >= ${THRESHOLD}%.`);
process.exit(failed ? 1 : 0);
