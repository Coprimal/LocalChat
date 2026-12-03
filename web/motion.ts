// Exit animations without keeping React components mounted: when an element leaves the DOM, a static
// copy takes its place with the class `is-leaving`, which styles.css fades out, and is removed after it.
// Entrances need no JS: styles.css starts them with @starting-style.

/** Keep in step with the longest `.is-leaving` transition in styles.css (--dur-exit). */
const EXIT_MS = 160;

function leave(el: HTMLElement) {
  const parent = el.parentNode;
  if (!parent || !el.isConnected) return;
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return;

  const ghost = el.cloneNode(true) as HTMLElement;
  ghost.setAttribute('aria-hidden', 'true');
  ghost.inert = true;
  ghost.removeAttribute('id');
  ghost.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
  // Typed values live in properties, which cloneNode doesn't copy.
  const fields = el.querySelectorAll<HTMLInputElement>('input, textarea, select');
  ghost.querySelectorAll<HTMLInputElement>('input, textarea, select').forEach((f, i) => {
    if (f.type !== 'file') f.value = fields[i]?.value ?? '';
  });
  // An element in the flow would push its siblings: the copy floats where the element was.
  const { position } = getComputedStyle(el);
  if (position !== 'fixed' && position !== 'absolute') {
    Object.assign(ghost.style, {
      position: 'fixed',
      top: `${rect.top}px`,
      left: `${rect.left}px`,
      width: `${rect.width}px`,
      height: `${rect.height}px`,
      margin: '0',
    });
  }
  // A new element would replay its @starting-style entrance: the copy appears as it was, without transitions.
  ghost.classList.add('is-cloning');
  parent.insertBefore(ghost, el.nextSibling);

  // StrictMode (dev) detaches and re-attaches refs without removing the element: drop the copy unseen.
  queueMicrotask(() => {
    if (el.isConnected) return ghost.remove();
    void ghost.offsetWidth; // style the copy as it was before the exit starts
    ghost.classList.replace('is-cloning', 'is-leaving');
    window.setTimeout(() => ghost.remove(), EXIT_MS);
  });
}

/** Ref callback (React 19 cleanup form): the element fades out when it unmounts. Stable, so it never re-runs. */
export const exitAnimated = (el: HTMLElement | null) => (el ? () => leave(el) : undefined);
