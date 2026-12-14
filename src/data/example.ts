import csv from '../../author-kit/data/detection_rate.csv?raw';

// The kit's experiment generates this summary and the figures in both paper editions.
const percent = new Intl.NumberFormat('en', {
  style: 'percent',
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});
export const rows = csv
  .trim()
  .split(/\r?\n/)
  .slice(1)
  .map((line) => {
    const [label, caught, errors, alarms, controls] = line.split(',');
    const rate = Number(caught) / Number(errors);
    return {
      label,
      caught: Number(caught),
      rate,
      percent: percent.format(rate),
      alarms,
      controls,
      errors,
    };
  });
if (
  rows.map((r) => r.label).join() !== 'Range,Count,Recount' ||
  rows.some((row) => !(row.rate >= 0 && row.rate <= 1))
) {
  throw new Error('Review the example claim against the updated detection_rate.csv');
}

export const paperTitle = 'When Two Wrong Numbers Agree in a Results Table';
export const extra = rows[2].caught - rows[1].caught;
export const views = [
  { id: 'figure', name: 'Figure', format: 'CSV', file: 'roar2027-example-trials.csv' },
  { id: 'table', name: 'Table', format: 'CSV', file: 'roar2027-example-trials.csv' },
  { id: 'paper', name: 'Paper', format: 'PDF', file: 'roar2027-example-human.pdf' },
  { id: 'claims', name: 'Claims', format: 'JSON', file: 'roar2027-example.roar.json' },
  { id: 'log', name: 'Log', format: 'JSONL', file: 'roar2027-example-log.jsonl' },
] as const;
