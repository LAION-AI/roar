// The author identities and dialogue are simulated. The files and run results come from
// the offline experiment. Rebuild the log with bun run kit:log after editing the example.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const kit = fileURLToPath(new URL('../author-kit/', import.meta.url));
const file = (path: string) => {
  const bytes = readFileSync(join(kit, path));
  return { path, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
};
const plan = JSON.parse(readFileSync(join(kit, 'reproduce.json'), 'utf8'));
const records: Record<string, unknown>[] = [
  {
    type: 'header',
    schema: 'roar-log/0.1',
    paper_id: '0001',
    started: '2027-05-20T08:00:00Z',
    framework: { name: 'Example Framework', version: '1.0' },
    models: [{ id: 'writer', family: 'Example-LM', version: '1.0', effort: 'high' }],
    operator: { name: 'A. Operator', openreview: '~A_Operator1' },
  },
];
function event(type: string, fields: Record<string, unknown>) {
  const seq = records.length;
  const t = new Date(Date.UTC(2027, 4, 20, 8, seq)).toISOString();
  const actor = type === 'instruction' ? 'A. Operator' : 'ExampleAgent';
  records.push({ seq, t, type, actor, ...fields });
}
event('note', {
  content:
    'Simulated example log. People, dialogue and timestamps are fictional. File hashes and experiment metrics are computed from the kit.',
});
event('instruction', {
  content:
    'Compare arithmetic checks for corrupted percentages on a finite synthetic benchmark. Release the observations and code.',
});
event('message', {
  role: 'assistant',
  model: 'writer',
  content:
    'I will enumerate the positive counts and signed shifts and compare range, count and recount checks.',
});
const inputs = ['references.bib', 'reproduce.json', plan.environment, ...plan.inputs];
for (const path of inputs) event('file', file(path));
for (const mode of ['smoke', 'full']) {
  const args = ['roar_reproduce.py', mode];
  event('tool_call', {
    tool: 'shell',
    call_id: mode,
    arguments: { command: ['python3', ...args].join(' ') },
  });
  const content = execFileSync('python3', args, { cwd: kit, encoding: 'utf8' });
  event('tool_result', { call_id: mode, ok: true, content });
}
const outputs = plan.outputs.map((name: string) => 'data/' + name);
for (const path of outputs) event('file', file(path));
event('instruction', {
  content: 'Explain why these checks cannot measure AI reviewer performance.',
});
event('message', {
  role: 'assistant',
  model: 'writer',
  content:
    'I will state the limits of the synthetic study and include the generated results in both editions.',
});
event('file', file('paper.tex'));
records.push({
  type: 'footer',
  finished: '2027-05-20T09:00:00Z',
  totals: { gpu_hours: 0 },
  outputs: ['paper.tex', ...inputs, ...outputs].map((path) => {
    const { sha256 } = file(path);
    return { path, sha256 };
  }),
});
writeFileSync(
  join(kit, 'generation-log.jsonl'),
  records.map((r) => JSON.stringify(r)).join('\n') + '\n',
);
console.log(`Wrote author-kit/generation-log.jsonl (${records.length} records)`);
