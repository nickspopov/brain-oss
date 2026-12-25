import { describe, expect, it } from 'vitest';
import { initialsOf } from '../src/ui/Avatar';

describe('initialsOf', () => {
  it('takes two initials from letters and digits, without what stands in parentheses', () => {
    expect(initialsOf('Atlas lead')).toBe('AL');
    expect(initialsOf('coder')).toBe('CO');
    expect(initialsOf('ferry-bot')).toBe('FB');
    expect(initialsOf('Ops (resident)')).toBe('OP');
    expect(initialsOf('Steward (household)')).toBe('ST');
    expect(initialsOf('C (resident)')).toBe('C');
    expect(initialsOf('D(home')).toBe('D');
    expect(initialsOf('(resident)')).toBe('RE');
    expect(initialsOf('Мария Петрова')).toBe('МП');
  });
});
