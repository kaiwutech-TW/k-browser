// @ts-check
// Run by prepublishOnly, after the tests: stops a publish whose package would lack npm-shrinkwrap.json. npm 12 leaves
// that file out of every package (listed in `files` or not), and people would then install dependency versions that
// were never tested with this release. npm 11 packs it.

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packedInfo } from './fakes.js';

const out = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
if (!packedInfo(out).files.some((f) => f.path === 'npm-shrinkwrap.json')) {
  const npm = execFileSync('npm', ['--version'], { encoding: 'utf8' }).trim();
  console.error(`\nnot published: npm ${npm} would leave npm-shrinkwrap.json out of the package. Publish with npm 11:\n\n  npx -y npm@11 publish\n`);
  process.exit(1);
}
