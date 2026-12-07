// Stands in for the GitHub CLI in the SDLC host test:
// - `issue view N --repo R --json …` prints issue N with a task list;
// - `issue comment N --repo R --body-file -` appends the comment from standard input to $XDEV_E2E_GH_LOG.
const { appendFileSync } = require('node:fs');

const [, , noun, verb, number] = process.argv;
const repo = process.argv[process.argv.indexOf('--repo') + 1];
if (noun === 'issue' && verb === 'view') {
  console.log(JSON.stringify({
    number: Number(number), title: 'Ship a release note file', state: 'OPEN', labels: [{ name: 'docs' }],
    url: `https://github.com/${repo}/issues/${number}`,
    body: 'We need a release note at the root.\n\n- [ ] The repository has a RELEASE.md file'
  }));
} else if (noun === 'issue' && verb === 'comment') {
  let body = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => { body += chunk; });
  process.stdin.on('end', () => appendFileSync(process.env.XDEV_E2E_GH_LOG, `${JSON.stringify({ repo, number: Number(number), body })}\n`));
} else {
  console.error(`fake gh: unsupported ${process.argv.slice(2).join(' ')}`);
  process.exit(1);
}
