import { token } from '@oneagento/kernel';

/**
 * Stops the process cleanly so its supervisor (Docker, systemd, launchd) starts it again.
 * Only `agento run` waits for it: in any other command nothing would come back.
 */
export class RestartSwitch {
  private fire: (() => void) | undefined;

  /** Called by the process that will exit; resolves when an operator asks for the restart. */
  wait(): Promise<void> {
    return new Promise((resolve) => (this.fire = resolve));
  }

  get armed(): boolean {
    return this.fire !== undefined;
  }

  request(): void {
    this.fire?.();
  }
}

export const RESTART = token<RestartSwitch>('restart');
