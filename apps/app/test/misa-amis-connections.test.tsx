// SPDX-License-Identifier: AGPL-3.0-only
// The MISA AMIS card in Settings (#3875), rendered on the server with the API's answers seeded in the cache: what an owner or admin can do, what a member or viewer sees, the access code field that
// is a password field and never carries a value, the entities that already have a connection left out of the form, "connected since" and nothing of the code, and no card at all where the connector
// is off and nothing is connected. Plus the small pure helpers the card uses.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LegalEntity, MisaAmisConnection } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { connectableEntities, misaAmisCardShown } from '../src/lib/misa-amis-connections.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: (e: unknown) => String(e) };
});

const { MisaAmisConnectionsCard } = await import('../src/routes/misa-amis-connections.tsx');

type Role = 'owner' | 'admin' | 'member' | 'viewer';
const at = '2026-11-03T00:00:00.000Z';
const entity = (id: string, name: string, isDefault: boolean): LegalEntity => ({ id, name, kind: 'company', taxCode: '0100109100', parentId: null, isDefault, createdAt: at, updatedAt: at });
const connection = (over: Partial<MisaAmisConnection> = {}): MisaAmisConnection => ({ id: 'k1', product: 'amis', connectionId: 'c1', legalEntityId: 'e1', displayName: 'MISA AMIS Kế toán', status: 'active', connectedAt: at, lastTestState: null, lastTestedAt: null, ...over });

