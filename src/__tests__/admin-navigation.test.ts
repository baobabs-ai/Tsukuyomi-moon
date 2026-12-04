import { afterEach, describe, expect, it, vi } from 'vitest';
import { reactive } from 'vue';

const { route, push } = vi.hoisted(() => ({
  route: { path: '/' },
  push: vi.fn(),
}));

vi.mock('vue-router', async (importOriginal) => {
  const original: Record<string, unknown> = await importOriginal();
  return { ...original, useRoute: () => reactiveRoute, useRouter: () => ({ push }) };
});

const reactiveRoute = reactive(route);

import { useMainNavActive } from 'src/composables/useMainNavActive';
import { useMainNavDispatch } from 'src/composables/layout/useMainNavDispatch';
import { useUiStore } from 'src/stores/ui';
import routes from 'src/router/routes';

afterEach(() => {
  push.mockReset();
  reactiveRoute.path = '/';
  useUiStore().closeRightPanel();
});

describe('Admin navigation and active tab mapping', () => {
  it('resolves active navigation tab across all routes including /admin', () => {
    const active = useMainNavActive();
    const cases: Array<[string, string]> = [
      ['/', 'home'],
      ['/books', 'library'],
      ['/books/123', 'library'],
      ['/import', 'import'],
      ['/import/task-1', 'import'],
      ['/ai', 'ai'],
      ['/mcp', 'mcp'],
      ['/help/faq', 'help'],
      ['/settings', 'settings'],
      ['/admin', 'admin'],
      ['/admin/users', 'admin'],
      ['/unknown', 'home'],
    ];

    for (const [path, expected] of cases) {
      reactiveRoute.path = path;
      expect(active.value).toBe(expected);
    }

    reactiveRoute.path = '/books';
    const ui = useUiStore();
    ui.setActiveRightTab('chat');
    ui.openRightPanel();
    expect(active.value).toBe('chat');
  });

  it('dispatches /admin route cleanly and registers lazy admin route in routes table', () => {
    const { dispatch } = useMainNavDispatch();
    reactiveRoute.path = '/';
    dispatch('admin');
    expect(push).toHaveBeenCalledWith('/admin');

    push.mockReset();
    reactiveRoute.path = '/admin';
    dispatch('admin');
    expect(push).not.toHaveBeenCalled();

    const children = routes[0]?.children ?? [];
    expect(children.some((entry) => entry.path === 'admin')).toBe(true);
  });
});
