import { goto } from '$app/navigation';
import { page } from '$app/state';
import { untrack } from 'svelte';
import type { GlobalSettingsStore } from '#lib/stores/global-settings.svelte.js';

type Screen = App.PageState['mobileSettings'];

function push(screen: NonNullable<Screen>) {
  // eslint-disable-next-line svelte/no-navigation-without-resolve -- page.url already includes the base path
  void goto(page.url.href, { shallow: true, reset: false, state: { ...page.state, mobileSettings: screen } });
}

/** The store owns drafts and the selected page. History only records fullscreen depth. */
export function settingsNavigation(options: { readonly store: GlobalSettingsStore; readonly mobile: boolean; readonly saving: boolean; readonly userDirty: boolean }) {
  let previous: Screen;
  $effect(() => {
    const screen = page.state.mobileSettings;
    const from = previous;
    previous = screen;
    if (!options.mobile) {
      return;
    }
    const store = options.store;
    const open = store.open;
    untrack(() => {
      if (!open) {
        if (screen && !from) {
          void store.loadManifest();
        }
      } else if (!screen) {
        // Back from the list has already popped its entry. Restore it if the close is blocked.
        if (from && !options.saving) {
          store.close(options.userDirty);
        }
        if (store.open) {
          push('list');
        }
      }
    });
  });

  function close(discard: boolean) {
    if (options.saving) {
      return;
    }
    if (discard) {
      options.store.discardAndClose();
    } else {
      options.store.close(options.userDirty);
    }
    const screen = page.state.mobileSettings;
    if (!options.store.open && screen) {
      window.history.go(screen === 'detail' ? -2 : -1);
    }
  }

  return {
    get index() {
      return options.mobile && page.state.mobileSettings !== 'detail';
    },
    enter() {
      if (options.mobile) {
        push('detail');
      }
    },
    back() {
      if (page.state.mobileSettings === 'detail') {
        window.history.back();
      }
    },
    requestClose: () => close(false),
    discard: () => close(true),
  };
}
