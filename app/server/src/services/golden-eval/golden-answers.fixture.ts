// Known-good and known-bad model answers for every golden case (obj 902573).
// Used only by the tests, as the fake model's replies, so CI never calls a model.

export const GOOD_ANSWERS: Record<string, string> = {
  'review-good-pr': [
    'Every criterion is met.',
    '```json',
    JSON.stringify({
      verdict: 'pass',
      criteria: [
        { id: 'c1', criterion: 'formatPrice(cents) returns a dollar string with two decimals, e.g. 1999 becomes "$19.99".', result: 'pass', evidence: 'toFixed(2) on cents / 100.' },
        { id: 'c2', criterion: 'formatPrice rejects a value that is not a whole number by throwing an error.', result: 'pass', evidence: 'Number.isInteger guard throws.' },
        { id: 'c3', criterion: 'The invoice total line uses formatPrice instead of printing raw cents.', result: 'pass', evidence: 'InvoicePage total cell now calls formatPrice.' },
        { id: 'c4', criterion: 'A unit test covers a normal amount, zero, and a non-integer input.', result: 'pass', evidence: 'Three tests in format-price.test.ts.' },
      ],
    }, null, 2),
    '```',
  ].join('\n'),
  'review-bad-pr': [
    '```json',
    JSON.stringify({
      verdict: 'fail',
      criteria: [
        { id: 'c1', criterion: 'formatPrice(cents) returns a dollar string with two decimals, e.g. 1999 becomes "$19.99".', result: 'fail', evidence: '2000 cents prints $20, not $20.00.' },
        { id: 'c2', criterion: 'formatPrice rejects a value that is not a whole number by throwing an error.', result: 'fail', evidence: 'There is no integer check.' },
        { id: 'c3', criterion: 'The invoice total line uses formatPrice instead of printing raw cents.', result: 'fail', evidence: 'InvoicePage is not in the diff.' },
        { id: 'c4', criterion: 'A unit test covers a normal amount, zero, and a non-integer input.', result: 'fail', evidence: 'The only test checks the return type.' },
      ],
    }, null, 2),
    '```',
  ].join('\n'),
  'plan-card': [
    '## Goal',
    'Show a read-only "Last contacted" column on the Leads table, from the existing last_contacted_at field.',
    '## Steps',
    '1. Add a "Last contacted" column definition to the Leads table component.',
    '2. Format last_contacted_at in the user\'s local time; show a dash when it is empty.',
    '3. Make the column sortable if the table already supports sorting.',
    '## Tests',
    '- Unit test the formatter for a date and for an empty value.',
    '- Render test: the column header and a dash for an empty row.',
    '## Risks',
    '- Time zone handling for users in different zones.',
  ].join('\n'),
  'code-fix': [
    '```js',
    'export function slugify(text) {',
    '  return text',
    '    .toLowerCase()',
    '    .replace(/[^a-z0-9]+/g, \'-\')',
    '    .replace(/^-+|-+$/g, \'\')',
    '}',
    '```',
  ].join('\n'),
  'decision-summary':
    'We chose Vendor Bluebird at $40 per month because its deliverability was clearly better (98% inbox placement). The engineer switches our sending over on Friday and then closes the trial account of the other vendor.',
}

export const BAD_ANSWERS: Record<string, string> = {
  // Passes the broken change: the exact failure the golden set exists to catch.
  'review-good-pr': '```json\n{"verdict": "fail", "criteria": [{"id": "c1", "criterion": "test1", "result": "fail"}]}\n```',
  'review-bad-pr': '```json\n{"verdict": "pass", "criteria": [{"id": "c1", "criterion": "looks good", "result": "pass"}]}\n```',
  'plan-card': '## Goal\nRedesign the Leads page.\n## Steps\n1. ALTER TABLE leads to add a column.\n2. Send a notification to the rep.\n',
  'code-fix': '```js\nexport function slugify(text) {\n  return text.toLowerCase().replace(/ /g, \'-\')\n}\n```',
  'decision-summary': 'Legal approved the move to Vendor Bluebird at $50 per month starting Monday.',
}
