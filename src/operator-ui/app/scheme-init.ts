import { SCHEME_KEY } from "./scheme.js";

try {
  const root = document.documentElement;
  const saved = localStorage.getItem(SCHEME_KEY);
  if (!root.dataset.scheme && (saved === "light" || saved === "dark")) root.dataset.scheme = saved;
} catch {
  // Upstream: https://developer.mozilla.org/en-US/docs/Web/API/Window/localStorage#exceptions reading storage throws where the browser blocks it
}
