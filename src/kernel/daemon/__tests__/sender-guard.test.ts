import { describe, it, expect } from 'vitest';
import { SenderGuard } from '../sender-guard.js';

describe('SenderGuard', () => {
  it('rejects malformed and mixed allowlists without falling back to trust', () => {
    for (const value of [null, '', {}, [null], [{ channel: 'feishu', userId: 42 }],
      [{ channel: 'feishu', userId: 'u' }, { channel: 'other', userId: 'v' }]]) {
      const guard = new SenderGuard(value as any);
      expect(guard.allows('feishu', 'u')).toBe(false);
      expect(guard.allows('feishu', '42')).toBe(false);
    }
  });

  it('allows everyone when allowlist is empty (trust configured chat)', () => {
    const g = new SenderGuard([]);
    expect(g.allows('telegram', 'anyone')).toBe(true);
    expect(g.allows('feishu', 'someone-else')).toBe(true);
  });

  it('allows only listed senders when configured', () => {
    const g = new SenderGuard([{ channel: 'telegram', userId: 'u1' }]);
    expect(g.allows('telegram', 'u1')).toBe(true);
    expect(g.allows('telegram', 'evil')).toBe(false);
    expect(g.allows('feishu', 'u1')).toBe(false);
  });
});
