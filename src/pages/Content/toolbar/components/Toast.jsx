import React, {
  useState,
  useEffect,
  useContext,
  useCallback,
  useRef,
} from "react";

import * as ToastEl from "@radix-ui/react-toast";

// Context
import { contentStateContext } from "../../context/ContentState";
import { isCaptureStarting } from "../../context/captureStarting";

const Toast = () => {
  const [contentState, setContentState] = useContext(contentStateContext);
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  // A new key per toast: Radix only restarts the timer when the duration
  // changes, so a second 5s toast closed on the first one's clock.
  const [toastKey, setToastKey] = useState(0);
  // useState(() => fn) treats fn as a lazy initializer and stores its return,
  // so the default must return a function or `trigger` ends up undefined.
  const noop = () => {};
  const [trigger, setTrigger] = useState(() => noop);
  const triggerRef = useRef(trigger);
  const openRef = useRef(open);
  const contentStateRef = useRef(contentState);
  const quietRef = useRef(false);
  // A quiet toast that arrived while a take was starting or recording. The
  // background has already removed it from storage, so it waits here.
  const waitingQuietRef = useRef(null);
  const [toastDuration, setToastDuration] = useState(2000);

  useEffect(() => {
    contentStateRef.current = contentState;
  }, [contentState]);

  const openToast = useCallback((title, action, durationMs = 2000, opts) => {
    // The toast is in the page, so a tab or screen capture records it.
    if (opts?.quietWhileRecording && isCaptureStarting(contentStateRef.current)) {
      waitingQuietRef.current = [title, action, durationMs, opts];
      return;
    }
    quietRef.current = Boolean(opts?.quietWhileRecording);
    setTitle(title);
    setToastKey((key) => key + 1);
    setOpen(true);
    // Keep trigger callable even when a toast is opened without an action.
    setTrigger(() => (typeof action === "function" ? action : noop));
    setToastDuration(durationMs);
  });

  useEffect(() => {
    setContentState((prevContentState) => ({
      ...prevContentState,
      openToast: openToast,
    }));

    return () => {
      setContentState((prevContentState) => ({
        ...prevContentState,
        openToast: null,
      }));
    };
  }, []);

  useEffect(() => {
    openRef.current = open;
  }, [open]);

  // A take starting while a quiet toast shows would capture it.
  const captureStarting = isCaptureStarting(contentState);
  useEffect(() => {
    if (captureStarting) {
      if (quietRef.current) setOpen(false);
      return;
    }
    const waiting = waitingQuietRef.current;
    waitingQuietRef.current = null;
    if (waiting) openToast(...waiting);
  }, [captureStarting]);

  useEffect(() => {
    triggerRef.current = trigger;

    return () => {
      triggerRef.current = () => {};
    };
  }, [trigger]);

  return (
    <ToastEl.Provider swipeDirection="down" duration={toastDuration}>
      <ToastEl.Root
        key={toastKey}
        className="ToastRoot"
        open={open}
        onOpenChange={setOpen}
        onEscapeKeyDown={(e) => {
          e.stopPropagation();
          e.preventDefault();
          triggerRef.current?.();
          setOpen(false);
        }}
      >
        <ToastEl.Title className="ToastTitle">{title}</ToastEl.Title>
        <ToastEl.Action
          className="ToastAction"
          asChild
          altText="Escape"
          onClick={() => {
            trigger?.();
          }}
        >
          <button
            className="Button"
            onClick={(e) => {
              e.stopPropagation();
              trigger?.();
            }}
          >
            Esc
          </button>
        </ToastEl.Action>
      </ToastEl.Root>
      <ToastEl.Viewport className="ToastViewport" />
    </ToastEl.Provider>
  );
};

export default Toast;
