/**
 * The demo is the whole app, so its frame is only added once the visitor gets to it or asks for it.
 * The scene stops drawing while it's in view.
 */
export function setUpDemo(box: HTMLElement) {
  const button = box.querySelector("button")!;

  function open() {
    if (box.querySelector("iframe")) return;
    const frame = document.createElement("iframe");
    frame.src = box.dataset.src!;
    frame.title = "Demo of the app";
    frame.addEventListener("load", () => {
      const hadFocus = document.activeElement === button;
      button.remove();
      if (hadFocus) frame.focus();
    });
    box.append(frame);
    button.textContent = "Loading the demo";
  }

  button.addEventListener("click", open);
  for (const link of document.querySelectorAll('a[href="#demo"]')) link.addEventListener("click", open);
  const watcher = new IntersectionObserver(
    (entries) => {
      if (!entries.some(({ isIntersecting }) => isIntersecting)) return;
      watcher.disconnect();
      open();
    },
    { threshold: 0.25 },
  );
  watcher.observe(box);
}
