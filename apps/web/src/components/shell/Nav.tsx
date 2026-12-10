/**
 * Left nav: 220 px, or 64 px collapsed (icons with tooltip and aria-label), always collapsed while
 * joined. Planned rows (surface-2, lock, 'Planned: needs <route>') become links once GET /api/config
 * lists the feature.
 */
import { useCallSession } from '../../lib/callSession.tsx';
import { useConfig } from '../../lib/config.tsx';
import type { MatchedRoute, RouteName } from '../../lib/routes.ts';
import { href } from '../../lib/routes.ts';
import { readString, STORAGE_KEYS, writeString } from '../../lib/storage.ts';
import { useDeskStream } from '../../lib/stream.tsx';
import type { FeatureName } from '../../lib/types.ts';
import { useEffect, useState } from 'react';
import { listPacks } from '../../lib/api.ts';
import { useOperator } from '../../lib/operator.tsx';

/**
 * The pack the Packs link opens: the desk pack when it is this org's, else the org's first pack. The
 * API lists only the signed-in org's packs, so another org's pack is never linked.
 */
function useHomePack(deskPack: string): string {
  const { operatorId } = useOperator();
  const [home, setHome] = useState(deskPack);
  useEffect(() => {
    if (!operatorId) return;
    let live = true;
    void listPacks().then((r) => {
      if (!live || !r.ok || !r.data.length) return;
      setHome(r.data.some((p) => p.id === deskPack) ? deskPack : r.data[0]!.id);
    });
    return () => {
      live = false;
    };
  }, [operatorId, deskPack]);
  return home;
}
import { IconButton } from '../Button.tsx';
import { Icon, type GlyphName } from '../icons.tsx';

interface NavItem {
  label: string;
  icon: GlyphName;
  href: string;
  /** Route names that light this row. */
  match: RouteName[];
  feature?: FeatureName;
  /** Only for org admins (the /admin routes): hidden once the session is known to be an operator. */
  adminOnly?: boolean;
  plannedRoute?: string;
  badge?: number;
}

export const NAV_ID = 'app-nav';

/**
 * `mobileOpen`: below 768 px the nav is hidden behind the header's Menu button (Header) and opens as a
 * full-width panel, always with its labels.
 */
