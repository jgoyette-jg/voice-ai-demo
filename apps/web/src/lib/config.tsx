/**
 * GET /api/config (Phase 2), read once. Until the route exists, status is 'missing' and every
 * Phase 2 feature stays Planned: nav rows locked, ApiMissing cards naming the route.
 */
import { createContext, type ReactNode, useContext, useEffect, useMemo, useState } from 'react';
import { getConfig } from './api.ts';
import type { DeskConfig, FeatureName } from './types.ts';

export interface ConfigState {
  config: DeskConfig | null;
  status: 'loading' | 'ok' | 'missing' | 'error';
  /** True only when GET /api/config says the feature exists. */
  feature(name: FeatureName): boolean;
  /** The desk's pack id: config.deskPack, else 'clinic'. */
  deskPack: string;
  reload(): void;
}

const ConfigContext = createContext<ConfigState | null>(null);

export function ConfigProvider({ children }: { children: ReactNode }) {
  const [config, setConfig] = useState<DeskConfig | null>(null);
  const [status, setStatus] = useState<ConfigState['status']>('loading');
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let live = true;
    void getConfig().then((r) => {
      if (!live) return;
      if (r.ok) {
        setConfig(r.data);
        setStatus('ok');
      } else setStatus(r.missing ? 'missing' : 'error');
    });
    return () => {
      live = false;
    };
  }, [nonce]);
  const value = useMemo<ConfigState>(
    () => ({
      config,
      status,
      feature: (name) => config?.features?.[name] === true,
      deskPack: config?.deskPack ?? 'clinic',
      reload: () => setNonce((n) => n + 1),
    }),
    [config, status],
  );
  return <ConfigContext.Provider value={value}>{children}</ConfigContext.Provider>;
}

export function useConfig(): ConfigState {
  const v = useContext(ConfigContext);
  if (!v) throw new Error('useConfig needs ConfigProvider');
  return v;
}
