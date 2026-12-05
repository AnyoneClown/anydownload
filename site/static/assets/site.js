// AnyDownload site: the media-manager demo in the hero and the feature tour.
// Loaded in <head> without defer so the "js" class is set before first paint.
(function site() {
  "use strict";

  const root = document.documentElement;
  root.classList.add("js");

  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  function setUpManager(manager) {
    let strings;
    try {
      strings = JSON.parse(manager.dataset.strings);
    } catch {
      return;
    }
    const plural = new Intl.PluralRules(root.lang || "en");
    const tiles = Array.from(manager.querySelectorAll(".tile"));
    const segments = Array.from(manager.querySelectorAll("[data-show]"));
    const count = manager.querySelector("[data-count]");
    const download = manager.querySelector("[data-download]");
    const downloadLabel = manager.querySelector("[data-download-label]");
    const status = manager.querySelector("[data-status]");
    let timer = 0;

    function phrase(key, n) {
      const forms = strings[key];
      return (forms[plural.select(n)] || forms.other).replace("{n}", String(n));
    }

    function selected() {
      return tiles.filter((tile) => tile.getAttribute("aria-pressed") === "true");
    }

    function render() {
      const chosen = selected();
      let number = 0;
      for (const tile of tiles) {
        const pressed = tile.getAttribute("aria-pressed") === "true";
        if (pressed) number += 1;
        tile.querySelector(".tile-number").textContent = pressed ? String(number) : "";
      }
      count.textContent = phrase("selected", chosen.length);
      downloadLabel.textContent = phrase("download", chosen.length);
      download.disabled = chosen.length === 0;
    }

    function clearResult() {
      window.clearTimeout(timer);
      download.classList.remove("is-working");
      for (const tile of tiles) tile.classList.remove("is-saved");
      status.hidden = true;
    }

    function finish() {
      const chosen = selected();
      download.classList.remove("is-working");
      download.disabled = false;
      for (const tile of chosen) tile.classList.add("is-saved");
      status.textContent = "";
      const lead = document.createElement("strong");
      lead.textContent = phrase("saved", chosen.length);
      status.append(lead, " ", strings.savedTail);
      status.hidden = false;
    }

    for (const tile of tiles) {
      tile.addEventListener("click", () => {
        clearResult();
        tile.setAttribute("aria-pressed", tile.getAttribute("aria-pressed") === "true" ? "false" : "true");
        render();
      });
    }

    for (const segment of segments) {
      segment.addEventListener("click", () => {
        for (const other of segments) other.setAttribute("aria-pressed", String(other === segment));
        const show = segment.dataset.show;
        for (const tile of tiles) {
          tile.parentElement.hidden = show !== "all" && tile.dataset.kind !== show;
        }
      });
    }

    manager.querySelector("[data-select-all]").addEventListener("click", () => {
      clearResult();
      for (const tile of tiles) {
        if (!tile.parentElement.hidden) tile.setAttribute("aria-pressed", "true");
      }
      render();
    });

    manager.querySelector("[data-deselect]").addEventListener("click", () => {
      clearResult();
      for (const tile of tiles) tile.setAttribute("aria-pressed", "false");
      render();
    });

    download.addEventListener("click", () => {
      if (download.disabled) return;
      clearResult();
      if (reducedMotion.matches) {
        finish();
        return;
      }
      download.disabled = true;
      download.classList.add("is-working");
      timer = window.setTimeout(finish, 1150);
    });

    // The one page-load moment: the manager picks its files one after another.
    const preset = selected();
    if (!reducedMotion.matches && preset.length) {
      for (const tile of preset) tile.setAttribute("aria-pressed", "false");
      preset.forEach((tile, index) => {
        window.setTimeout(() => {
          tile.setAttribute("aria-pressed", "true");
          render();
        }, 420 + index * 95);
      });
    }
    render();
  }

  function setUpTour(tour) {
    const items = Array.from(tour.querySelectorAll(".tour-item"));
    const wide = window.matchMedia("(min-width: 940px)");

    function activate(target) {
      for (const item of items) {
        const active = item === target;
        item.classList.toggle("is-active", active);
        const button = item.querySelector("h3 button");
        if (wide.matches) button.setAttribute("aria-expanded", String(active));
        else button.removeAttribute("aria-expanded");
      }
    }

    for (const item of items) {
      item.querySelector("h3 button").addEventListener("click", () => {
        if (wide.matches) activate(item);
      });
    }
    wide.addEventListener("change", () => activate(tour.querySelector(".tour-item.is-active") || items[0]));
    activate(tour.querySelector(".tour-item.is-active") || items[0]);
  }

  document.addEventListener("DOMContentLoaded", () => {
    document.querySelectorAll("[data-manager]").forEach(setUpManager);
    document.querySelectorAll(".tour").forEach(setUpTour);
  });
})();
