(() => {
  const ready = () => {
    const card = Array.from(
      document.querySelectorAll('[data-testid="card-title"]'),
    ).find((el) => el.textContent === "Sample card 0");
    if (!card || card.getClientRects().length === 0) return false;
    document.title = "JD-startup-ready";
    return true;
  };
  if (ready()) return;
  const observer = new MutationObserver(() => {
    if (ready()) observer.disconnect();
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    characterData: true,
  });
})();
