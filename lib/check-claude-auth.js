// Read Claude's status privately; never print identity or credential fields.
// The argument is what sclaude is set to use: the plan, or an api-key. Claude
// Code takes a key from the environment, its settings, a helper or an Anthropic
// Console sign-in, which now comes without a key and is then an oauth_token.
const accepted = process.argv[2] === 'api-key' ? ['api_key', 'api_key_helper', 'oauth_token'] : ['claude.ai'];
let input = '';
for await (const chunk of process.stdin) {
  input += chunk;
  if (input.length > 65536) process.exit(1);
}
try {
  const status = JSON.parse(input);
  if (status.loggedIn !== true || !accepted.includes(status.authMethod)) process.exitCode = 1;
} catch {
  process.exitCode = 1;
}
