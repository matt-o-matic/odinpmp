// v-overflow-title="text" on a row: on hover, the row's title shows the whole text, but only while
// CSS cuts the text off with an ellipsis. The text is the row's element marked data-truncate, or
// the row itself. Text that fits gets no title, so nothing repeats what is already visible.
export function isCutOff(el) {
  const target = el.querySelector?.('[data-truncate]') ?? el;
  return target.scrollWidth > target.clientWidth;
}

function update(el) {
  const text = el.__overflowTitle ?? '';
  if (text && isCutOff(el)) el.setAttribute('title', text);
  else el.removeAttribute('title');
}

export const overflowTitle = {
  mounted(el, binding) {
    el.__overflowTitle = binding.value;
    el.__overflowTitleUpdate = () => update(el);
    el.addEventListener('pointerenter', el.__overflowTitleUpdate);
    el.addEventListener('focus', el.__overflowTitleUpdate);
  },
  updated(el, binding) {
    el.__overflowTitle = binding.value;
    if (el.hasAttribute('title')) update(el);
  },
  beforeUnmount(el) {
    el.removeEventListener('pointerenter', el.__overflowTitleUpdate);
    el.removeEventListener('focus', el.__overflowTitleUpdate);
  },
};
