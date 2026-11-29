/**
 * The Packs area (docs/ui-spec.json S12 to S15). Routes (lib/routes.ts):
 *   'pack'               #/packs/:id                      S12 overview
 *   'pack.versions'      #/packs/:id/versions             S12 versions, Make live (rollback) with validation
 *   'pack.version'       #/packs/:id/versions/:version    S12 read-only version
 *   'pack.edit'          #/packs/:id/edit                 App.tsx redirects to edit/identity
 *   'pack.edit.section'  #/packs/:id/edit/:section        S13 structured editor
 *   'pack.review'        #/packs/:id/review               S14 review and publish (baseVersion)
 *   'pack.compare'       #/packs/:id/compare?from=&to=    S14 compare
 *   'pack.tools'         #/packs/:id/tools                S15 tools list
 *   'pack.tool'          #/packs/:id/tools/:name          S15 tool editor
 *
 * The page stays mounted across these routes (App keys pages by area), so the pack data and the
 * draft are shared; the draft is also kept in memory and localStorage (pages/Packs/draft.ts).
 */
import { ApiMissingState, ConfigMissingState, EmptyState, ErrorState, LinkButton, LoadingState, Page, PageHeader } from '../../components/index.ts';
import { useConfig } from '../../lib/config.tsx';
import { href, type MatchedRoute, useRoute } from '../../lib/routes.ts';
import { PackDataProvider, usePackData } from './data.tsx';
import { EditorPage } from './Editor.tsx';
import { OverviewPage, VersionPage, VersionsPage } from './Overview.tsx';
import { ComparePage, ReviewPage } from './Review.tsx';
import { ToolEditorPage, ToolsPage } from './Tools.tsx';
import { WorkingProvider } from './working.tsx';
import './packs.css';

function Routed({ route }: { route: MatchedRoute }) {
  switch (route.name) {
    case 'pack':
      return <OverviewPage route={route} />;
    case 'pack.versions':
      return <VersionsPage route={route} />;
    case 'pack.version':
      return <VersionPage route={route} />;
    case 'pack.edit':
      return <EditorPage route={{ ...route, params: { ...route.params, section: 'identity' } }} />;
    case 'pack.edit.section':
      return <EditorPage route={route} />;
    case 'pack.review':
      return <ReviewPage route={route} />;
    case 'pack.compare':
      return <ComparePage route={route} />;
    case 'pack.tools':
      return <ToolsPage route={route} />;
    case 'pack.tool':
      return <ToolEditorPage route={route} />;
    default:
      return null;
  }
}

function Loaded({ route }: { route: MatchedRoute }) {
  const data = usePackData();
  const { deskPack } = useConfig();
  if (data.status === 'loading')
    return (
      <Page>
        <LoadingState rows={6} label="Loading the pack" />
      </Page>
    );
  if (data.status === 'error') {
    const f = data.failure!;
    const others = (data.packs ?? []).filter((p) => p.id !== data.id);
    let state;
    if (f.missing) state = <ApiMissingState route={`GET /api/packs/${data.id}`} what="Packs cannot be read from this API." />;
    else if (f.status === 404)
      state = (
        <EmptyState
          icon="packs"
          title={
            <>
              There is no pack called <span className="mono">{data.id}</span>.
            </>
          }
          action={
            <div className="pk-actions-row">
              {others.map((p) => (
                <LinkButton key={p.id} href={href.pack(p.id)}>
                  {p.name} (<span className="mono">{p.id}</span>)
                </LinkButton>
              ))}
              {data.id !== deskPack && (
                <LinkButton href={href.pack(deskPack)} variant="primary">
                  Open the desk&apos;s pack
                </LinkButton>
              )}
            </div>
          }
        />
      );
    else if (f.status >= 500)
      state = (
        <ConfigMissingState title="Packs are not set up on this API." who="Whoever runs the API connects its database (Postgres) and restarts it. Calls keep using the built-in pack meanwhile.">
          <p>
            The API answered <span className="mono">{f.status}</span>: {f.error}
          </p>
        </ConfigMissingState>
      );
    else state = <ErrorState title="Could not load the pack." reason={f.error} onRetry={() => void data.reload()} />;
    return (
      <Page>
        <PageHeader title="Packs" />
        {state}
      </Page>
    );
  }
  return (
    <WorkingProvider>
      <Routed route={route} />
    </WorkingProvider>
  );
}

export default function PacksPage() {
  const route = useRoute();
  const id = route?.params.id;
  if (!route || !id) return null;
  return (
    <PackDataProvider key={id} id={id}>
      <Loaded route={route} />
    </PackDataProvider>
  );
}
