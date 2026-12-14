import csv from '../../author-kit/data/trials.csv?raw';

const dialog = document.querySelector<HTMLDialogElement>('#example-viewer');
if (dialog && typeof dialog.showModal === 'function') setup(dialog);

function setup(viewer: HTMLDialogElement) {
  const find = <T extends HTMLElement = HTMLElement>(query: string) =>
    viewer.querySelector<T>(query)!;
  const tabs = Array.from(viewer.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
  const save = find<HTMLAnchorElement>('.save');
  const message = find('.message');
  const card = document.querySelector<HTMLElement>('[data-example-card]');
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  let active: HTMLButtonElement;
  let opener: HTMLElement;
  let pending: AbortController | undefined;
  let closing = false;
  let zoom: Animation | undefined;

  // Match the source rectangle before animating. The hall uses its panel as the origin.
  function animate(close: boolean) {
    zoom?.cancel();
    if (reduce.matches || !viewer.animate) return;
    const from = (
      opener.closest('[data-example-card], #hall-panel') ?? opener
    ).getBoundingClientRect();
    const to = viewer.getBoundingClientRect();
    const x = from.left + from.width / 2 - to.left - to.width / 2;
    const y = from.top + from.height / 2 - to.top - to.height / 2;
    const start = {
      transform: `translate(${x}px,${y}px) scale(${from.width / to.width},${from.height / to.height})`,
      opacity: 0.32,
    };
    const end = { transform: 'none', opacity: 1 };
    zoom = viewer.animate(close ? [end, start] : [start, end], {
      duration: close ? 245 : 430,
      easing: close ? 'cubic-bezier(.45,0,.7,1)' : 'cubic-bezier(.18,.85,.23,1)',
    });
    return zoom;
  }

  function close() {
    if (closing) return;
    closing = true;
    pending?.abort();
    viewer.classList.add('leaving');
    const finish = () => {
      viewer.close();
      viewer.classList.remove('leaving');
      closing = false;
      opener.focus({ preventScroll: true });
    };
    const animation = animate(true);
    if (animation) animation.onfinish = finish;
    else finish();
  }
  viewer.addEventListener('cancel', (e) => {
    e.preventDefault();
    close();
  });
  viewer.addEventListener('click', (e) => {
    if (e.target === viewer) close();
  });
  find('.dismiss').onclick = close;

  // The unenhanced homepage retains native radio controls and ordinary file links.
  if (card) card.dataset.ready = '';
  document.querySelectorAll<HTMLElement>('[data-example]').forEach((trigger) => {
    trigger.hidden = false;
    trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.addEventListener('click', (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      opener = trigger;
      viewer.showModal();
      select(trigger.dataset.example!);
      animate(false);
    });
  });
  tabs.forEach((tab, i) => {
    tab.onclick = () => select(tab.dataset.view!);
    tab.onkeydown = (e) => {
      const next = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: tabs.length - 1 }[e.key];
      if (next === undefined) return;
      e.preventDefault();
      select(tabs[(next + tabs.length) % tabs.length].dataset.view!);
    };
  });

  function select(view: string, page = 1) {
    pending?.abort();
    active = tabs.find((tab) => tab.dataset.view === view)!;
    for (const tab of tabs) {
      tab.setAttribute('aria-selected', String(tab === active));
      tab.tabIndex = tab === active ? 0 : -1;
      find('#' + tab.getAttribute('aria-controls')).hidden = tab !== active;
    }
    active.focus({ preventScroll: true });
    const pane = find('#pane-' + view);
    pane.scrollTop = 0;
    message.hidden = true;
    save.href = active.dataset.file!;
    save.setAttribute('aria-label', 'Download ' + active.dataset.format);
    save.querySelector('b')!.textContent = active.dataset.format!;
    if (!reduce.matches)
      pane.animate?.(
        [
          { opacity: 0, transform: 'translateY(8px)' },
          { opacity: 1, transform: 'none' },
        ],
        { duration: 280, easing: 'ease-out' },
      );
    if (view === 'figure' || view === 'table') {
      if (card) {
        card.querySelector<HTMLInputElement>(`[value="${view}"]`)!.checked = true;
        const chartButton = card.querySelector<HTMLElement>('.zoom')!;
        chartButton.dataset.example = view;
        chartButton.ariaLabel = 'Explore the ' + view;
      }
      if (view === 'table') showTrials();
      else showCheck(check);
    } else load(active, page);
  }
  viewer.addEventListener('click', (e) => {
    const jump = (e.target as Element).closest<HTMLElement>('[data-go]');
    if (jump) select(jump.dataset.go!, Number(jump.dataset.pageIndex) || 1);
  });

  // One square per corrupted row. The three flags come from the offline experiment.
  const trials = csv
    .trim()
    .split(/\r?\n/)
    .slice(1)
    .map((line) => {
      const [actual, target, , printed, rate, ...checks] = line.split(',');
      return { actual, target, printed, rate, checks: checks.map((v) => v === '1') };
    });
  const errors = trials.filter((t) => t.target !== 'control');
  const matrix = find('.matrix');
  const methods = viewer.querySelectorAll<HTMLButtonElement>('[data-check]');
  const legend = find('.legend');
  let check = 2;
  function showCheck(index: number) {
    check = index;
    methods.forEach((btn, i) => btn.setAttribute('aria-pressed', String(index === i)));
    find('.explanation').textContent = methods[index].querySelector('small')!.textContent;
    if (!matrix.childElementCount) {
      matrix.replaceChildren(
        ...errors.map((_, i) => {
          const square = document.createElement('i');
          square.style.setProperty('--delay', (i % 24) * 10 + Math.floor(i / 24) * 9 + 'ms');
          return square;
        }),
      );
    }
    let caught = 0;
    errors.forEach(({ checks }, i) => {
      const hit = checks[index];
      if (hit) caught++;
      matrix.children[i].className = !hit ? '' : index === 2 && !checks[1] ? 'extra' : 'hit';
    });
    find('.total strong').textContent = String(caught);
    legend.children[0].textContent = index === 2 ? 'Count + recount' : 'Caught';
    (legend.children[1] as HTMLElement).hidden = index !== 2;
    (legend.children[2] as HTMLElement).hidden = caught === errors.length;
  }
  methods.forEach((btn, i) => (btn.onclick = () => showCheck(i)));

  const batch = 5;
  let offset = 0;
  const filter = find<HTMLSelectElement>('#pane-table select');
  const steps = viewer.querySelectorAll<HTMLButtonElement>('[data-step]');
  function showTrials() {
    const sample = trials.filter(
      (t) =>
        filter.value === 'all' ||
        (filter.value === 'clean'
          ? t.target === 'control'
          : t.target !== 'control' && !t.checks[1]),
    );
    find('.trials tbody').replaceChildren(
      ...sample.slice(offset, offset + batch).map((t) => {
        const row = document.createElement('tr');
        for (const value of [t.actual, t.printed, t.rate + '%', ...t.checks]) {
          const cell = row.insertCell();
          if (typeof value === 'boolean') {
            cell.textContent = value ? '✓' : '–';
            cell.ariaLabel = value ? 'Flagged' : 'Passed';
          } else cell.textContent = value;
        }
        return row;
      }),
    );
    find('.pager output').textContent =
      `${offset + 1}–${Math.min(offset + batch, sample.length)} of ${sample.length}`;
    steps[0].disabled = !offset;
    steps[1].disabled = offset + batch >= sample.length;
  }
  steps.forEach(
    (btn) =>
      (btn.onclick = () => {
        offset += Number(btn.dataset.step) * batch;
        showTrials();
      }),
  );
  filter.onchange = () => {
    offset = 0;
    showTrials();
  };

  // Fetch only the requested edition. Render file contents as text, never as HTML.
  const loaded = new Set<string>();
  const base = viewer.dataset.base!;
  function notice(text: string) {
    message.hidden = false;
    message.textContent = text;
  }
  async function load(tab: HTMLButtonElement, page: number) {
    const view = tab.dataset.view!;
    if (!loaded.has(view)) {
      pending = new AbortController();
      const { signal } = pending;
      notice('Opening ' + tab.textContent?.trim() + '…');
      try {
        const res = await fetch(
          view === 'paper' ? base + 'example-pages.json' : tab.dataset.file!,
          { signal },
        );
        if (!res.ok) throw new Error();
        const raw = await res.text();
        if (signal.aborted) return;
        if (view === 'paper') pages = JSON.parse(raw);
        else {
          const pane = find('#pane-' + view);
          pane.querySelector('.raw')!.textContent = raw;
          renderEntries(pane, view, raw);
        }
        loaded.add(view);
      } catch {
        if (!signal.aborted)
          notice('Preview unavailable. Use the download button to get the original file.');
        return;
      }
    }
    message.hidden = true;
    if (view === 'paper') {
      currentPage = page;
      scale = 1;
      showPage();
    }
  }

  // Paper pages are rasterized from the human PDF in the author-kit job.
  let pages: string[] = [];
  let currentPage = 1;
  let scale = 1;
  const sheet = find('.pages');
  const image = find<HTMLImageElement>('.pages img');
  const text = find('.pages pre');
  const read = find<HTMLButtonElement>('.read-text');
  const pageButtons = viewer.querySelectorAll<HTMLButtonElement>('[data-page]');
  const zoomButtons = viewer.querySelectorAll<HTMLButtonElement>('[data-zoom]');
  function showPage() {
    if (!pages.length) return;
    const title = `Page ${currentPage} of ${pages.length}`;
    message.hidden = true;
    find('.paper-tools output').textContent = title;
    pageButtons[0].disabled = currentPage === 1;
    pageButtons[1].disabled = currentPage === pages.length;
    sheet.scrollTop = sheet.scrollLeft = 0;
    image.alt = title + ' of the example paper. Select Text for a transcription.';
    image.src = base + `example-page-${currentPage}.jpg`;
    text.textContent = pages[currentPage - 1];
    showScale();
  }
  function showScale() {
    image.style.width = `${100 * scale}%`;
    image.style.maxWidth = `${44 * scale}rem`;
    text.style.fontSize = scale + 'rem';
    zoomButtons[0].disabled = scale <= 0.75;
    zoomButtons[1].textContent = Math.round(100 * scale) + '%';
    zoomButtons[2].disabled = scale >= 3;
  }
  image.onload = () => {
    if (!reduce.matches)
      image.animate?.(
        [
          { opacity: 0.4, transform: 'translateY(10px)' },
          { opacity: 1, transform: 'none' },
        ],
        { duration: 230 },
      );
  };
  image.onerror = () => {
    if (active.dataset.view === 'paper' && !image.hidden) read.click();
  };
  read.onclick = () => {
    image.hidden = !image.hidden;
    text.hidden = !image.hidden;
    read.setAttribute('aria-pressed', String(image.hidden));
    read.textContent = image.hidden ? 'Page' : 'Text';
    sheet.scrollTop = sheet.scrollLeft = 0;
  };
  pageButtons.forEach(
    (btn) =>
      (btn.onclick = () => {
        currentPage += Number(btn.dataset.page);
        showPage();
      }),
  );
  zoomButtons.forEach(
    (btn) =>
      (btn.onclick = () => {
        const step = Number(btn.dataset.zoom);
        scale = step ? scale + step * 0.25 : 1;
        showScale();
      }),
  );

  viewer.querySelectorAll<HTMLButtonElement>('.source').forEach((button) => {
    const pane = button.closest('.pane')!;
    const raw = pane.querySelector<HTMLElement>('.raw')!;
    const entries = pane.querySelector<HTMLElement>('.entries')!;
    const initial = button.textContent;
    button.onclick = () => {
      raw.hidden = !raw.hidden;
      entries.hidden = !raw.hidden;
      button.setAttribute('aria-pressed', String(!raw.hidden));
      button.textContent = raw.hidden ? initial : 'Reader view';
    };
  });
}

