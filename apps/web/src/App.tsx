/**
 * The shell and the route table. Providers sit above the router so the call room (CallSessionProvider)
 * survives navigation. Each area renders apps/web/src/pages/<Area>/index.tsx; route patterns and link
 * builders are in lib/routes.ts.
 *
 * Shell, top to bottom on every route: DemoRibbon, Header (CallDock while joined on non-call routes),
 * desk alerts and the Go-to-call strip, then Nav beside the page.
 */
import { type ComponentType, lazy, type LazyExoticComponent, Suspense, useEffect, useRef, useState } from 'react';
import { DeskAlertBanner, DemoRibbon, DrillDrawerHost, EmptyState, GoToCallStrip, Header, LinkButton, LoadingState, Nav, ShortcutSheet, ToastProvider } from './components/index.ts';
import { DeskAlertsProvider } from './lib/alerts.tsx';
import { CallSessionProvider } from './lib/callSession.tsx';
import { ConfigProvider, useConfig } from './lib/config.tsx';
import { OperatorProvider, useOperator } from './lib/operator.tsx';
import { navigate, useHashRoute } from './lib/router.ts';
import { type Area, href, matchRoute, redirectFor, type RouteName } from './lib/routes.ts';
import { SettingsProvider } from './lib/settings.tsx';
import { DeskStreamProvider } from './lib/stream.tsx';
import { useMediaQuery } from './lib/media.ts';

const PAGES: Record<Area, LazyExoticComponent<ComponentType>> = {
  Desk: lazy(() => import('./pages/Desk/index.tsx')),
  LiveCall: lazy(() => import('./pages/LiveCall/index.tsx')),
  InPerson: lazy(() => import('./pages/InPerson/index.tsx')),
  History: lazy(() => import('./pages/History/index.tsx')),
  Outbound: lazy(() => import('./pages/Outbound/index.tsx')),
  Packs: lazy(() => import('./pages/Packs/index.tsx')),
  Secrets: lazy(() => import('./pages/Secrets/index.tsx')),
  Operations: lazy(() => import('./pages/Operations/index.tsx')),
  Settings: lazy(() => import('./pages/Settings/index.tsx')),
};

/** The browser tab's title per route (WCAG 2.4.2): '<page> · Call desk'. */
const PAGE_TITLES: Record<RouteName, string> = {
  'sign-in': 'Sign in',
  desk: 'Calls',
  'call.live': 'On a call',
  'call.wrapup': 'Wrap-up',
  'in-person': 'In person',
  history: 'Call history',
  'history.call': 'Call record',
  callbacks: 'Callbacks',
  outbound: 'Outbound calls',
  'outbound.new': 'New outbound call',
  'outbound.job': 'Outbound job',
  pack: 'Pack',
  'pack.versions': 'Pack versions',
  'pack.version': 'Pack version',
  'pack.edit': 'Edit pack',
  'pack.edit.section': 'Edit pack',
  'pack.review': 'Review pack changes',
  'pack.compare': 'Compare pack versions',
  'pack.tools': 'Tools',
  'pack.tool': 'Tool',
  secrets: 'Secrets',
  ops: 'Operations',
  'ops.workers': 'Workers',
  'ops.quality': 'Quality',
  'ops.billing': 'Billing',
  settings: 'Settings',
};
const APP_TITLE = 'Call desk';

/**
 * On a page change (a new path, not a query-only change such as a filter, a preview or a drawer), move
 * focus to the new page's h1, or to <main> while it loads, so a screen reader hears the new page. A page
 * that placed focus itself (wrap-up focuses its heading) keeps it.
 */
function usePageChangeFocus(path: string) {
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    let frame = 0;
    let tries = 0;
    const main = () => document.getElementById('main');
    const step = () => {
      const m = main();
      if (!m) return;
      const active = document.activeElement;
      if (active && active !== m && m.contains(active)) return;
      const h1 = m.querySelector<HTMLElement>('h1');
      // A new page starts at the top, and focus moves without scrolling: scrolling to the heading slid
      // the ribbon and any alarm band (credits used up) under the sticky header, out of sight.
      if (h1) {
        if (!h1.hasAttribute('tabindex')) h1.tabIndex = -1;
        window.scrollTo(0, 0);
        h1.focus({ preventScroll: true });
        return;
      }
      // A lazy page may not have rendered yet: wait a few frames, then settle for <main>.
      if (++tries < 20) frame = requestAnimationFrame(step);
      else m.focus({ preventScroll: true });
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [path]);
}

