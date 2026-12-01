import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LINES } from '../src/copy.js';

const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? files(join(dir, f)) : f.endsWith('.ts') ? [join(dir, f)] : []));

describe('no unprompted check-ins', () => {
  it('only these paths queue a message: replies (worker), OAuth results, reminders the student set, follow-up proposals', () => {
    const queuing = files('src').filter((f) => !f.includes(`${join('src', 'db')}`) && /\.enqueueOutbox\(/.test(readFileSync(f, 'utf8'))).sort();
    expect(queuing).toEqual([join('src', 'gmail', 'followups.ts'), join('src', 'oauth', 'routes.ts'), join('src', 'queue', 'worker.ts'), join('src', 'reminders', 'scheduler.ts')]);
    for (const f of files('src')) expect(readFileSync(f, 'utf8'), f).not.toMatch(/daily summary|good morning|check-in message|morning message/i);
  });
});

describe('dismissed card', () => {
  it('No and an expired card get one short line and no question', () => {
    expect(LINES.declined).toBe('Okay, dropped it.');
    expect(LINES.expired).toBe('That card expired, so I dropped it.');
    expect(LINES.replaced).toBe('That card was replaced. Use the latest one.');
    for (const l of [LINES.declined, LINES.expired, LINES.replaced]) expect(l).not.toContain('?');
  });
});