function renderEntries(pane: HTMLElement, view: string, raw: string) {
  const template = pane.querySelector('template')!;
  const records =
    view === 'claims'
      ? JSON.parse(raw).claims
      : raw
          .trim()
          .split(/\r?\n/)
          .map((line) => JSON.parse(line));
  const content = document.createDocumentFragment();
  for (const record of records) {
    const row = template.content.cloneNode(true) as DocumentFragment;
    if (view === 'claims') {
      row.querySelector('.claim-id')!.textContent = record.id;
      row.querySelector('p')!.textContent = record.text;
      const link = row.querySelector<HTMLElement>('[data-go="paper"]')!;
      link.dataset.pageIndex = record.page;
      link.querySelector('span')!.textContent = record.page;
    } else {
      const time = record.t ?? record.started ?? record.finished;
      row.querySelector('time')!.textContent = time.slice(11, 16);
      const event = row.querySelector<HTMLElement>('.event')!;
      event.dataset.kind = record.type;
      event.querySelector('b')!.textContent =
        record.type.replace('_', ' ') + ' · ' + (record.actor ?? 'Session');
      event.querySelector('span')!.textContent =
        record.content ??
        record.path ??
        record.arguments?.command ??
        (record.type === 'header'
          ? `Paper ${record.paper_id} · ${record.framework.name}`
          : `${record.outputs.length} files recorded`);
      row.querySelector('pre')!.textContent = JSON.stringify(record, null, 2);
    }
    content.appendChild(row);
  }
  pane.querySelector('.entries')!.replaceChildren(content);
}
