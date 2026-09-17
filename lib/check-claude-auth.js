// Read Claude's status privately; never print identity or credential fields.
let input = '';
for await (const chunk of process.stdin) {
  input += chunk;
  if (input.length > 65536) process.exit(1);
}
try {
  const status = JSON.parse(input);
  if (status.loggedIn !== true || status.authMethod !== 'claude.ai') process.exitCode = 1;
} catch {
  process.exitCode = 1;
}
