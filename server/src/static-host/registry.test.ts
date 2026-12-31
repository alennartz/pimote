import { describe, it, expect, beforeEach } from 'vitest';
import { InMemoryStaticHostRegistry } from './registry.js';
import type { StaticHostRegistration } from './registry.js';

function reg(over: Partial<StaticHostRegistration> = {}): StaticHostRegistration {
  return {
    slug: 'demo',
    folderPath: '/tmp/demo',
    conversationId: 'sess-1',
    cardMetadata: { title: 'Demo' },
    ...over,
  };
}

describe('InMemoryStaticHostRegistry', () => {
  let r: InMemoryStaticHostRegistry;
  beforeEach(() => {
    r = new InMemoryStaticHostRegistry();
  });

  describe('register / lookup / has', () => {
    it('makes a registration retrievable by slug after register', () => {
      const entry = reg({ slug: 'one' });
      r.register(entry);
      expect(r.has('one')).toBe(true);
      expect(r.lookup('one')).toEqual(entry);
    });

    it('reports unknown slugs as absent', () => {
      expect(r.has('nope')).toBe(false);
      expect(r.lookup('nope')).toBeUndefined();
    });

    it('finds an active registration by folder path', () => {
      const entry = reg({ slug: 'one', folderPath: '/tmp/report' });
      r.register(entry);
      expect(r.findByFolderPath('/tmp/report')).toEqual(entry);
      expect(r.findByFolderPath('/tmp/report/../report')).toEqual(entry);
      expect(r.findByFolderPath('/tmp/other')).toBeUndefined();
    });

    it('throws when registering a duplicate folder under another slug', () => {
      r.register(reg({ slug: 'one', folderPath: '/tmp/report' }));
      expect(() => r.register(reg({ slug: 'two', folderPath: '/tmp/report', conversationId: 'other' }))).toThrow(/folder already registered/);
    });

    it('throws when registering a duplicate slug', () => {
      r.register(reg({ slug: 'dup' }));
      expect(() => r.register(reg({ slug: 'dup', conversationId: 'other' }))).toThrow();
    });

    it('allows the same slug to be re-registered after unregister', () => {
      r.register(reg({ slug: 're' }));
      r.unregister('re');
      expect(() => r.register(reg({ slug: 're' }))).not.toThrow();
      expect(r.has('re')).toBe(true);
    });
  });

  describe('unregister', () => {
    it('removes a registration by slug', () => {
      r.register(reg({ slug: 'a' }));
      r.unregister('a');
      expect(r.has('a')).toBe(false);
      expect(r.lookup('a')).toBeUndefined();
    });

    it('is a no-op for an unknown slug', () => {
      expect(() => r.unregister('ghost')).not.toThrow();
    });
  });

  describe('unregisterAllForConversation', () => {
    it('removes every registration owned by the given conversation', () => {
      r.register(reg({ slug: 'a', folderPath: '/tmp/a', conversationId: 's1' }));
      r.register(reg({ slug: 'b', folderPath: '/tmp/b', conversationId: 's1' }));
      r.register(reg({ slug: 'c', folderPath: '/tmp/c', conversationId: 's2' }));

      r.unregisterAllForConversation('s1');

      expect(r.has('a')).toBe(false);
      expect(r.has('b')).toBe(false);
      expect(r.has('c')).toBe(true);
    });

    it('is a no-op for a conversation with no registrations', () => {
      r.register(reg({ slug: 'x', conversationId: 's1' }));
      expect(() => r.unregisterAllForConversation('unknown')).not.toThrow();
      expect(r.has('x')).toBe(true);
    });
  });

  describe('listForConversation', () => {
    it('returns every registration owned by the conversation', () => {
      const a = reg({ slug: 'a', folderPath: '/tmp/a', conversationId: 's1' });
      const b = reg({ slug: 'b', folderPath: '/tmp/b', conversationId: 's1' });
      r.register(a);
      r.register(b);
      r.register(reg({ slug: 'c', folderPath: '/tmp/c', conversationId: 's2' }));

      const out = r.listForConversation('s1');
      expect(out).toHaveLength(2);
      expect(out).toEqual(expect.arrayContaining([a, b]));
    });

    it('returns an empty array for a conversation with no registrations', () => {
      expect(r.listForConversation('s-unknown')).toEqual([]);
    });
  });
});
