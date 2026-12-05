const form = document.querySelector(".more-search-form");

if (form) {
  const { query, day, source } = form.elements;
  const chipsWrap = form.querySelector(".more-search-chips");
  const chips = chipsWrap ? [...chipsWrap.querySelectorAll("button[data-chip]")] : [];
  const group = document.querySelector(".more-search-day");
  const resultsWrap = document.querySelector(".more-search-results");
  const empty = document.querySelector(".more-search-empty");
  let initialized = false;
  const field = (element) => ({ element, text: element.textContent });
  // 和 App 一样：一段命中（标题、描述或它下面的原话）就列出这一段，原话只列命中的那几句。
  const segments = Array.from(group.querySelectorAll(".more-hits > li"), (row) => ({
    row,
    sources: (row.dataset.sources || "").split(/\s+/).filter(Boolean),
    head: Array.from(row.querySelectorAll(".more-hit [data-search-text]"), field),
    quotes: Array.from(row.querySelectorAll(".more-hit-quote"), (element) => ({
      ...field(element),
      source: element.dataset.source,
    })),
  }));

  function paint({ element, text }, highlight) {
    if (!highlight) {
      element.textContent = text;
      return;
    }
    const parts = text.split(highlight).map((part, index) => {
      if (index % 2 === 0) return part;
      const mark = document.createElement("mark");
      mark.textContent = part;
      return mark;
    });
    element.replaceChildren(...parts);
  }

  function syncChips() {
    const val = query.value.trim().toLowerCase();
    for (const chip of chips) {
      const target = chip.dataset.chip.trim().toLowerCase();
      chip.setAttribute("aria-pressed", String(val === target && !source.value));
    }
  }

  function updateResults() {
    const terms = query.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const pattern = terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    const highlight = pattern ? new RegExp(`(${pattern})`, "gi") : null;
    const matches = (text) => terms.length > 0 && terms.every((term) => text.toLowerCase().includes(term));
    let count = 0;

    for (const { row, sources, head, quotes } of segments) {
      const inFilters = (!day.value || day.value === group.dataset.day)
        && (!source.value || sources.includes(source.value));
      let quoted = 0;
      for (const quote of quotes) {
        quote.element.hidden = !inFilters || !matches(quote.text) || (Boolean(source.value) && quote.source !== source.value);
        if (!quote.element.hidden) quoted += 1;
      }
      row.hidden = !inFilters || (terms.length > 0 && quoted === 0 && !matches(head.map((part) => part.text).join(" ")));
      if (row.hidden) continue;

      count += 1;
      for (const part of head) paint(part, highlight);
      for (const quote of quotes) if (!quote.element.hidden) paint(quote, highlight);
    }

    group.hidden = count === 0;
    empty.hidden = count > 0;
    syncChips();
    if (initialized && resultsWrap) {
      resultsWrap.removeAttribute("data-updated");
      void resultsWrap.offsetWidth;
      resultsWrap.setAttribute("data-updated", "");
    }
    initialized = true;
  }

  form.addEventListener("submit", (event) => event.preventDefault());
  form.addEventListener("input", updateResults);
  for (const chip of chips) {
    chip.addEventListener("click", () => {
      query.value = chip.dataset.chip;
      source.value = "";
      updateResults();
    });
  }
  query.readOnly = false;
  for (const select of [day, source]) select.disabled = false;
  if (chipsWrap) chipsWrap.hidden = false;
  updateResults();
}
