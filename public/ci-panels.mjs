export function createPanelRegistry() {
  const panels = new Map();

  function register({ id, slot, order = 0, render, onEvent }) {
    if (typeof id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(id) || !['right', 'bottom'].includes(slot) ||
        !Number.isFinite(order) || typeof render !== 'function' ||
        (onEvent !== undefined && typeof onEvent !== 'function')) {
      throw new TypeError('Invalid panel: expected id, slot, order and render');
    }
    if (panels.has(id)) throw new Error(`Panel already registered: ${id}`);
    const panel = { id, slot, order, render, onEvent };
    panels.set(id, panel);
    return () => {
      if (panels.get(id) === panel) panels.delete(id);
    };
  }

  return {
    register,
    remove: (id) => panels.delete(id),
    render(slot, context) {
      return [...panels.values()].filter(panel => panel.slot === slot)
        .sort((left, right) => left.order - right.order)
        .map(panel => {
          const content = panel.render(context);
          return content ? `<div class="ci-panel" data-ci-panel="${panel.id}">${content}</div>` : '';
        }).join('');
    },
    dispatch(event, context) {
      const panel = event.target.closest('[data-ci-panel]');
      if (panel) panels.get(panel.dataset.ciPanel)?.onEvent?.(event, context);
    },
  };
}

export const panelRegistry = createPanelRegistry();
