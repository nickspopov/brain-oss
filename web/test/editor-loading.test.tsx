// While the editor's own chunk is still on its way, the text stands on the page: Save already works then, and on a
// space's rules it puts that text in force.
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { Editor } from '../src/components/edit';

vi.mock('../src/components/CodeEditor', () => new Promise(() => {}));

it('shows the whole source until the editor is there', () => {
  render(<Editor value={'---\nnote: folded away\n---\n# Rules\n'} onChange={() => {}} label="Document text" />);
  expect(screen.queryByLabelText('Document text')).toBeNull();
  expect(screen.getByText(/note: folded away/).textContent).toBe('---\nnote: folded away\n---\n# Rules\n');
});
