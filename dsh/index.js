/**
 * DSH Host plugin entry for wgq-easytier (`dsh-etdeck`).
 *
 * - Zero startup overhead: does NOT spawn child processes on DSH boot.
 * - Independent auth: strips DSH cookies/Authorization before reaching etdeck.
 * - Lifecycle decoupled: DSH restart/unload never kills background EasyTier tunnels.
 */
import { EtdeckBridge } from './lib/bridge.js';

export const name = 'dsh-etdeck';
export const inject = ['webServer'];

export function apply(ctx, config) {
  const bridge = new EtdeckBridge(ctx, {
    targetUrl: config?.targetUrl,
    dataDir: config?.dataDir,
    binary: config?.binary,
  });
  bridge.start();
  ctx.effect(() => () => {
    bridge.dispose();
  });
}
