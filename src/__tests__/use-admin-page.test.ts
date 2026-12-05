import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, defineComponent, h, nextTick } from 'vue';
import type { App } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createI18n } from 'vue-i18n';
import { createMemoryHistory, createRouter } from 'vue-router';
import PrimeVue from 'primevue/config';
import ConfirmationService from 'primevue/confirmationservice';
import messages from '../i18n';
import { AdminService, type AdminOverview, type AdminUserRow } from 'src/services/admin-service';
import { useAuthStore } from 'src/stores/auth';
import { provideAdminPage, injectAdminPage } from 'src/composables/admin/useAdminPage';
import TabletNavRail from 'src/components/layout/TabletNavRail.vue';
import MobileTabBar from 'src/components/layout/MobileTabBar.vue';

const toastMock = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock('src/composables/useToastHistory', () => ({
  useToastWithHistory: () => toastMock,
}));

const sampleOverview: AdminOverview = {
  totalUsers: 75,
  newUsers7d: 5,
  newUsers30d: 20,
  activeSessions: 12,
  totalCommittedBytes: 1024 * 1024,
  totalPendingBytes: 1024,
  r2FreeTierBytes: 10 * 1024 * 1024 * 1024,
  usersWithCloudData: 30,
  inactiveFreeLibrariesCount: 2,
};

function makeUserRow(index: number): AdminUserRow {
  return {
    id: `u-${index}`,
    email: `user${index}@example.com`,
    displayName: `User ${index}`,
    plan: index % 2 === 0 ? 'free' : 'pro',
    createdAt: 1_700_000_000_000 + index,
    lastActiveAt: 1_700_000_000_000 + index,
    lastSyncedAt: 1_700_000_000_000 + index,
    entryCount: 3,
    committedBytes: 4096,
    pendingBytes: 0,
    quotaBytes: null,
    effectiveQuotaBytes: 50 * 1024 * 1024,
    disabledAt: null,
  };
}

let app: App | undefined;

async function flush() {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
    await nextTick();
  }
}

