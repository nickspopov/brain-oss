// Pills: on a phone the row scrolls, and the active filter must be readable (VISUAL-REVIEW 12).
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Pill, Pills } from '../src/ui/Pill';

/** jsdom has no layout: the row is 300 wide, each pill 100, laid out in order and moved by the row's scrollLeft. */
function layout() {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const row = this.closest('.filters')!;
    const left = this === row ? 0 : [...row.children].indexOf(this) * 100 - row.scrollLeft;
    return { left, right: left + (this === row ? 300 : 100) } as DOMRect;
  });
}
const Row = ({ on }: { on: number }) => (
  <Pills label="Filters">
    {[0, 1, 2, 3, 4, 5].map((i) => (
      <Pill key={i} on={i === on}>
        {i}
      </Pill>
    ))}
  </Pills>
);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Pills', () => {
  it('an active pill outside the row is scrolled to its middle; one that is visible moves nothing', () => {
    layout();
    const { rerender } = render(<Row on={5} />);
    const row = screen.getByRole('group', { name: 'Filters' });
    expect(row.scrollLeft).toBe(400);
    rerender(<Row on={4} />);
    expect(row.scrollLeft).toBe(400);
    rerender(<Row on={1} />);
    expect(row.scrollLeft).toBe(0);
    rerender(<Row on={2} />);
    expect(row.scrollLeft).toBe(0);
  });
});
