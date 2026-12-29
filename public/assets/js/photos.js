// Tap a photo to see it large, then swipe or use the arrows for the others.
// Swiping is the browser's own scrolling. Without this script the page still
// shows every photo.
const photos = [...document.querySelectorAll('.photos img')];

const viewer = document.createElement('dialog');
viewer.className = 'viewer';
viewer.setAttribute('aria-label', 'Photos');
viewer.innerHTML = `
  <div class="viewer__strip"></div>
  <p class="viewer__bar">
    <button data-step="-1" aria-label="Previous photo">←</button>
    <span class="viewer__count"></span>
    <button data-step="1" aria-label="Next photo">→</button>
    <button class="viewer__close" aria-label="Close">×</button>
  </p>`;
const strip = viewer.querySelector('.viewer__strip');
const count = viewer.querySelector('.viewer__count');
const steps = viewer.querySelectorAll('[data-step]');

const current = () => Math.round(strip.scrollLeft / strip.clientWidth);

function showPlace() {
  count.textContent = `${current() + 1} / ${photos.length}`;
  steps[0].disabled = current() === 0;
  steps[1].disabled = current() === photos.length - 1;
}

function go(index) {
  strip.scrollTo({ left: index * strip.clientWidth, behavior: 'instant' });
  showPlace();
}

function open(index) {
  if (!strip.hasChildNodes()) {
    for (const photo of photos) {
      const large = photo.cloneNode();
      large.removeAttribute('role');
      large.removeAttribute('tabindex');
      large.sizes = `min(100vw, ${(photo.width / photo.height).toFixed(3)} * 100vh)`;
      strip.append(large);
    }
  }
  viewer.showModal();
  go(index);
}

photos.forEach((photo, index) => {
  photo.tabIndex = 0;
  photo.setAttribute('role', 'button');
  photo.addEventListener('click', () => open(index));
  photo.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    open(index);
  });
});

// Wait for a swipe to settle: Safari pulls the photo back if anything on the
// page changes while it moves.
let settling;
strip.addEventListener('scroll', () => {
  clearTimeout(settling);
  settling = setTimeout(showPlace, 150);
});
viewer.addEventListener('keydown', (event) => {
  const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
  if (!step) return;
  event.preventDefault();
  go(current() + step);
});
viewer.addEventListener('click', ({ target }) => {
  if (target.dataset.step) go(current() + Number(target.dataset.step));
  if (target.matches('.viewer__close')) viewer.close();
});

viewer.classList.toggle('viewer--one', photos.length === 1);
document.body.append(viewer);
