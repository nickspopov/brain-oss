// displayOf: the one handle → display-name formatter of prose (Today, the people pages, the thread).
import { describe, expect, it } from 'vitest';
import { displayOf } from '../src/lib/names';

describe('displayOf', () => {
  it('names by display name; an unknown handle, or one without a display name, stays the handle', () => {
    const d = displayOf([{ name: 'team-coder', display_name: 'Coder' }, { name: 'bare', display_name: '' }, { name: 'none', display_name: null }]);
    expect(d('team-coder')).toBe('Coder');
    expect(d('bare')).toBe('bare');
    expect(d('none')).toBe('none');
    expect(d('coder')).toBe('coder');
    expect(displayOf(undefined)('x')).toBe('x');
  });
});
