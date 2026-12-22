import { Dialog } from "@ark-ui/solid";
import { Show, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import { XIcon } from "./icons";

/** The one dialog: a title, a way out, and whatever it is about. */
export function Modal(props: {
  open: boolean;
  onClose: () => void;
  title: JSX.Element;
  note?: JSX.Element;
  /** Links or buttons beside the close button. */
  actions?: JSX.Element;
  /** Stays put under the scrolling content. */
  footer?: JSX.Element;
  /** Long content: wider, and it scrolls inside. */
  wide?: boolean;
  children: JSX.Element;
}) {
  return (
    <Dialog.Root open={props.open} onOpenChange={(d) => !d.open && props.onClose()} lazyMount unmountOnExit>
      <Portal>
        <Dialog.Backdrop class="fixed inset-0 z-50 bg-black/50" />
        <Dialog.Positioner class="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto p-3 pt-[8vh] sm:p-4 sm:pt-[10vh]">
          <Dialog.Content
            class={`flex w-full flex-col rounded-2xl border border-border bg-surface shadow-xl outline-none ${
              props.wide ? "max-h-[84vh] max-w-2xl" : "max-w-lg"
            }`}
          >
            <header class="flex items-start gap-3 px-5 pt-5 sm:px-6">
              <div class="min-w-0 flex-1">
                <Dialog.Title class="font-display text-xl font-semibold leading-snug [overflow-wrap:anywhere]">
                  {props.title}
                </Dialog.Title>
                <Show when={props.note}>
                  <Dialog.Description class="mt-1 text-md text-muted">{props.note}</Dialog.Description>
                </Show>
              </div>
              <div class="-mr-1.5 flex shrink-0 items-center gap-0.5">
                {props.actions}
                <Dialog.CloseTrigger
                  aria-label="Close"
                  class="grid h-8 w-8 place-items-center rounded-md text-muted transition-colors hover:bg-hover hover:text-fg"
                >
                  <XIcon class="h-4 w-4" />
                </Dialog.CloseTrigger>
              </div>
            </header>
            <div
              class={`min-h-0 flex-1 px-5 pb-5 pt-1 sm:px-6 sm:pb-6 ${props.wide ? "overflow-y-auto" : ""}`}
            >{props.children}</div>
            <Show when={props.footer}>
              <footer class="border-t border-border px-5 py-4 sm:px-6">{props.footer}</footer>
            </Show>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
}
