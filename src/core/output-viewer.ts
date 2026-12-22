import type { EventBus } from '@earendil-works/pi-coding-agent';

/** Emitted each time the dock opens, so another extension can offer to show task output. */
export const OUTPUT_VIEWER_CHANNEL = 'pi-background-tasks:output-viewer:v1';

/** Shows one task's output outside the dock. Resolve once it is open; the dock reports a failure. */
export type OutputViewer = (taskId: string) => void | Promise<void>;

/** Event payload. A listener calls `register` synchronously; the first viewer is used. */
export interface OutputViewerRequest {
  register(viewer: OutputViewer): void;
}

/** Ask the loaded extensions for a viewer. Misuse throws into the listener, where Pi logs it. */
export function requestOutputViewer(events: Pick<EventBus, 'emit'>): OutputViewer | undefined {
  let selected: OutputViewer | undefined;
  let open = true;
  const request: OutputViewerRequest = {
    register(viewer) {
      if (typeof viewer !== 'function')
        throw new TypeError(`${OUTPUT_VIEWER_CHANNEL}: register() needs a function`);
      if (!open)
        throw new Error(`${OUTPUT_VIEWER_CHANNEL}: register() must be called synchronously`);
      selected ??= viewer;
    },
  };
  events.emit(OUTPUT_VIEWER_CHANNEL, request);
  open = false;
  return selected;
}
