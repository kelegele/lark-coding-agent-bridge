import type { CardSendAuth } from './card-send-auth';

export interface CardSendOperator {
  openId: string;
  name?: string;
}

/**
 * Deep-walk a Lark card (v1 or CardKit 2.0) and sign every button `value`
 * that carries `__bridge_cb: true`. Mutates a shallow clone and returns it.
 * The agent does NOT set bridge_token — it only sets `__bridge_cb: true`
 * (and optionally `action`); this function fills in the signed token.
 *
 * Walks body.elements, column_set.columns[].elements, behaviors[].value,
 * and any nested object carrying a `value` field — but treats a button's
 * own `value` payload as a leaf (does not recurse into it). Button values
 * are expected to be flat; if a future card nests buttons inside a value,
 * the walk would need extending.
 *
 * `ttlMs` is the token's full lifetime; callers should include a buffer
 * beyond the click-wait timeout (spec §4.1: timeoutMs + 60s) so the token
 * does not expire before the waiter times out.
 */
export function signCardButtons(
  card: unknown,
  auth: CardSendAuth,
  resolvedScope: string,
  chatId: string,
  ttlMs: number,
): unknown {
  return walk(card);

  function walk(node: unknown): unknown {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const obj = { ...(node as Record<string, unknown>) };
      const value = obj.value;
      if (value && typeof value === 'object') {
        const v = { ...(value as Record<string, unknown>) };
        if (v.__bridge_cb === true) {
          const action = typeof v.action === 'string' ? v.action : 'card_send';
          v.bridge_token = auth.sign({ resolvedScope, chatId, action, ttlMs });
          obj.value = v;
        }
      }
      for (const key of Object.keys(obj)) {
        if (key === 'value') continue;
        obj[key] = walk(obj[key]);
      }
      return obj;
    }
    return node;
  }
}

/**
 * Strip internal fields (marker, token, action) from a click payload and
 * echo the operator so the agent can reason about who clicked. The token
 * MUST NOT be echoed back to the agent (it is replay-able until exp).
 *
 * `formValue` (CardKit 2.0 form submits) is merged as `form_value` when
 * present — matching the existing forwardToAgent shape in dispatcher.ts.
 */
export function stripCardSendMarker(
  payload: Record<string, unknown>,
  formValue: Record<string, unknown> | undefined,
  operator: CardSendOperator,
): Record<string, unknown> {
  const {
    __bridge_cb: _marker,
    bridge_token: _token,
    action: _action,
    ...rest
  } = payload;
  const out = formValue ? { ...rest, form_value: formValue } : rest;
  out.__operator = { openId: operator.openId, name: operator.name };
  return out;
}
