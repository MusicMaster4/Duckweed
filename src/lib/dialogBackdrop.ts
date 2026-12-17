import { useRef, type MouseEvent } from "react";

type DialogMouse = MouseEvent<HTMLDialogElement>;

/** True when a pointer event on a modal dialog landed on its backdrop, outside the dialog box. */
export function onDialogBackdrop(event: DialogMouse) {
  if (event.target !== event.currentTarget) return false;
  const box = event.currentTarget.getBoundingClientRect();
  return event.clientX < box.left || event.clientX >= box.right ||
    event.clientY < box.top || event.clientY >= box.bottom;
}

/**
 * Props that close a modal dialog when the user clicks outside it. Both the
 * press and the release must land outside, so dragging a text selection out
 * of the dialog, or clicks inside its padding, never close it.
 */
export function useBackdropDismiss(close: () => void) {
  const pressed = useRef(false);
  return {
    onMouseDown: (event: DialogMouse) => { pressed.current = event.button === 0 && onDialogBackdrop(event); },
    onClick: (event: DialogMouse) => {
      const outside = pressed.current && onDialogBackdrop(event);
      pressed.current = false;
      if (outside) close();
    },
  };
}
