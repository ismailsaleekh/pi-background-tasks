import {
  stripTerminalSequences,
  TuiMainScreen,
  type Component,
  type OverlayOptions,
  type Terminal,
} from '@earendil-works/pi-tui';
import { stripAnsi } from './normalize.js';

/** Render one overlay through Pi's real TUI and return the plain text rows a user would see. */
export function overlayScreen(
  size: { rows: number; columns: number },
  component: Component,
  options: OverlayOptions,
): string[] {
  let output = '';
  const ignore = (): void => undefined;
  const terminal: Terminal = {
    ...size,
    kittyProtocolActive: false,
    write: (data) => {
      output += data;
    },
    start: ignore,
    stop: ignore,
    drainInput: () => Promise.resolve(),
    moveBy: ignore,
    hideCursor: ignore,
    showCursor: ignore,
    clearLine: ignore,
    clearFromCursor: ignore,
    clearScreen: ignore,
    setTitle: ignore,
    setProgress: ignore,
  };
  const tui = new TuiMainScreen(terminal);
  tui.showOverlay(component, options);
  tui.renderNow(true);
  return stripTerminalSequences(stripAnsi(output)).split(/\r?\n/u);
}
