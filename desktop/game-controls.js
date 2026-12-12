// The monitor's shared clicker uses this subset of the Playwright frame and locator API.
const { setTimeout: delay } = require('node:timers/promises');

function createGameControls(contents, isActive) {
  let navigation = 0;
  contents.on('did-start-navigation', event => { if (!event.isSameDocument) navigation++; });
  const page = {
    url: () => contents.getURL(),
    locator: selector => wrap(contents.mainFrame).locator(selector),
    frames: () => isActive()
      ? contents.mainFrame.framesInSubtree.filter(frame => /^https?:\/\//i.test(frame.url)).map(wrap)
      : [],
    // Moves the pointer without clicking, so the game sees activity (keep-awake).
    mouse: {
      async move(x, y) {
        if (!isActive()) return;
        contents.sendInputEvent({ type: 'mouseMove', x: Math.round(x), y: Math.round(y) });
      },
    },
    keyboard: {
      async press(key) {
        if (!isActive() || !contents.isFocused()) return;
        contents.sendInputEvent({ type: 'keyDown', keyCode: key });
        contents.sendInputEvent({ type: 'keyUp', keyCode: key });
      },
    },
  };

  function wrap(frame) {
    const url = frame.url;
    const documentVersion = navigation;
    const isDetached = () => !isActive() || frame.detached || frame.url !== url || documentVersion !== navigation;
    async function evaluate(fn, argument) {
      if (isDetached()) throw new Error('The game frame changed.');
      return frame.executeJavaScript(`(${fn})(${JSON.stringify(argument)})`);
    }
    return {
      evaluate, isDetached, page: () => page, waitForTimeout: delay,
      locator: selector => locator(evaluate, { selector }),
      getByText: text => locator(evaluate, { selector: 'body *', exactText: text }),
    };
  }

  return { page, wrap };
}

function locator(evaluate, query) {
  const run = (action, value) => evaluate(({ query, action, value }) => {
    let elements = Array.from(document.querySelectorAll(query.selector));
    if (query.pattern) {
      const pattern = new RegExp(query.pattern.source, query.pattern.flags);
      elements = elements.filter(element => pattern.test(element.textContent));
    }
    if (query.exactText !== undefined) {
      const matches = element => element.textContent.trim() === query.exactText;
      elements = elements.filter(element => matches(element) && !Array.from(element.children).some(matches));
    }
    if (query.index !== undefined) elements = elements.slice(query.index, query.index + 1);
    if (action === 'count') return elements.length;
    const element = elements[0];
    if (!element) return false;
    const visible = () => !!element.getClientRects().length && getComputedStyle(element).visibility === 'visible';
    const disabled = element.matches(':disabled') || !!element.closest('[aria-disabled="true"], [inert]');
    const editable = element instanceof HTMLInputElement && !element.readOnly && !disabled;
    switch (action) {
      case 'visible': return visible();
      case 'disabled': return disabled;
      case 'editable': return editable;
      case 'attribute': return element.getAttribute(value);
      case 'text': return element.innerText;
      case 'value': return element.value;
      case 'scroll': element.scrollIntoView({ block: 'center' }); return true;
      case 'fill':
        if (!editable || !visible()) return false;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, value);
        element.dispatchEvent(new Event('input', { bubbles: true }));
        element.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      case 'click': {
        if (disabled || !visible()) return false;
        element.scrollIntoView({ block: 'center', behavior: 'instant' });
        const rect = element.getBoundingClientRect();
        const point = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        if (!value.force && !element.contains(point)) return false;
        element.click();
        return true;
      }
      default: return false;
    }
  }, { query, action, value });

  async function wait(action, value, { timeout = 1000 } = {}) {
    const deadline = Date.now() + timeout;
    do {
      if (await run(action, value)) return;
      await delay(100);
    } while (Date.now() < deadline);
    throw new Error(`Game control unavailable: ${query.exactText || query.selector}`);
  }

  const nth = index => locator(evaluate, { ...query, index });
  return {
    nth, first: () => nth(0),
    filter: ({ hasText }) => locator(evaluate, { ...query, pattern: { source: hasText.source, flags: hasText.flags } }),
    count: () => run('count'),
    isVisible: () => run('visible'),
    isDisabled: () => run('disabled'),
    isEditable: () => run('editable'),
    getAttribute: name => run('attribute', name),
    innerText: () => run('text'),
    inputValue: () => run('value'),
    waitFor: options => wait('count', undefined, options),
    scrollIntoViewIfNeeded: options => wait('scroll', undefined, options),
    fill: (value, options) => wait('fill', value, options),
    click: (options = {}) => wait('click', { force: !!options.force }, options),
  };
}

module.exports = { createGameControls };
