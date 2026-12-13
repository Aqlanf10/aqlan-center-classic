/** A principal/patient has its own read lifetime, even after an A → B → A transition. */
export class LabReadLifetime<T = never> {
  private enabled = false;
  private controller: AbortController | null = null;
  private accepted: T | null = null;

  constructor(readonly scope: unknown) {}

  get active() { return this.enabled; }
  get snapshot() { return this.accepted; }

  activate(enabled = true) { this.enabled = enabled; }

  retire() {
    this.enabled = false;
    this.controller?.abort();
    this.controller = null;
    this.accepted = null;
  }

  begin() {
    this.controller?.abort();
    this.accepted = null;
    const controller = new AbortController();
    this.controller = controller;
    const current = () => this.enabled && this.controller === controller && !controller.signal.aborted;
    return { controller, current };
  }

  accept(value: T) { this.accepted = value; }

  finish(controller: AbortController) {
    if (this.controller === controller) this.controller = null;
  }
}
