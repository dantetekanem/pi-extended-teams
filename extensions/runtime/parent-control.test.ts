import { describe, expect, it, vi } from 'vitest';
import { serveParentControls } from './parent-control';

describe('parent RPC controls', () => {
  it('acknowledges the exact request, reports refusals and never dispatches an invalid action', async () => {
    const base = { name: 'scout', lifecycle: 'run-one', requestId: '1' };
    const input = vi.fn().mockResolvedValueOnce(JSON.stringify({ ...base, action: 'message', text: 'check storage' }))
      .mockResolvedValueOnce(JSON.stringify({ ...base, action: 'stop', lifecycle: '', requestId: '2' }))
      .mockResolvedValueOnce(undefined);
    const act = vi.fn().mockResolvedValue('Sent to scout.');
    await serveParentControls(input, act, new AbortController().signal);
    expect(act).toHaveBeenCalledTimes(1);
    expect(act).toHaveBeenCalledWith(expect.objectContaining({ ...base, text: 'check storage' }));
    expect(JSON.parse(input.mock.calls[1][1])).toEqual({ replyTo: '1', message: 'Sent to scout.' });
    expect(JSON.parse(input.mock.calls[2][1])).toMatchObject({ replyTo: '2', error: expect.any(String) });
  });
});
