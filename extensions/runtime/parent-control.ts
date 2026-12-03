export interface ParentAction {
  action: 'message' | 'interrupt' | 'stop';
  name: string;
  lifecycle: string;
  text?: string;
}

/** Opt-in RPC rendezvous: the host answers one input with one action. Its next input carries the receipt. */
export async function serveParentControls(
  input: (title: string, placeholder: string, options: { signal: AbortSignal }) => Promise<string | undefined>,
  act: (request: ParentAction) => Promise<string>, signal: AbortSignal,
): Promise<void> {
  let receipt = {};
  while (!signal.aborted) {
    const raw = await input('pi-extended-teams:control:v1', JSON.stringify(receipt), { signal });
    if (!raw || signal.aborted) return;
    const request = JSON.parse(raw);
    const replyTo = request?.requestId;
    try {
      if (typeof replyTo !== 'string' || typeof request.name !== 'string' || !/^[\w-]{1,120}$/.test(request.name) || request.name === 'team-lead'
        || typeof request.lifecycle !== 'string' || !/^[\w-]{1,120}$/.test(request.lifecycle)
        || !['message', 'interrupt', 'stop'].includes(request.action)
        || (request.action === 'message' && (typeof request.text !== 'string' || !request.text.trim() || request.text.length > 8000))) {
        throw Error('Invalid subagent control request.');
      }
      receipt = { replyTo, message: await act(request) };
    } catch (error) {
      receipt = { replyTo, error: error instanceof Error ? error.message : String(error) };
    }
  }
}
