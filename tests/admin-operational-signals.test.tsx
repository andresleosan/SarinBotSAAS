import { act, createElement, type ReactNode } from 'react';
import { create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AdminPage from '@/app/admin/page';
import { AdminOperationalSignals } from '@/components/admin-operational-signals';
import {
  SIGNAL_FAMILIES,
  type OperationalSignalsOverview,
  type SignalFamily,
  type SignalSeverity,
} from '../shared/operational-signals';

const state = vi.hoisted(() => ({
  api: vi.fn(),
  search: new URLSearchParams(),
  auth: {
    user: { uid: 'demo-admin' } as { uid: string } | null,
    authEpoch: 1,
    isSuperadmin: true,
    signingOut: false,
  },
}));

vi.mock('@/lib/client/api', () => ({
  ApiError: class extends Error {
    constructor(
      message: string,
      public readonly status: number,
      public readonly code?: string,
    ) {
      super(message);
      this.name = 'ApiError';
    }
  },
  apiFetch: state.api,
  errorMessage: (error: unknown) =>
    error instanceof Error ? error.message : 'Ocurrió un error inesperado. Inténtalo de nuevo.',
}));

vi.mock('@/components/auth-provider', () => ({
  AuthGate: ({ children }: { children: ReactNode }) => children,
  useAuth: () => state.auth,
}));

vi.mock('@/components/app-shell', () => ({
  AppShell: ({ children }: { children: ReactNode }) => children,
  Notice: ({ children, error }: { children: ReactNode; error?: boolean }) =>
    createElement('p', { role: error ? 'alert' : 'status' }, children),
  buttonClass: 'button',
  fieldClass: 'field',
}));

vi.mock('@/hooks/useEngineHealth', () => ({
  useEngineHealth: () => ({ health: null, checking: false, refresh: vi.fn() }),
}));
vi.mock('@/components/admin-ai-settings', () => ({ AdminAiSettings: () => null }));
vi.mock('@/components/admin-ai-budget', () => ({ AdminAiBudget: () => null }));
vi.mock('@/components/admin-platform-budget', () => ({ AdminPlatformBudget: () => null }));
vi.mock('@/components/admin-booking-data-policy', () => ({ AdminBookingDataPolicy: () => null }));
vi.mock('@/components/admin-ai-usage', () => ({ AdminAiUsage: () => null }));
vi.mock('@/components/admin-whatsapp', () => ({ AdminWhatsApp: () => null }));
vi.mock('@/components/admin-invitations', () => ({ AdminInvitations: () => null }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/admin',
  useSearchParams: () => state.search,
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ children, ...props }: { children: ReactNode; href: string }) =>
    createElement('a', props, children),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const BASE_TIME = 1_900_000_000_000;

function makeOverview(
  overrides: Partial<OperationalSignalsOverview> = {},
): OperationalSignalsOverview {
  const familyDefaults: Record<SignalFamily, OperationalSignalsOverview['families'][SignalFamily]> = {
    engine_errors_and_latency: {
      family: 'engine_errors_and_latency',
      severity: 'ok',
      code: 'OK',
      observedAt: BASE_TIME - 30_000,
      metricValue: 420,
      metricUnit: 'ms',
      thresholdLabel: 'warn >=3/15m or p95>15000ms; crit wif>=1 or >5 or >=5m',
      metrics: { engineLatencyP95Ms: 420 },
    },
    d1_contention: {
      family: 'd1_contention',
      severity: 'ok',
      code: 'OK',
      observedAt: BASE_TIME - 30_000,
      metricValue: 180,
      metricUnit: 'ms',
      thresholdLabel: 'warn cas>=5 or p95>2000ms/5m; crit 409/413/503>0',
      metrics: { latencyP95Ms5m: 180 },
    },
    queue_pressure: {
      family: 'queue_pressure',
      severity: 'ok',
      code: 'OK',
      observedAt: BASE_TIME - 30_000,
      metricValue: 2,
      metricUnit: 'count',
      thresholdLabel: 'warn q>=32 or waitP95>30000ms; crit 429>0',
      metrics: { activeSlots: 1, queuedRequests: 2 },
    },
    uncertain_reservations: {
      family: 'uncertain_reservations',
      severity: 'ok',
      code: 'OK',
      observedAt: BASE_TIME - 30_000,
      metricValue: 0,
      metricUnit: 'count',
      thresholdLabel: 'warn age>=15m or backlog>=3; crit age>=24h or fail',
      metrics: { reservedOverdueCount: 0 },
    },
    cron_and_retention: {
      family: 'cron_and_retention',
      severity: 'ok',
      code: 'OK',
      observedAt: BASE_TIME - 30_000,
      metricValue: 60_000,
      metricUnit: 'age_ms',
      thresholdLabel: 'warn 20h/backlog>=3/>15m; crit 24h/fail/invalid/>30m',
      metrics: { backupHealth: 'ok' },
    },
    ai_and_whatsapp_budget: {
      family: 'ai_and_whatsapp_budget',
      severity: 'ok',
      code: 'OK',
      observedAt: BASE_TIME - 30_000,
      metricValue: 25,
      metricUnit: 'percent',
      thresholdLabel: 'warn >=80% or writeErr>0; crit >=100% or paused/blocked',
      metrics: { maxPercent: 25 },
    },
  };

  return {
    version: 1,
    generatedAt: BASE_TIME,
    overallSeverity: 'ok',
    alertsEnabled: false,
    maintenanceMode: false,
    families: overrides.families ? { ...familyDefaults, ...overrides.families } : familyDefaults,
    recentErrors: [],
    incidents: [],
    degradation: {
      signalWriteFailures: 0,
      signalReadFailures: 0,
      unknownFamilies: [],
    },
    alertDelivery: {
      enabled: false,
      latestState: 'disabled',
      activeIncidentCount: 0,
      lastAlertAt: null,
      lastErrorClass: null,
    },
    ...overrides,
  };
}

function text(node: ReactTestInstance | string): string {
  return typeof node === 'string' ? node : node.children.map(text).join('');
}

const initialAdmin = {
  settings: { companyName: 'Sarin', bankAccounts: [] },
  businesses: [
    {
      id: 'demo-business',
      name: 'Negocio sintético',
      ownerEmail: 'demo@example.test',
      subscription: { status: 'active', currentPeriodEndsAt: 0 },
    },
  ],
  receipts: [],
  allowances: {},
};

describe('AdminOperationalSignals component and hub integration', () => {
  let tree: ReactTestRenderer | null = null;

  async function flush() {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(BASE_TIME);
    state.search = new URLSearchParams();
    Object.assign(state.auth, {
      user: { uid: 'demo-admin' },
      authEpoch: 1,
      isSuperadmin: true,
      signingOut: false,
    });
    vi.stubGlobal('window', {
      location: { pathname: '/admin', search: '', hash: '' },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      getElementById: () => null,
    });
    state.api.mockReset();
  });

  afterEach(async () => {
    if (tree) {
      await act(async () => tree?.unmount());
      tree = null;
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('renders ok, warning, critical, and unknown severities across all 6 families using DESIGN.md tokens', async () => {
    const base = makeOverview();
    const overview = makeOverview({
      overallSeverity: 'critical',
      families: {
        ...base.families,
        engine_errors_and_latency: {
          ...base.families.engine_errors_and_latency,
          severity: 'ok',
          code: 'OK',
        },
        d1_contention: {
          ...base.families.d1_contention,
          severity: 'warning',
          code: 'D1_CAS_RETRY_WARNING',
          metricValue: 6,
          metricUnit: 'count',
        },
        queue_pressure: {
          ...base.families.queue_pressure,
          severity: 'critical',
          code: 'QUEUE_FULL_429',
          metricValue: 2,
          metricUnit: 'count',
        },
        uncertain_reservations: {
          ...base.families.uncertain_reservations,
          severity: 'unknown',
          code: 'RESERVATION_SIGNAL_UNAVAILABLE',
          observedAt: null,
          metricValue: null,
          metricUnit: 'status',
        },
      },
      degradation: {
        signalWriteFailures: 0,
        signalReadFailures: 1,
        unknownFamilies: ['uncertain_reservations'],
      },
    });
    state.api.mockResolvedValue(overview);

    await act(async () => {
      tree = create(createElement(AdminOperationalSignals, { uid: 'demo-admin' }));
    });
    await flush();

    const rootDiv = tree!.root.findByProps({ 'aria-labelledby': 'admin-operational-signals-title' });
    expect(rootDiv.type).toBe('div');
    expect(tree!.root.findAll(n => n.type === 'section' || typeof n.props.inert === 'boolean')).toHaveLength(0);
    expect(String(rootDiv.props.className)).toContain('bg-sarin-paper');
    expect(String(rootDiv.props.className)).toContain('border-sarin-line');

    const renderedText = text(tree!.root);
    expect(renderedText).toContain('Operativo');
    expect(renderedText).toContain('Advertencia');
    expect(renderedText).toContain('Crítico');
    expect(renderedText).toContain('Sin datos');
    expect(renderedText).toContain('D1_CAS_RETRY_WARNING');
    expect(renderedText).toContain('QUEUE_FULL_429');
    expect(renderedText).toContain('RESERVATION_SIGNAL_UNAVAILABLE');
    expect(renderedText).toContain('Desactivado');
    expect(renderedText).not.toContain('—');
    for (const family of SIGNAL_FAMILIES) {
      expect(tree!.root.findAll(n => n.props['data-signal-family'] === family)).toHaveLength(1);
    }

    const htmlJson = JSON.stringify(tree!.toJSON());
    expect(htmlJson).toContain('tabular-nums');
    expect(htmlJson).toContain('bg-amber-50');
    expect(htmlJson).toContain('bg-red-50');
    expect(htmlJson).toContain('bg-sarin-soft');
    expect(htmlJson).not.toMatch(/conversiones|ingresos|citas por negocio|retención de clientes/i);

    const refreshBtn = tree!.root.findAllByType('button').find(b => text(b).includes('Actualizar señales'));
    expect(refreshBtn).toBeDefined();
    expect(String(refreshBtn!.props.className)).toContain('min-h-11');
  });

  it('shows degradation counters and explicit external alert states including uncertain without retry', async () => {
    const overview = makeOverview({
      overallSeverity: 'warning',
      alertsEnabled: true,
      degradation: {
        signalWriteFailures: 3,
        signalReadFailures: 2,
        unknownFamilies: ['cron_and_retention'],
      },
      alertDelivery: {
        enabled: true,
        latestState: 'uncertain',
        activeIncidentCount: 1,
        lastAlertAt: BASE_TIME - 120_000,
        lastErrorClass: 'ALERT_UNCERTAIN',
      },
      recentErrors: [
        {
          boundary: 'engine_gemini',
          errorClass: 'TIMEOUT',
          httpStatus: 504,
          providerCode: 'DEADLINE_EXCEEDED',
          observedAt: BASE_TIME - 45_000,
        },
      ],
      incidents: [
        {
          incidentKey: 'a'.repeat(64),
          family: 'd1_contention',
          code: 'D1_CAS_RETRY_WARNING',
          lastSeverity: 'warning',
          firstSeenAt: BASE_TIME - 300_000,
          lastSeenAt: BASE_TIME - 60_000,
          lastAlertAt: BASE_TIME - 120_000,
          cooldownUntil: BASE_TIME + 21_480_000,
          resolvedAt: null,
          deliveryState: 'uncertain',
          lastAlertErrorClass: 'ALERT_UNCERTAIN',
        },
      ],
    });
    state.api.mockResolvedValue(overview);

    await act(async () => {
      tree = create(createElement(AdminOperationalSignals, { uid: 'demo-admin' }));
    });
    await flush();

    const renderedText = text(tree!.root);
    expect(renderedText).toContain('Fallos de escritura de señales: 3');
    expect(renderedText).toContain('Fallos de lectura de señales: 2');
    expect(renderedText).toContain('Incierto');
    expect(renderedText).toContain('no se reintenta automáticamente');
    expect(renderedText).toContain('ALERT_UNCERTAIN');
    expect(renderedText).toContain('engine_gemini');
    expect(renderedText).toContain('DEADLINE_EXCEEDED');

    const summary = tree!.root.findByType('summary');
    expect(String(summary.props.className)).toContain('min-h-11');

    for (const deliveryState of ['sent', 'failed', 'skipped_unconfigured'] as const) {
      state.api.mockResolvedValueOnce(
        makeOverview({
          alertsEnabled: true,
          alertDelivery: {
            enabled: true,
            latestState: deliveryState,
            activeIncidentCount: 0,
            lastAlertAt: BASE_TIME - 10_000,
            lastErrorClass: deliveryState === 'failed' ? 'ALERT_REJECTED' : null,
          },
        }),
      );
      const btn = tree!.root.findAllByType('button').find(b => text(b).includes('Actualizar señales'))!;
      await act(async () => {
        btn.props.onClick();
      });
      await flush();
      const updated = text(tree!.root);
      if (deliveryState === 'sent') expect(updated).toContain('Enviado');
      if (deliveryState === 'failed') expect(updated).toContain('Fallido');
      if (deliveryState === 'skipped_unconfigured') expect(updated).toContain('Omitido sin canal configurado');
    }
  });

  it('polls every 15s, preserves last valid snapshot on transient failure, and clears snapshot on 401/403', async () => {
    const first = makeOverview({ overallSeverity: 'ok' });
    const second = makeOverview({
      overallSeverity: 'warning',
      families: {
        ...first.families,
        queue_pressure: {
          ...first.families.queue_pressure,
          severity: 'warning',
          code: 'QUEUE_DEPTH_WARNING',
          metricValue: 40,
        },
      },
    });
    state.api.mockResolvedValueOnce(first).mockResolvedValueOnce(second);

    await act(async () => {
      tree = create(createElement(AdminOperationalSignals, { uid: 'demo-admin' }));
    });
    await flush();

    expect(state.api).toHaveBeenCalledTimes(1);
    expect(state.api.mock.calls[0][0]).toBe('/api/admin/operational-signals');
    expect(state.api.mock.calls[0][2]).toBe('demo-admin');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    await flush();

    expect(state.api).toHaveBeenCalledTimes(2);
    expect(text(tree!.root)).toContain('QUEUE_DEPTH_WARNING');

    state.api.mockRejectedValueOnce(new Error('Fallo temporal de red'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    await flush();

    const afterTransientError = text(tree!.root);
    expect(afterTransientError).toContain('Fallo temporal de red');
    expect(afterTransientError).toContain('Se conserva la última lectura válida');
    expect(afterTransientError).toContain('QUEUE_DEPTH_WARNING');

    const { ApiError } = await import('@/lib/client/api');
    state.api.mockRejectedValueOnce(new ApiError('Sin autorización.', 403));
    const btn = tree!.root.findAllByType('button').find(b => text(b).includes('Actualizar señales'))!;
    await act(async () => {
      btn.props.onClick();
    });
    await flush();

    const afterForbidden = text(tree!.root);
    expect(afterForbidden).toContain('Vuelve a iniciar sesión como superadministrador');
    expect(afterForbidden).not.toContain('QUEUE_DEPTH_WARNING');
  });

  it('rejects partial or malformed payloads without crashing', async () => {
    state.api.mockResolvedValueOnce({ configured: true, version: 7 });

    await act(async () => {
      tree = create(createElement(AdminOperationalSignals, { uid: 'demo-admin' }));
    });
    await flush();

    const rendered = text(tree!.root);
    expect(rendered).toContain('No se pudo validar la lectura de señales operativas');
    expect(tree!.root.findAll(n => n.props['data-signal-family'])).toHaveLength(0);
  });

  it('mounts inside AdminPage #admin-overview preserving 11 module panels and stays available during maintenance 503', async () => {
    const overview = makeOverview({ maintenanceMode: true });
    state.api.mockImplementation(async (path: string) => {
      if (path === '/api/admin') return initialAdmin;
      if (path === '/api/admin/operational-signals') return overview;
      throw new Error(`Unexpected path ${path}`);
    });

    await act(async () => {
      tree = create(createElement(AdminPage));
    });
    await flush();

    const panels = tree!.root.findAll(n => n.type === 'section' && typeof n.props.inert === 'boolean');
    expect(panels).toHaveLength(11);
    const overviewPanel = tree!.root.find(n => n.type === 'section' && n.props.id === 'admin-overview');
    expect(overviewPanel.findAllByProps({ 'aria-labelledby': 'admin-operational-signals-title' })).toHaveLength(1);
    expect(text(overviewPanel)).toContain('Señales operativas');
    expect(text(overviewPanel)).toContain('Modo mantenimiento');

    await act(async () => tree?.unmount());
    tree = null;

    state.api.mockImplementation(async (path: string) => {
      if (path === '/api/admin') throw new Error('Mantenimiento en curso (503).');
      if (path === '/api/admin/operational-signals') return overview;
      throw new Error(`Unexpected path ${path}`);
    });

    await act(async () => {
      tree = create(createElement(AdminPage));
    });
    await flush();

    const maintenanceText = text(tree!.root);
    expect(maintenanceText).toContain('Mantenimiento en curso (503).');
    expect(maintenanceText).toContain('Señales operativas');
    expect(maintenanceText).toContain('Modo mantenimiento');
    expect(tree!.root.findAll(n => n.props['data-signal-family'])).toHaveLength(6);
  });
});
