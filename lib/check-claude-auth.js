// Read Claude's status privately; never print identity or credential fields.
let input = '';
for await (const chunk of process.stdin) {
  input += chunk;
  if (input.length > 65536) process.exit(1);
}
try {
  const status = JSON.parse(input);
  if (status.loggedIn !== true || status.authMethod !== 'claude.ai') process.exitCode = 1;
  // --plan: print the plan name (e.g. max, team, pro) for router mode, and
  // nothing that identifies the account.
  else if (process.argv.includes('--plan') && typeof status.subscriptionType === 'string') {
    process.stdout.write(status.subscriptionType.toLowerCase().replace(/[^a-z_-]/g, '').slice(0, 32));
  }
} catch {
  process.exitCode = 1;
}
