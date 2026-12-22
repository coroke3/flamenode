// Port of CURRENT src/lib/client/activeXSwitchEvents.ts (MIG-0738). Same output.
export const ACTIVE_X_BEFORE_SWITCH_EVENT = "flamenode:before-active-x-switch";
export const ACTIVE_X_CHANGED_EVENT = "flamenode:active-x-changed";

export type ActiveXSwitchDetail = {
  fromXId: string | null;
  toXId: string;
};

export function dispatchBeforeActiveXSwitch(
  detail: ActiveXSwitchDetail,
): boolean {
  if (typeof window === "undefined") return true;
  const EventCtor = window.CustomEvent ?? CustomEvent;
  const event = new EventCtor(ACTIVE_X_BEFORE_SWITCH_EVENT, {
    detail,
    cancelable: true,
  });
  window.dispatchEvent(event);
  return !event.defaultPrevented;
}

export function dispatchActiveXChanged(detail: ActiveXSwitchDetail): void {
  if (typeof window === "undefined") return;
  const EventCtor = window.CustomEvent ?? CustomEvent;
  window.dispatchEvent(
    new EventCtor(ACTIVE_X_CHANGED_EVENT, { detail }),
  );
}
