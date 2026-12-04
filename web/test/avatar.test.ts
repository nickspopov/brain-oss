import { describe, expect, it } from 'vitest';
import { initialsOf } from '../src/ui/Avatar';

describe('initialsOf', () => {
  it('takes two initials from letters and digits only', () => {
    expect(initialsOf('Atlas lead')).toBe('AL');
    expect(initialsOf('coder')).toBe('CO');
    expect(initialsOf('ferry-bot')).toBe('FB');
    expect(initialsOf('Ops (resident)')).toBe('OR');
    expect(initialsOf('Steward (household)')).toBe('SH');
    expect(initialsOf('Мария Петрова')).toBe('МП');
  });
});
