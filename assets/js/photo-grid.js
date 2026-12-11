// Inlined after the stream so server-rendered images can lay out and paint
// without waiting for the gallery module. The module reuses these functions.
window.layoutPhotos = function () {
  const stream = document.getElementById('stream');
  if (stream.hidden) return;
  const width = stream.firstElementChild?.getBoundingClientRect().width;
  const gap = parseFloat(getComputedStyle(stream).columnGap);
  for (const photo of stream.children) {
    const ratio = Number(photo.style.getPropertyValue('--ratio')) || 4 / 3;
    // Tiny row spans pack each column independently without reordering the DOM.
    photo.style.gridRowEnd = `span ${Math.ceil(width / ratio + gap)}`;
    const image = photo.querySelector('img[srcset]');
    if (image) image.sizes = `${Math.ceil(width)}px`;
  }
};
window.revealPhotoImages = function (container) {
  for (const image of container.querySelectorAll('img')) {
    if (image.complete && image.naturalWidth) image.classList.add('loaded');
    else image.addEventListener('load', () => image.classList.add('loaded'), { once: true });
  }
};
window.layoutPhotos();
window.revealPhotoImages(document.getElementById('stream'));
