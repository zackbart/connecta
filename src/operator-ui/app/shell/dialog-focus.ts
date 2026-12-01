interface Opening {
  readonly dialog: WeakRef<Element>;
  readonly origin: WeakRef<Element> | null;
}

const openings = new Map<string, Opening>();

export function trackDialogOrigins(target: Pick<Document, "addEventListener">, dialogs: ReadonlyArray<string>): void {
  target.addEventListener(
    "focusin",
    (event) => {
      const into = event.target instanceof Element ? event.target.closest("dialog[id]") : null;
      if (into === null || !dialogs.includes(into.id) || openings.get(into.id)?.dialog.deref() === into) return;
      const from = event.relatedTarget;
      const origin = from instanceof Element && !into.contains(from) ? new WeakRef(from) : null;
      openings.set(into.id, { dialog: new WeakRef(into), origin });
    },
    true,
  );
}

export const takeDialogOrigin = (id: string): Element | null => {
  const opening = openings.get(id);
  openings.delete(id);
  return opening?.origin?.deref() ?? null;
};
