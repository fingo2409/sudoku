import { loadStore } from './storage.js';

document.documentElement.dataset.theme = loadStore().theme;

window.addEventListener('pageshow', (event) => {
  if (event.persisted) window.location.reload();
});