function NotFound() {
  return (
    <div className="page">
      <EmptyState icon="alert" title="There is no page at this address." action={<LinkButton href={href.desk()} variant="primary">Go to calls</LinkButton>} />
    </div>
  );
}

function Shell() {
  const loc = useHashRoute();
  const { operatorId } = useOperator();
  const { deskPack } = useConfig();
  const route = matchRoute(loc);

  // Redirects: empty hash, the old '#packs' tab, '#/packs', '#/packs/:id/edit', and no name chosen yet.
  const redirect =
    redirectFor(loc.raw, deskPack) ??
    (route?.name === 'pack.edit' ? href.packEdit(route.params.id ?? deskPack) : null) ??
    (!operatorId && route?.name !== 'sign-in' && route?.name !== 'settings' ? href.signIn() : null);
  useEffect(() => {
    if (redirect) navigate(redirect, { replace: true });
  }, [redirect]);

  const onCallRoute = route?.name === 'call.live';

  const title = route ? PAGE_TITLES[route.name] : 'Page not found';
  useEffect(() => {
    document.title = `${title} · ${APP_TITLE}`;
  }, [title]);
  usePageChangeFocus(loc.path);

  // Below 768 px the nav opens from the header's Menu button. It closes on a page change, on Escape,
  // and when the window grows past the breakpoint.
  const narrow = useMediaQuery('(max-width: 767px)');
  const [navOpen, setNavOpen] = useState(false);
  useEffect(() => setNavOpen(false), [loc.path, narrow]);
  useEffect(() => {
    if (!navOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      setNavOpen(false);
      document.querySelector<HTMLElement>('.nav-toggle')?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navOpen]);
  const PageComponent = route ? PAGES[route.area] : null;

  // In person, the tablet is the whole screen: no header or nav for a patient to touch by mistake.
  if (route?.area === 'InPerson' && !redirect && PageComponent) {
    return (
      <main id="main" className="app-tablet" tabIndex={-1}>
        <Suspense fallback={<LoadingState />}>
          <PageComponent key={route.area} />
        </Suspense>
      </main>
    );
  }

  return (
    <div className={['app', onCallRoute && 'is-workspace'].filter(Boolean).join(' ')}>
      {/* Hash routing: following '#main' would route to '/main'. Move focus instead. */}
      <a
        className="skip-link"
        href="#main"
        onClick={(e) => {
          e.preventDefault();
          document.getElementById('main')?.focus();
        }}
      >
        Skip to content
      </a>
      <DemoRibbon />
      <Header onCallRoute={onCallRoute} navOpen={navOpen && narrow} onToggleNav={() => setNavOpen((o) => !o)} />
      <DeskAlertBanner />
      <GoToCallStrip onCallRoute={onCallRoute} />
      <div className="app-body">
        <Nav route={route} mobileOpen={navOpen && narrow} />
        <main id="main" className="app-main" tabIndex={-1}>
          {redirect ? null : PageComponent ? (
            <Suspense fallback={<LoadingState />}>
              <PageComponent key={route?.area} />
            </Suspense>
          ) : (
            <NotFound />
          )}
        </main>
      </div>
      {route?.name !== 'history' && <DrillDrawerHost />}
      <ShortcutSheet />
    </div>
  );
}

export function App() {
  return (
    <SettingsProvider>
      <OperatorProvider>
        <ConfigProvider>
          <ToastProvider>
            <DeskStreamProvider>
              <CallSessionProvider>
                <DeskAlertsProvider>
                  <Shell />
                </DeskAlertsProvider>
              </CallSessionProvider>
            </DeskStreamProvider>
          </ToastProvider>
        </ConfigProvider>
      </OperatorProvider>
    </SettingsProvider>
  );
}