interface Seed {
  offered?: boolean;
  aspOffered?: boolean;
  // MISA_ASP_PUSH is on (#4113): the push to ASP has its own switch, apart from AMIS's.
  aspPushOffered?: boolean;
  connections?: MisaAmisConnection[];
  entities?: LegalEntity[];
  locale?: 'en' | 'vi';
}
function card(role: Role, seed: Seed = {}): string {
  const qc = client.current;
  qc.setQueryData(['misaAmis', 'status'], { offered: seed.offered ?? true, pushOffered: false, aspOffered: seed.aspOffered ?? false, aspPushOffered: seed.aspPushOffered ?? false });
  qc.setQueryData(['misaAmis', 'connections', 'list'], seed.connections ?? []);
  qc.setQueryData(['legalEntities', 'list'], seed.entities ?? [entity('e1', 'Công ty TNHH Mẫu', true)]);
  const locale = seed.locale ?? 'en';
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <MisaAmisConnectionsCard role={role} layout="inline" />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('MisaAmisConnectionsCard', () => {
  beforeEach(() => client.current.clear());

  it.each<Role>(['owner', 'admin'])('as %s: with nothing connected shows the connect form with a password field for the access code, the note that it is encrypted and never shown again', (role) => {
    const html = card(role);
    expect(html).toContain(`>${en.misaAmisConnections.title}<`);
    expect(html).toContain(en.misaAmisConnections.noConnections);
    expect(html).toContain(`aria-label="${en.misaAmisConnections.connectTitle}"`);
    // A visible label above the field, tied to it, not a placeholder.
    const labelMatch = /<label\b([^>]*)\bfor="([^"]+)"[^>]*>Connection code from AMIS<\/label>/.exec(html);
    const id = labelMatch?.[2];
    expect(id).toBeTruthy();
    expect(labelMatch?.[0]).toContain('data-slot="label"');
    expect(labelMatch?.[0]).toContain('font-normal');
    expect(html).toMatch(new RegExp(`<input[^>]*id="${id}"[^>]*type="password"|<input[^>]*type="password"[^>]*id="${id}"`));
    expect(html).not.toContain('placeholder=');
    expect(html).toContain('autoComplete="new-password"');
    expect(html).not.toMatch(/<input[^>]*value="[^"]/);
    expect(html).toContain('never shown again');
    // One entity: nothing to choose.
    expect(html).not.toContain(`>${en.misaAmisConnections.entity}</label>`);
    expect(html).not.toContain('misa-amis-target');
  });

  it('lists a connection with "connected since" and its status, shows a disconnect button to an owner, and never carries the access code or any value of it', () => {
    const html = card('owner', { connections: [connection()] });
    expect(html).toContain(`>${en.misaAmisConnections.status.active}<`);
    expect(html).toContain('Connected since');
    expect(html).toContain(`>${en.misaAmisConnections.disconnect}<`);
    expect(html).not.toContain('accessCode":"');
    // The only entity has its connection: no form to connect another.
    expect(html).not.toContain(`aria-label="${en.misaAmisConnections.connectTitle}"`);
  });

  it('shows an owner or admin the test button of a live connection, and "not tested yet" before any test', () => {
    for (const role of ['owner', 'admin'] as const) {
      const html = card(role, { connections: [connection()] });
      expect(html).toContain(`>${en.misaAmisConnections.test}<`);
      expect(html).toContain(en.misaAmisConnections.neverTested);
    }
  });

  it('shows the last test as a sentence of its own state and the time, never a code or AMIS\'s text', () => {
    const states = ['works', 'wrong_credentials', 'unreachable'] as const;
    for (const state of states) {
      const html = card('owner', { connections: [connection({ lastTestState: state, lastTestedAt: at })] });
      expect(html).toContain(en.misaAmisConnections.testState[state]);
      expect(html).toContain('Last tested');
      expect(html).not.toContain(en.misaAmisConnections.neverTested);
    }
    expect(card('owner', { locale: 'vi', connections: [connection({ lastTestState: 'works', lastTestedAt: at })] })).toContain('Kết nối dùng được');
  });

  it('puts the last result in a status region, so a screen reader announces a result that lands later', () => {
    const html = card('member', { connections: [connection({ lastTestState: 'works', lastTestedAt: at })] });
    expect(/<div role="status">[\s\S]*data-testid="misa-amis-test-state"[\s\S]*?<\/div>/.test(html)).toBe(true);
  });

  it('offers no test button for a connection that is not live, and none to a member or a viewer, who still read the last test', () => {
    expect(card('owner', { connections: [connection({ status: 'expired' })] })).not.toContain(`>${en.misaAmisConnections.test}<`);
    for (const role of ['member', 'viewer'] as const) {
      const html = card(role, { connections: [connection({ lastTestState: 'works', lastTestedAt: at })] });
      expect(html).not.toContain(`>${en.misaAmisConnections.test}<`);
      expect(html).toContain(en.misaAmisConnections.testState.works);
    }
  });

  it.each<Role>(['member', 'viewer'])('as %s: sees the connection and no button and no form', (role) => {
    const html = card(role, { connections: [connection()] });
    expect(html).toContain(`>${en.misaAmisConnections.status.active}<`);
    expect(html).not.toContain(`>${en.misaAmisConnections.disconnect}<`);
    expect(html).not.toContain(`aria-label="${en.misaAmisConnections.connectTitle}"`);
    expect(html).not.toContain('type="password"');
  });

  it('with several entities offers only those without a connection, and names the entity of a connection', () => {
    const entities = [entity('e1', 'Công ty TNHH Mẫu', true), entity('e2', 'Chi nhánh Hà Nội', false), entity('e3', 'Chi nhánh Đà Nẵng', false)];
    const html = card('admin', { entities, connections: [connection({ legalEntityId: 'e2' })] });
    expect(html).toContain('Chi nhánh Hà Nội</span>');
    expect(html).toContain(`>${en.misaAmisConnections.entity}</label>`);
    // The connect form's own selector: the preview panel of a connection has selects of its own.
    const form = /<form[\s\S]*?<\/form>/.exec(html)?.[0] ?? '';
    const select = /<select[^>]*>([\s\S]*?)<\/select>/.exec(form)?.[1] ?? '';
    expect(select).toContain('Công ty TNHH Mẫu');
    expect(select).toContain('Chi nhánh Đà Nẵng');
    expect(select).not.toContain('Chi nhánh Hà Nội');
  });

  it('names the one entity left to connect when the org has several, since there is no selector to show it', () => {
    const entities = [entity('e1', 'Công ty TNHH Mẫu', true), entity('e2', 'Chi nhánh Hà Nội', false)];
    const html = card('owner', { entities, connections: [connection({ legalEntityId: 'e1' })] });
    expect(html).toContain('data-testid="misa-amis-target"');
    expect(html).toMatch(/misa-amis-target[^>]*>[^<]*Legal entity[^<]*: [^<]*Chi nhánh Hà Nội/);
    expect(/<form[\s\S]*?<\/form>/.exec(html)?.[0] ?? '').not.toContain('<select');
  });

  it('says the connector is off, with no form, where the deployment does not offer it but an org still has a connection', () => {
    const html = card('owner', { offered: false, connections: [connection()] });
    expect(html).toContain(en.misaAmisConnections.off);
    expect(html).toContain(`>${en.misaAmisConnections.disconnect}<`);
    expect(html).not.toContain('type="password"');
  });

  it('draws no card at all where the connector is off and nothing is connected', () => {
    expect(card('owner', { offered: false, connections: [] })).toBe('');
  });

  it('is worded in Vietnamese too, without naming any setting of the deployment', () => {
    const html = card('owner', { locale: 'vi' });
    expect(html).toContain('Mã kết nối lấy từ AMIS');
    expect(html).not.toContain('CLIENT_ID');
  });
});