export function Nav({ route, mobileOpen = false }: { route: MatchedRoute | null; mobileOpen?: boolean }) {
  const { isJoined } = useCallSession();
  const { feature, deskPack } = useConfig();
  const { me } = useOperator();
  const homePack = useHomePack(deskPack);
  const { calls } = useDeskStream();
  const [userCollapsed, setUserCollapsed] = useState(() => readString(STORAGE_KEYS.navCollapsed) === '1');
  const collapsed = !mobileOpen && (isJoined || userCollapsed);
  const waiting = calls.filter((c) => c.state === 'offered').length;

  const sections: Array<{ title: string; items: NavItem[] }> = [
    {
      title: 'Desk',
      items: [
        { label: 'Calls', icon: 'calls', href: href.desk(), match: ['desk', 'call.live', 'call.wrapup', 'sign-in'], badge: waiting },
        { label: 'In person', icon: 'calls', href: href.inPerson(), match: ['in-person'] },
        { label: 'History', icon: 'history', href: href.history(), match: ['history', 'history.call'], feature: 'history', plannedRoute: 'GET /api/calls?include=ended' },
        { label: 'Callbacks', icon: 'callbacks', href: href.callbacks(), match: ['callbacks'], feature: 'callbacks', plannedRoute: 'GET /api/callbacks' },
      ],
    },
    {
      title: 'Outbound',
      items: [
        { label: 'Jobs', icon: 'outbound', href: href.outbound(), match: ['outbound', 'outbound.job'] },
        { label: 'New call', icon: 'calls', href: href.outboundNew(), match: ['outbound.new'] },
      ],
    },
    {
      title: 'Configure',
      items: [
        { label: 'Packs', icon: 'packs', href: href.pack(homePack), match: ['pack', 'pack.versions', 'pack.version', 'pack.edit', 'pack.edit.section', 'pack.review', 'pack.compare'] },
        { label: 'Tools', icon: 'tools', href: href.packTools(homePack), match: ['pack.tools', 'pack.tool'] },
        { label: 'Secrets', icon: 'secrets', href: href.secrets(), match: ['secrets'] },
      ],
    },
    {
      title: 'Operations',
      items: [
        { label: 'Health', icon: 'health', href: href.ops(), match: ['ops'], feature: 'ops', adminOnly: true, plannedRoute: 'GET /admin/health' },
        { label: 'Workers', icon: 'workers', href: href.opsWorkers(), match: ['ops.workers'], feature: 'ops', adminOnly: true, plannedRoute: 'GET /admin/workers' },
        { label: 'Quality', icon: 'latency', href: href.opsQuality(), match: ['ops.quality'], feature: 'ops', plannedRoute: 'GET /api/calls/:id/stages' },
        { label: 'Billing', icon: 'billing', href: href.opsBilling(), match: ['ops.billing'], feature: 'ops', adminOnly: true, plannedRoute: 'GET /admin/billing/orgs' },
      ],
    },
  ];

  const renderItem = (item: NavItem) => {
    const planned = item.feature !== undefined && !feature(item.feature);
    const current = route !== null && item.match.includes(route.name);
    if (planned) {
      const note = `Planned: needs ${item.plannedRoute}`;
      return (
        <li key={item.label}>
          <span className="nav-item is-planned" aria-disabled="true" title={`${item.label}. ${note}`} aria-label={collapsed ? `${item.label}. ${note}` : undefined}>
            <Icon name={item.icon} />
            {!collapsed && (
              <span className="nav-text">
                <span>{item.label}</span>
                <span className="nav-planned">
                  <Icon name="lock" size={12} /> {note}
                </span>
              </span>
            )}
          </span>
        </li>
      );
    }
    return (
      <li key={item.label}>
        <a className={['nav-item', current && 'is-current'].filter(Boolean).join(' ')} href={item.href} aria-current={current ? 'page' : undefined} title={collapsed ? item.label : undefined} aria-label={collapsed ? (item.badge ? `${item.label}, ${item.badge} waiting` : item.label) : undefined}>
          <Icon name={item.icon} />
          {!collapsed && <span className="nav-text">{item.label}</span>}
          {item.badge ? (
            <span className="count tone-accent" aria-label={collapsed ? undefined : `${item.badge} waiting`}>
              {item.badge}
            </span>
          ) : null}
        </a>
      </li>
    );
  };

  return (
    <nav id={NAV_ID} className={['app-nav', collapsed && 'is-collapsed', mobileOpen && 'is-mobile-open'].filter(Boolean).join(' ')} aria-label="Main">
      {sections.map((s) => (
        <div key={s.title} className="nav-section">
          {!collapsed ? <h2 className="nav-heading">{s.title}</h2> : <hr className="nav-rule" />}
          <ul>{s.items.filter((i) => !i.adminOnly || me === null || me.role === 'admin').map(renderItem)}</ul>
        </div>
      ))}
      <div className="nav-bottom">
        <ul>
          {renderItem({ label: 'Settings', icon: 'settings', href: href.settings(), match: ['settings'] })}
        </ul>
        {!isJoined && !mobileOpen && (
          <IconButton
            icon={collapsed ? 'chevronRight' : 'chevronLeft'}
            label={collapsed ? 'Expand navigation' : 'Collapse navigation'}
            onClick={() => {
              writeString(STORAGE_KEYS.navCollapsed, userCollapsed ? null : '1');
              setUserCollapsed(!userCollapsed);
            }}
          />
        )}
        {isJoined && !collapsed ? null : isJoined ? (
          <span className="nav-lock-note visually-hidden">Navigation is collapsed while you are on a call.</span>
        ) : null}
      </div>
    </nav>
  );
}
