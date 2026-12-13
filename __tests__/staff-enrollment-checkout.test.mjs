import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('all four source job definitions run the exact-head check immediately after checkout', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const blocks = [...workflow.matchAll(/- name: Check out repository\n([\s\S]*?)(?=\n      - name: (?!Verify exact checkout)|$)/g)];
  expect(blocks).toHaveLength(4); // Includes both matrix jobs: six source consumers.
  const dir = mkdtempSync(join(tmpdir(), 'synthetic-checkout-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  try {
    git('init'); git('config','user.email','synthetic@example.invalid'); git('config','user.name','Synthetic');
    writeFileSync(join(dir,'source.txt'),'one'); git('add','.'); git('commit','-m','synthetic head');
    const head = git('rev-parse','HEAD');
    for (const [, block] of blocks) {
      expect(block).toContain('ref: ${{ env.ENROLLMENT_CI_SOURCE_SHA }}');
      expect(block).toContain('name: Verify exact checkout ${{ env.ENROLLMENT_CI_SOURCE_SHA }}');
      const script = block.split('        run: |\n')[1].split('\n').map(l => l.replace(/^          /,'')).join('\n');
      const check = sha => execFileSync('bash',['-e','-c',script],{cwd:dir,env:{...process.env,EXPECTED_CHECKOUT_SHA:sha},stdio:'pipe'});
      expect(() => check(head)).not.toThrow();
      expect(() => check('a'.repeat(40))).toThrow();
      writeFileSync(join(dir,'source.txt'),'changed'); expect(() => check(head)).toThrow(); git('checkout','--','source.txt');
    }
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
