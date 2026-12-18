// The only place status texts live. Reps and retailers see these words in the app and portal.

export type InternalState = 'RECEIVED' | 'SUBMITTING' | 'RETRY_WAIT' | 'HELD' | 'FULFILLED' | 'FAILED' | 'CLOSED_DUPLICATE';
export type ApiState = 'ACCEPTED' | 'DELAYED' | 'HELD' | 'FULFILLED' | 'FAILED' | 'CLOSED_DUPLICATE';

export const IN_FLIGHT_STATES: readonly InternalState[] = ['RECEIVED', 'SUBMITTING', 'RETRY_WAIT'];

/** RECEIVED / SUBMITTING / RETRY_WAIT show as ACCEPTED, or DELAYED once the delayed flag is set. */
export function apiState(state: string, delayed: boolean): ApiState {
  if ((IN_FLIGHT_STATES as readonly string[]).includes(state)) return delayed ? 'DELAYED' : 'ACCEPTED';
  if (state === 'HELD' || state === 'FULFILLED' || state === 'FAILED' || state === 'CLOSED_DUPLICATE') return state;
  throw new Error(`unknown order state ${state}`);
}

export function statusText(state: ApiState, detail: { heldOf?: string | null; failureText?: string | null } = {}): string {
  switch (state) {
    case 'ACCEPTED':
      return 'Received, being sent to the warehouse';
    case 'DELAYED':
      return 'Delayed: the warehouse is not reachable. We will still deliver this order. Do not enter it again';
    case 'HELD':
      return `On hold: this may repeat order ${detail.heldOf ?? 'placed earlier'}. Customer service will contact you`;
    case 'FULFILLED':
      return 'Confirmed by the warehouse';
    case 'FAILED':
      return `Failed: ${detail.failureText ?? 'rejected by the warehouse'}. Enter a corrected order if you still need the goods`;
    case 'CLOSED_DUPLICATE':
      return `Closed as a repeat of order ${detail.heldOf ?? 'placed earlier'}, which is being delivered`;
  }
}
