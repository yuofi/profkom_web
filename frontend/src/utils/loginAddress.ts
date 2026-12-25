/** VK ID's Callback mode delivers code/device_id through the SDK event. Neither
 * the login page nor the dashboard consumes query or fragment parameters. */
export function cleanLoginAddress(): boolean {
  const { location, history } = window;
  if (!location.search && !location.hash) return true;
  try {
    // Keep React Router's state, including the original protected page.
    history.replaceState(history.state, "", location.origin + location.pathname);
    return !location.search && !location.hash;
  } catch {
    return false;
  }
}

/** Before the router records a return address, including a direct VK return to /. */
export function prepareLoginAddress(): void {
  const path = window.location.pathname;
  if (path === "/" || /^\/auth\/*$/i.test(path)) cleanLoginAddress();
}