describe('the product of a connection (#4111, S2 of #4103)', () => {
  const asp = (over: Partial<MisaAmisConnection> = {}) => connection({ product: 'asp', displayName: 'MISA ASP', ...over });

  it('offers no product choice where only AMIS is offered, and says nothing of ASP', () => {
    const html = card('owner');
    expect(html).not.toContain(`>${en.misaAmisConnections.productLabel}</label>`);
    expect(html).not.toContain('MISA ASP');
  });

  it('offers the choice, AMIS first, where the deployment holds both ClientIDs, and the form words follow the chosen product', () => {
    const html = card('owner', { aspOffered: true });
    expect(html).toContain(`>${en.misaAmisConnections.titleBoth}<`);
    expect(html).toContain(`>${en.misaAmisConnections.productLabel}</label>`);
    const select = /<select[^>]*>([\s\S]*?)<\/select>/.exec(/<form[\s\S]*?<\/form>/.exec(html)?.[0] ?? '')?.[1] ?? '';
    expect(select.indexOf('MISA AMIS Kế toán')).toBeGreaterThanOrEqual(0);
    expect(select.indexOf('MISA ASP')).toBeGreaterThan(select.indexOf('MISA AMIS Kế toán'));
    expect(html).toContain(`aria-label="${en.misaAmisConnections.connectTitle}"`);
  });

  it('ties every ConnectForm Label to a control with data-slot="label", font-normal, and unique for/id pairs (#5720)', () => {
    const entities = [entity('e1', 'Công ty TNHH Mẫu', true), entity('e2', 'Chi nhánh Hà Nội', false)];
    const html = card('owner', { aspOffered: true, entities, connections: [] });
    const labels = [...html.matchAll(/<label\b([^>]*)>/g)];
    expect(labels).toHaveLength(3);
    const seenFor = new Set<string>();
    for (const match of labels) {
      const attrs = match[1] ?? '';
      expect(attrs).toContain('data-slot="label"');
      expect(attrs).toContain('font-normal');
      const forId = /\bfor="([^"]+)"/.exec(attrs)?.[1] ?? '';
      expect(forId).toBeTruthy();
      expect(seenFor.has(forId)).toBe(false);
      seenFor.add(forId);
      const escapedId = forId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      expect(html).toMatch(new RegExp(`<(?:input|select)\\b[^>]*\\bid="${escapedId}"[^>]*>`));
    }
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('offers only ASP where the deployment holds the ASP ClientID alone: no choice, ASP\'s own words and code field', () => {
    const html = card('owner', { offered: false, aspOffered: true });
    expect(html).not.toContain(`>${en.misaAmisConnections.productLabel}</label>`);
    expect(html).toContain(`aria-label="${en.misaAmisConnections.connectTitleAsp}"`);
    expect(html).toContain(`>${en.misaAmisConnections.accessCodeAsp}</label>`);
    expect(html).toContain('never shown again');
    expect(html).not.toContain(en.misaAmisConnections.off);
    expect(html).toContain('type="password"');
  });

  it('shows an ASP connection with its product, its own test sentences and the note that sending is not there yet, with the preview (where the check against the catalogue is asked) but no push of its own', () => {
    for (const state of ['wrong_credentials', 'unreachable'] as const) {
      const html = card('owner', { aspOffered: true, connections: [asp({ lastTestState: state, lastTestedAt: at })] });
      expect(html).toContain(en.misaAmisConnections.testStateAsp[state]);
      expect(html).not.toContain(en.misaAmisConnections.testState[state]);
      expect(html).toContain('data-testid="misa-asp-later"');
      expect(html).toContain(en.misaAmisConnections.aspLater);
      expect(html).toContain('data-testid="misa-amis-preview"');
    }
    const html = card('owner', { aspOffered: true, connections: [asp()] });
    expect(html).toMatch(/data-testid="misa-amis-product"[^>]*>MISA ASP</);
    // The AMIS connection keeps its panels and its own sentences.
    const amis = card('owner', { aspOffered: true, connections: [connection({ legalEntityId: 'e1' })] });
    expect(amis).not.toContain('data-testid="misa-asp-later"');
    expect(amis).toMatch(/data-testid="misa-amis-product"[^>]*>MISA AMIS Kế toán</);
  });

  it('draws the preview, where the catalogue check is asked, for an ASP connection whatever the push switch says, and the note that sending is not there only while the push to ASP is off', () => {
    const on = card('owner', { aspOffered: true, aspPushOffered: true, connections: [asp({ lastTestState: 'works', lastTestedAt: at })] });
    expect(on).toContain('data-testid="misa-amis-preview"');
    expect(on).not.toContain('data-testid="misa-asp-later"');
    // AMIS's push switch (pushOffered) does not turn ASP's on, and ASP's does not show on an AMIS connection.
    const off = card('owner', { aspOffered: true, connections: [asp({ lastTestState: 'works', lastTestedAt: at })] });
    expect(off).toContain('data-testid="misa-amis-preview"');
    expect(off).toContain('data-testid="misa-asp-later"');
    // What was pushed stays listed, and its rows settleable, whether the switch is on or off: an ASP row still `sent` has no polling to end it.
    expect(on).toContain('data-testid="misa-amis-pushes"');
    expect(off).toContain('data-testid="misa-amis-pushes"');
  });

  it('still shows an ASP connection, with its disconnect button, where the deployment no longer holds the ASP ClientID', () => {
    const html = card('owner', { offered: false, aspOffered: false, connections: [asp()] });
    expect(html).toContain(`>${en.misaAmisConnections.titleBoth}<`);
    expect(html).toContain(`>${en.misaAmisConnections.disconnect}<`);
    expect(html).not.toContain('type="password"');
  });

  it('is worded in Vietnamese too', () => {
    const html = card('owner', { locale: 'vi', aspOffered: true, connections: [asp()] });
    expect(html).toContain('MISA ASP');
    expect(html).toContain('Việc gửi chứng từ sang MISA ASP chưa có');
  });
});

describe('misaAmisCardShown and connectableEntities', () => {
  it('shows the card when the connector is offered or a connection exists', () => {
    expect(misaAmisCardShown(true, [])).toBe(true);
    expect(misaAmisCardShown(false, [connection()])).toBe(true);
    expect(misaAmisCardShown(false, [])).toBe(false);
    expect(misaAmisCardShown(undefined, undefined)).toBe(false);
  });

  it('leaves out the entities that already have a connection', () => {
    const entities = [entity('e1', 'A', true), entity('e2', 'B', false)];
    expect(connectableEntities(entities, [connection({ legalEntityId: 'e1' })]).map((e) => e.id)).toEqual(['e2']);
    expect(connectableEntities(entities, [])).toHaveLength(2);
  });
});
