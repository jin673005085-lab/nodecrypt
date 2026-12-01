const viewport = window.visualViewport;

if (viewport) {
  const update = () => {
    if (viewport.scale !== 1) return;
    document.documentElement.style.setProperty('--private-viewport-top', `${viewport.offsetTop}px`);
    document.documentElement.style.setProperty('--private-viewport-height', `${viewport.height}px`);
  };
  viewport.addEventListener('resize', update);
  viewport.addEventListener('scroll', update);
  update();
}
