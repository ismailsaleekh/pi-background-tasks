import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createEventBus } from '@earendil-works/pi-coding-agent';
import {
  OUTPUT_VIEWER_CHANNEL,
  requestOutputViewer,
  type OutputViewerRequest,
} from '../../src/core/output-viewer.js';

function onRequest(
  events: ReturnType<typeof createEventBus>,
  listener: (request: OutputViewerRequest) => void,
): void {
  events.on(OUTPUT_VIEWER_CHANNEL, (data) => {
    listener(data as OutputViewerRequest);
  });
}

void describe('dock output viewer registration', () => {
  void it('returns no viewer without a listener and the first one registered otherwise', () => {
    const events = createEventBus();
    assert.equal(requestOutputViewer(events), undefined);
    const first = (): void => undefined;
    const second = (): void => undefined;
    onRequest(events, (request) => {
      request.register(first);
    });
    onRequest(events, (request) => {
      request.register(second);
    });
    assert.equal(requestOutputViewer(events), first);
    assert.equal(requestOutputViewer(events), first, 'every dock opening asks again');
  });

  void it('reports a late or invalid registration to its extension without breaking the dock', async (t) => {
    const logged: string[] = [];
    t.mock.method(console, 'error', (...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    });
    const events = createEventBus();
    let late: OutputViewerRequest | undefined;
    onRequest(events, (request) => {
      late = request;
      request.register('not a function' as never);
    });
    assert.equal(requestOutputViewer(events), undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.match(logged.join('\n'), /output-viewer:v1: register\(\) needs a function/);
    assert.throws(() => {
      late?.register(() => undefined);
    }, /output-viewer:v1: register\(\) must be called synchronously/);
  });
});
