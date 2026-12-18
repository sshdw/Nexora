//! Native activation belongs to the operation that received the press, not
//! whichever operation happens to paint the same button when it is released.
import { useEffect, useLayoutEffect, useRef, type MouseEventHandler, type KeyboardEventHandler, type PointerEventHandler } from "react";

export function useComposerActionGesture(
  operation: string,
  runId: number | null,
  disabled: boolean,
  pending: boolean,
  request: symbol | undefined
) {
  const ref = useRef<HTMLButtonElement>(null);
  const generation = useRef(0);
  const pointerPresses = useRef(new Map<number, number>());
  const releasedPointer = useRef<number | null>(null);
  const spacePressed = useRef(false);

  useLayoutEffect(() => {
    // Age held gestures on every committed change, including an ABA return
    // to the same visible operation or a retry with a different request.
    generation.current += 1;
    spacePressed.current = false;
  }, [operation, runId, disabled, pending, request]);

  useEffect(() => {
    const finishPointer = (event: PointerEvent) => {
      if (!pointerPresses.current.has(event.pointerId)) return;
      if (event.type === "pointerup" && event.target instanceof Node && ref.current?.contains(event.target)) {
        // A legacy MouseEvent click can follow pointerup without carrying its
        // ID. Capture loss itself isn't cancellation: implicit release may
        // precede a valid click.
        releasedPointer.current = event.pointerId;
      } else {
        pointerPresses.current.delete(event.pointerId);
        if (releasedPointer.current === event.pointerId) releasedPointer.current = null;
      }
    };
    document.addEventListener("pointerup", finishPointer, true);
    document.addEventListener("pointercancel", finishPointer, true);
    return () => {
      document.removeEventListener("pointerup", finishPointer, true);
      document.removeEventListener("pointercancel", finishPointer, true);
    };
  }, []);

  const onKeyDown: KeyboardEventHandler<HTMLButtonElement> = (event) => {
    if (event.key !== " " && event.key !== "Enter") return;
    if (event.repeat) event.preventDefault();
    else if (event.key === " ") spacePressed.current = true;
  };
  const onKeyUp: KeyboardEventHandler<HTMLButtonElement> = (event) => {
    if (event.key !== " ") return;
    // Cancel native Space activation after its operation changes. Don't
    // blanket-reject detail=0 clicks; assistive activation uses them.
    if (!spacePressed.current) event.preventDefault();
    spacePressed.current = false;
  };
  const onPointerDown: PointerEventHandler<HTMLButtonElement> = (event) => {
    if (event.button === 0) pointerPresses.current.set(event.pointerId, generation.current);
  };
  const guard = (activate: () => void): MouseEventHandler<HTMLButtonElement> => (event) => {
    const native = event.nativeEvent;
    const pointerId =
      "pointerId" in native && typeof native.pointerId === "number"
        ? native.pointerId
        : event.detail > 0 ? releasedPointer.current : null;
    if (pointerId !== null && pointerId >= 0) {
      const pressedGeneration = pointerPresses.current.get(pointerId);
      pointerPresses.current.delete(pointerId);
      if (releasedPointer.current === pointerId) releasedPointer.current = null;
      // Independent keyboard/AT clicks do not consume held pointer records.
      if (pressedGeneration !== undefined && pressedGeneration !== generation.current) return;
    }
    activate();
  };

  return {
    bindings: { ref, onKeyDown, onKeyUp, onPointerDown, onBlur: () => { spacePressed.current = false; } },
    guard,
  };
}
