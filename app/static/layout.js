// Workflow step navigation: highlights the section in view, opens collapsed
// sections when chosen and marks completed steps. Purely presentational; the
// project state stays in app.js, which reports progress through setProgress().
(function () {
  const nav = document.getElementById('step-nav');
  if (!nav) return;
  const links = [...nav.querySelectorAll('a[data-step]')];
  const targetOf = (link) => document.querySelector(link.getAttribute('href'));

  function setActive(step) {
    for (const link of links) {
      if (link.dataset.step === step) link.setAttribute('aria-current', 'step');
      else link.removeAttribute('aria-current');
    }
  }

  function reveal(target) {
    if (target.tagName === 'DETAILS') target.open = true;
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    // Move focus for keyboard users without a second scroll jump.
    target.setAttribute('tabindex', '-1');
    target.focus({ preventScroll: true });
  }

  nav.addEventListener('click', (event) => {
    const link = event.target.closest('a[data-step]');
    if (!link) return;
    const target = targetOf(link);
    if (!target) return;
    event.preventDefault();
    reveal(target);
    setActive(link.dataset.step);
  });

  // Buttons elsewhere (the project bar) can open a collapsed section by id.
  document.addEventListener('click', (event) => {
    const opener = event.target.closest('[data-open-panel]');
    const target = opener && document.getElementById(opener.dataset.openPanel);
    if (target) reveal(target);
  });

  // Settings is an overlay: interacting anywhere else, or Escape, closes it so
  // it never keeps covering the form underneath.
  const settings = document.querySelector('.settings-panel');
  if (settings) {
    const closeIfOutside = (event) => { if (settings.open && !settings.contains(event.target)) settings.open = false; };
    document.addEventListener('pointerdown', closeIfOutside, true);
    document.addEventListener('focusin', closeIfOutside, true);
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !settings.open) return;
      settings.open = false;
      settings.querySelector('summary')?.focus();
    });
  }

  // The status pill is truncated on narrow windows; its full text stays available as a tooltip.
  const status = document.getElementById('system-status');
  if (status) {
    const syncTitle = () => { if (status.title !== status.textContent) status.title = status.textContent; };
    new MutationObserver(syncTitle).observe(status, { childList: true, characterData: true, subtree: true });
    syncTitle();
  }

  // The visible section closest to the top of the viewport is the current step.
  const visible = new Map();
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) visible.set(entry.target, entry.isIntersecting ? entry.boundingClientRect.top : null);
    const candidates = links.map((link) => ({ link, top: visible.get(targetOf(link)) }))
      .filter((item) => item.top !== null && item.top !== undefined);
    if (!candidates.length) return;
    const current = candidates.reduce((best, item) => (Math.abs(item.top - 90) < Math.abs(best.top - 90) ? item : best));
    setActive(current.link.dataset.step);
  }, { rootMargin: '-80px 0px -45% 0px', threshold: [0, 0.01] });

  function observeTargets() {
    for (const link of links) {
      const target = targetOf(link);
      // Write only on change: this observer itself watches `hidden`, so an
      // unconditional write would re-trigger it forever.
      const hide = !target || target.hidden;
      if (link.hidden !== hide) link.hidden = hide;
      if (target && !target.dataset.stepObserved) { observer.observe(target); target.dataset.stepObserved = 'true'; }
    }
  }

  // Production runs and results are mounted later by modules and may toggle
  // hidden. Batched to one check per frame; mutations inside the nav are ignored.
  let scheduled = false;
  new MutationObserver((records) => {
    if (scheduled || records.every((record) => nav.contains(record.target))) return;
    scheduled = true;
    requestAnimationFrame(() => { scheduled = false; observeTargets(); });
  }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden'] });
  observeTargets();

  window.StudioLayout = {
    /** progress: null without a project, otherwise { project, research, script, voice, current }. */
    setProgress(progress) {
      for (const link of links) {
        const done = Boolean(progress && progress[link.dataset.step]);
        link.classList.toggle('done', done);
        link.classList.toggle('next', Boolean(progress && progress.current === link.dataset.step && !done));
      }
    },
  };
})();
