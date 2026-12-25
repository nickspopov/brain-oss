import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';

/**
 * A question over the page (`.confirm`), rendered only while it is asked: a native modal `<dialog>`, so focus stays
 * inside and returns afterwards. Esc is `onCancel`. The first button gets the focus: put the safe answer first.
 */
export function ConfirmDialog({ title, children, actions, onCancel }: { title: string; children: ReactNode; actions: ReactNode; onCancel: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  // Layout effect: the dialog closes before it leaves the DOM, which is what gives the focus back.
  useLayoutEffect(() => {
    const d = ref.current!;
    d.showModal();
    return () => d.close();
  }, []);
  return (
    <dialog ref={ref} className="confirm" aria-labelledby={id} onClose={(e) => !e.currentTarget.open && onCancel()}>
      <h2 id={id}>{title}</h2>
      <p>{children}</p>
      <div className="row">{actions}</div>
    </dialog>
  );
}