describe('useAdminPage composable & admin nav entries', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    toastMock.add.mockClear();
  });

  afterEach(() => {
    app?.unmount();
    app = undefined;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  async function mountAdminHarness(initialAuth: { checked: boolean; isAdmin: boolean }) {
    const pinia = createPinia();
    setActivePinia(pinia);
    const authStore = useAuthStore(pinia);
    authStore.checked = initialAuth.checked;
    authStore.user = initialAuth.isAdmin
      ? {
          id: 'admin-1',
          email: 'owner@example.com',
          displayName: 'Owner',
          plan: 'pro',
          createdAt: 1_700_000_000_000,
          isAdmin: true,
        }
      : {
          id: 'user-1',
          email: 'reader@example.com',
          displayName: 'Reader',
          plan: 'free',
          createdAt: 1_700_000_000_000,
          isAdmin: false,
        };

    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', component: { render: () => null } },
        { path: '/admin', component: { render: () => null } },
      ],
    });
    await router.push('/admin');
    await router.isReady();

    let capturedCtx!: ReturnType<typeof provideAdminPage>;
    const Child = defineComponent({
      setup() {
        capturedCtx = injectAdminPage();
        return () => h('div');
      },
    });
    const Parent = defineComponent({
      setup() {
        provideAdminPage();
        return () => h(Child);
      },
    });

    app = createApp(Parent);
    app
      .use(pinia)
      .use(createI18n({ legacy: false, locale: 'en-US', messages }))
      .use(router)
      .use(PrimeVue)
      .use(ConfirmationService)
      .mount(document.body.appendChild(document.createElement('div')));
    await flush();

    return { ctx: capturedCtx, authStore, router };
  }

  it('fetches overview, users, and audit logs exactly once on mount (no double-fetch)', async () => {
    const overviewSpy = vi.spyOn(AdminService, 'getOverview').mockResolvedValue(sampleOverview);
    const listUsersSpy = vi.spyOn(AdminService, 'listUsers').mockResolvedValue({
      users: Array.from({ length: 50 }, (_, i) => makeUserRow(i)),
      total: 75,
      limit: 50,
      offset: 0,
    });
    const logsSpy = vi.spyOn(AdminService, 'getAuditLogs').mockResolvedValue([]);

    const { ctx } = await mountAdminHarness({ checked: true, isAdmin: true });

    expect(overviewSpy).toHaveBeenCalledTimes(1);
    expect(listUsersSpy).toHaveBeenCalledTimes(1);
    expect(logsSpy).toHaveBeenCalledTimes(1);
    expect(ctx.users.value).toHaveLength(50);
    expect(ctx.totalUsers.value).toBe(75);
    expect(ctx.hasMore.value).toBe(true);
    expect(ctx.hasPrev.value).toBe(false);
  });

  it('paginates cleanly with nextPage / prevPage, resets offset on search, and catches loadUsers errors', async () => {
    vi.spyOn(AdminService, 'getOverview').mockResolvedValue(sampleOverview);
    vi.spyOn(AdminService, 'getAuditLogs').mockResolvedValue([]);
    const listUsersSpy = vi
      .spyOn(AdminService, 'listUsers')
      .mockImplementation(({ offset = 0 } = {}) =>
        Promise.resolve({
          users:
            offset === 0
              ? Array.from({ length: 50 }, (_, i) => makeUserRow(i))
              : Array.from({ length: 25 }, (_, i) => makeUserRow(50 + i)),
          total: 75,
          limit: 50,
          offset,
        }),
      );

    const { ctx } = await mountAdminHarness({ checked: true, isAdmin: true });
    expect(ctx.offset.value).toBe(0);
    expect(ctx.hasMore.value).toBe(true);

    await ctx.nextPage();
    expect(ctx.offset.value).toBe(50);
    expect(ctx.users.value).toHaveLength(25);
    expect(ctx.hasMore.value).toBe(false);
    expect(ctx.hasPrev.value).toBe(true);
    expect(listUsersSpy).toHaveBeenLastCalledWith({
      q: '',
      sort: 'bytes',
      limit: 50,
      offset: 50,
    });

    await ctx.prevPage();
    expect(ctx.offset.value).toBe(0);
    expect(ctx.hasMore.value).toBe(true);
    expect(ctx.hasPrev.value).toBe(false);

    // Search resets offset to 0
    await ctx.nextPage();
    expect(ctx.offset.value).toBe(50);
    ctx.searchQuery.value = 'alice';
    await ctx.searchUsers();
    expect(ctx.offset.value).toBe(0);
    expect(listUsersSpy).toHaveBeenLastCalledWith({
      q: 'alice',
      sort: 'bytes',
      limit: 50,
      offset: 0,
    });

    // Error handling in loadUsers does not throw unhandled rejection
    listUsersSpy.mockRejectedValueOnce(new Error('DB temporarily unavailable'));
    await ctx.loadUsers();
    expect(toastMock.add).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: 'error',
        summary: 'DB temporarily unavailable',
      }),
    );
  });

  it('redirects non-admin users to / without calling admin APIs', async () => {
    const overviewSpy = vi.spyOn(AdminService, 'getOverview');
    const { router } = await mountAdminHarness({ checked: true, isAdmin: false });
    expect(overviewSpy).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(router.currentRoute.value.path).toBe('/');
    });
  });

  it('renders /admin navigation entry in TabletNavRail and MobileTabBar only when user.isAdmin is true', async () => {
    for (const [label, Comp] of [
      ['TabletNavRail', TabletNavRail],
      ['MobileTabBar', MobileTabBar],
    ] as const) {
      const pinia = createPinia();
      setActivePinia(pinia);
      const authStore = useAuthStore(pinia);
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [{ path: '/:pathMatch(.*)*', component: { render: () => null } }],
      });
      await router.push('/');

      app = createApp({ setup: () => () => h(Comp) });
      app
        .use(pinia)
        .use(createI18n({ legacy: false, locale: 'en-US', messages }))
        .use(router)
        .use(PrimeVue)
        .mount(document.body.appendChild(document.createElement('div')));
      await flush();

      const hasAdminShield = () => Boolean(document.querySelector('.pi-shield'));
      expect(hasAdminShield(), `${label} non-admin`).toBe(false);

      authStore.user = {
        id: 'admin-1',
        email: 'owner@example.com',
        displayName: 'Owner',
        plan: 'pro',
        createdAt: 1_700_000_000_000,
        isAdmin: true,
      };
      await flush();
      expect(hasAdminShield(), `${label} admin`).toBe(true);

      app.unmount();
      app = undefined;
      document.body.innerHTML = '';
    }
  });
});
